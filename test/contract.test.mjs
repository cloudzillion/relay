import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import test from 'node:test';
import {
    buildAckBody,
    MAX_ACK_ERROR_CHARS,
    MAX_ACK_RESPONSE_BODY_CHARS,
} from '../dist/ack.js';
import { buildCapabilities } from '../dist/config.js';
import {
    buildAttemptDedupeKey,
    DEFAULT_DEDUPE_MAX_ENTRIES,
    DEFAULT_DEDUPE_TTL_MS,
    JobDeduplicator,
} from '../dist/dedupe.js';
import { CAPABILITY_HANDLERS } from '../dist/handlers/index.js';
import {
    extractMediaMetadata,
    handleMediaJob,
    hasValidImageMagicBytes,
    MAX_CLIP_CAPTURE_SEC,
    MAX_CLIP_LIFECYCLE_SEC,
    resolveClipDurationSec,
} from '../dist/handlers/media.js';
import { handlePrintJob, isTagPrintEvent } from '../dist/handlers/print.js';
import { handleLanProbeJob } from '../dist/handlers/probe.js';
import { BoundedAsyncQueue } from '../dist/handlers/types.js';
import { PrinterQueueManager } from '../dist/printer.js';
import { buildTestPrintBuffer } from '../dist/protocols.js';
import { PrinterRegistry } from '../dist/registry.js';
import {
    buildEventSourceInit,
    buildRelayHeaders,
    ObservedHttpAgent,
    ObservedHttpsAgent,
    startRelayStream,
} from '../dist/sse.js';

const STATION_UUID = '9f1e2c3d-4b5a-4e6f-8a7b-1c2d3e4f5a6b';
const RECEIPT_PRINTER_UUID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TAG_PRINTER_UUID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const COMBO_PRINTER_UUID = '6f7a8b9c-0d1e-4f2a-9b3c-5d6e7f8a9b0c';
const RECEIPT_HW_UUID = '3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f';
const TAG_HW_UUID = '4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a';
const COMBO_HW_UUID = '7a8b9c0d-1e2f-4a3b-8c4d-6e7f8a9b0c1d';
const STANDALONE_DEV_UUID = '5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8a9b';

function createTestConfig(overrides = {}) {
    const hasFfmpeg = overrides.hasFfmpeg ?? false;
    return {
        version: '1.2.1',
        serverUrl: 'https://cloudzillion.com',
        stationId: STATION_UUID,
        stationKey: 'cz_live_test_key',
        reconnectIntervalMs: 5000,
        maxReconnectIntervalMs: 60000,
        heartbeatWatchdogMs: 70000,
        heartbeatIntervalMs: 30000,
        logLevel: 'error',
        printerTimeoutMs: 2000,
        mediaTimeoutMs: 5000,
        maxConcurrentMediaJobs: 2,
        networkPolicy: {
            allowLoopbackTargets: true,
            allowNonLanTargets: false,
        },
        hasFfmpeg,
        platform: process.platform,
        arch: process.arch,
        capabilities: buildCapabilities(hasFfmpeg),
        ...overrides,
    };
}

function createJobContext(config, registry = new PrinterRegistry(), extra = {}) {
    return {
        config,
        registry,
        printerQueue: new PrinterQueueManager(),
        mediaQueue: new BoundedAsyncQueue(2),
        ...extra,
    };
}

test('capabilities gate camera.clip strictly on hasFfmpeg', () => {
    const withoutFfmpeg = buildCapabilities(false);
    assert.equal(withoutFfmpeg.includes('camera.clip'), false);
    assert.deepEqual(withoutFfmpeg, ['print.raw', 'camera.snapshot', 'local.http', 'lan.probe']);

    const withFfmpeg = buildCapabilities(true);
    assert.equal(withFfmpeg.includes('camera.clip'), true);
    assert.deepEqual(withFfmpeg, ['print.raw', 'camera.snapshot', 'camera.clip', 'local.http', 'lan.probe']);

    const headersNoFfmpeg = buildRelayHeaders(createTestConfig({ hasFfmpeg: false }));
    assert.equal(headersNoFfmpeg['x-relay-ffmpeg'], 'false');
    assert.equal(headersNoFfmpeg['x-relay-capabilities'].includes('camera.clip'), false);
    assert.equal(headersNoFfmpeg['x-station-key'], 'cz_live_test_key');
    assert.equal(headersNoFfmpeg['x-relay-version'], '1.2.1');
    assert.ok(headersNoFfmpeg['x-relay-platform']);
    assert.ok(headersNoFfmpeg['x-relay-arch']);
});

test('startRelayStream configures https.servername + https.Agent for https:// URLs and http.Agent without https block for http:// URLs', () => {
    const captured = [];

    class SpyEventSource {
        constructor(url, initDict) {
            this.url = url;
            this.initDict = initDict;
            this.closed = false;
            captured.push({ url, initDict });
        }
        addEventListener() {}
        close() {
            this.closed = true;
        }
    }

    // 1. HTTPS server URL (e.g. https://cloudzillion.com)
    const httpsConfig = createTestConfig({ serverUrl: 'https://cloudzillion.com' });
    const stopHttps = startRelayStream(httpsConfig, { EventSourceCtor: SpyEventSource });
    try {
        assert.equal(captured.length, 1);
        const { url, initDict } = captured[0];
        assert.equal(url, `https://cloudzillion.com/api/stations/${STATION_UUID}/stream`);
        assert.equal('createConnection' in initDict, false, 'Must not override top-level createConnection');
        assert.equal('agent' in initDict, false, 'HTTPS init should place agent inside https block');
        assert.ok(initDict.https, 'HTTPS init must include https options block');
        assert.equal(initDict.https.servername, 'cloudzillion.com');
        assert.ok(initDict.https.agent instanceof https.Agent);
        assert.ok(initDict.https.agent instanceof ObservedHttpsAgent);
        assert.equal(initDict.https.agent.keepAlive, false);
        assert.deepEqual(initDict.headers, buildRelayHeaders(httpsConfig));
        assert.equal(initDict.headers['x-relay-version'], '1.2.1');
    } finally {
        stopHttps();
    }

    // 2. HTTP server URL (e.g. local http://127.0.0.1:3000)
    const httpConfig = createTestConfig({ serverUrl: 'http://127.0.0.1:3000' });
    const stopHttp = startRelayStream(httpConfig, { EventSourceCtor: SpyEventSource });
    try {
        assert.equal(captured.length, 2);
        const { url, initDict } = captured[1];
        assert.equal(url, `http://127.0.0.1:3000/api/stations/${STATION_UUID}/stream`);
        assert.equal('createConnection' in initDict, false, 'Must not override top-level createConnection');
        assert.equal('https' in initDict, false, 'HTTP init must omit https block');
        assert.ok(initDict.agent instanceof http.Agent);
        assert.ok(initDict.agent instanceof ObservedHttpAgent);
        assert.equal(initDict.agent.keepAlive, false);
        assert.deepEqual(initDict.headers, buildRelayHeaders(httpConfig));
    } finally {
        stopHttp();
    }

    // 3. Direct buildEventSourceInit check for custom HTTPS hostname with explicit port
    const customHttps = buildEventSourceInit(
        'https://relay-eu.cloudzillion.com:8443/api/stations/test/stream',
        httpsConfig,
        () => {},
    );
    assert.equal(customHttps.initDict.https?.servername, 'relay-eu.cloudzillion.com');
    assert.ok(customHttps.initDict.https?.agent instanceof https.Agent);
    customHttps.agent.destroy();
});

test('B02-R1: strict authoritative registry checks every supplied ID, validates lane ownership, uses registry host/port over stale job IP, and supports multi-lane devices', () => {
    const registry = new PrinterRegistry('192.168.0.250', 9100);
    assert.equal(registry.hasAuthoritativeSnapshot(), false);

    // Pre-config: direct job printerIp routing is permitted
    const preConfig = registry.resolveTarget({
        printerId: TAG_PRINTER_UUID,
        printerIp: '192.168.0.200',
        printerPort: 9100,
        protocol: 'escpos',
    });
    assert.ok(preConfig);
    assert.equal(preConfig.source, 'job');
    assert.equal(preConfig.host, '192.168.0.200');

    // Load authoritative STATION_CONFIG with separate receipt + tag printers
    registry.applyConfigUpdate({
        printers: [
            {
                id: RECEIPT_PRINTER_UUID,
                hardwareDeviceId: RECEIPT_HW_UUID,
                lane: 'receipt',
                host: '192.168.0.102',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
            {
                id: TAG_PRINTER_UUID,
                hardwareDeviceId: TAG_HW_UUID,
                lane: 'tag',
                host: '192.168.0.200',
                port: 9100,
                protocol: 'escpos',
                impactMode: true,
                columns: 40,
            },
        ],
    });
    assert.equal(registry.hasAuthoritativeSnapshot(), true);

    // 1. Conflicting valid IDs (receipt printerId + tag hardwareDeviceId) + stale IP -> rejected (null)
    assert.equal(
        registry.resolveTarget({
            printerId: RECEIPT_PRINTER_UUID,
            hardwareDeviceId: TAG_HW_UUID,
            printerIp: '192.168.0.102',
        }),
        null,
    );

    // 1b. Contradictory top-level vs. nested legacy printer selectors -> rejected (null)
    assert.equal(
        registry.resolveTarget({
            printerId: RECEIPT_PRINTER_UUID,
            printer: { id: TAG_PRINTER_UUID, host: '192.168.0.102' },
        }),
        null,
    );
    assert.equal(
        registry.resolveTarget({
            printerId: RECEIPT_PRINTER_UUID,
            printer: { printerId: crypto.randomUUID(), deviceId: TAG_HW_UUID },
        }),
        null,
    );

    // 2. Removed/unknown printerId paired with valid hardwareDeviceId + stale IP -> rejected (null)
    assert.equal(
        registry.resolveTarget({
            printerId: crypto.randomUUID(),
            hardwareDeviceId: RECEIPT_HW_UUID,
            printerIp: '192.168.0.102',
        }),
        null,
    );

    // 3. Known receipt printerId requested for lane 'tag' (which it does NOT own) + stale IP -> rejected (null)
    assert.equal(
        registry.resolveTarget({
            printerId: RECEIPT_PRINTER_UUID,
            lane: 'tag',
            printerIp: '192.168.0.102',
        }),
        null,
    );

    // 4. CONFIG_UPDATE moves receipt printer to new IP 192.168.0.199:9102 and removes tag printer
    registry.applyConfigUpdate({
        printers: [
            {
                id: RECEIPT_PRINTER_UUID,
                hardwareDeviceId: RECEIPT_HW_UUID,
                lane: 'receipt',
                host: '192.168.0.199',
                port: 9102,
                protocol: 'starprnt',
                isDefault: true,
            },
        ],
    });

    // Job carrying old stale printerIp/port MUST route to authoritative registry IP/port (192.168.0.199:9102)
    const updatedRoute = registry.resolveTarget({
        printerId: RECEIPT_PRINTER_UUID,
        hardwareDeviceId: RECEIPT_HW_UUID,
        lane: 'receipt',
        printerIp: '192.168.0.102',
        printerPort: 9100,
    });
    assert.ok(updatedRoute);
    assert.equal(updatedRoute.host, '192.168.0.199');
    assert.equal(updatedRoute.port, 9102);
    assert.equal(updatedRoute.source, 'registry_id');

    // Removed tag printerId/lane with stale IP -> rejected (null)
    assert.equal(registry.resolveTarget({ printerId: TAG_PRINTER_UUID, printerIp: '192.168.0.200' }), null);
    assert.equal(registry.resolveTarget({ lane: 'tag', printerIp: '192.168.0.200' }), null);

    // stationId: null WITHOUT isStandalone: true still fails closed once authoritative config exists
    assert.equal(
        registry.resolveTarget({
            stationId: null,
            printerId: STANDALONE_DEV_UUID,
            printerIp: '192.168.0.155',
        }),
        null,
    );

    // Explicit isStandalone: true routes directly to job-supplied printerIp/port
    const standalone = registry.resolveTarget({
        isStandalone: true,
        targetDeviceId: STANDALONE_DEV_UUID,
        printerIp: '192.168.0.155',
        printerPort: 9100,
        protocol: 'star_line',
    });
    assert.ok(standalone);
    assert.equal(standalone.source, 'job');
    assert.equal(standalone.host, '192.168.0.155');
    assert.equal(standalone.targetDeviceId, STANDALONE_DEV_UUID);

    // 5. Legitimate multi-lane device registered under BOTH receipt & tag (two entries sharing device ID)
    registry.applyConfigUpdate({
        printers: [
            {
                id: COMBO_PRINTER_UUID,
                hardwareDeviceId: COMBO_HW_UUID,
                lane: 'receipt',
                host: '192.168.0.110',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
            {
                id: COMBO_PRINTER_UUID,
                hardwareDeviceId: COMBO_HW_UUID,
                lane: 'tag',
                host: '192.168.0.110',
                port: 9100,
                protocol: 'starprnt',
            },
        ],
    });

    const comboReceipt = registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, lane: 'receipt' });
    assert.ok(comboReceipt);
    assert.equal(comboReceipt.host, '192.168.0.110');
    assert.equal(comboReceipt.lane, 'receipt');

    const comboTag = registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, hardwareDeviceId: COMBO_HW_UUID, lane: 'tag' });
    assert.ok(comboTag);
    assert.equal(comboTag.host, '192.168.0.110');
    assert.equal(comboTag.lane, 'tag');

    // Now remove only the 'tag' lane from the combo device via CONFIG_UPDATE -> receipt works, tag fails closed!
    registry.applyConfigUpdate({
        printers: [
            {
                id: COMBO_PRINTER_UUID,
                hardwareDeviceId: COMBO_HW_UUID,
                lane: 'receipt',
                host: '192.168.0.110',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
        ],
    });
    assert.ok(registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, lane: 'receipt' }));
    assert.equal(
        registry.resolveTarget({
            printerId: COMBO_PRINTER_UUID,
            lane: 'tag',
            printerIp: '192.168.0.110',
        }),
        null,
    );

    // Also verify single-entry `lanes: ['receipt', 'tag']` format
    registry.applyConfigUpdate({
        printers: [
            {
                id: COMBO_PRINTER_UUID,
                lanes: ['receipt', 'tag'],
                host: '192.168.0.111',
                port: 9100,
                protocol: 'escpos',
            },
        ],
    });
    assert.equal(registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, lane: 'receipt' })?.host, '192.168.0.111');
    assert.equal(registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, lane: 'tag' })?.host, '192.168.0.111');
    assert.equal(registry.resolveTarget({ printerId: COMBO_PRINTER_UUID, lane: 'kitchen' }), null);
});

test('TAG_JOB / TAG_ZPL fail closed with PRINTER_NOT_FOUND on mismatched IDs or removed lane, and strip pieceId on non-tag jobs', async () => {
    assert.equal(typeof CAPABILITY_HANDLERS.TAG_ZPL, 'function');

    const config = createTestConfig();
    const registry = new PrinterRegistry('192.168.0.250', 9100);
    registry.applyConfigUpdate({
        printers: [
            {
                id: RECEIPT_PRINTER_UUID,
                hardwareDeviceId: RECEIPT_HW_UUID,
                lane: 'receipt',
                host: '192.168.0.102',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
        ],
    });
    const ctx = createJobContext(config, registry);
    const pieceUuid = crypto.randomUUID();

    // Known receipt printerId requested via TAG_JOB (inferred lane 'tag') + stale IP -> PRINTER_NOT_FOUND
    const wrongLane = await handlePrintJob(
        'TAG_JOB',
        {
            jobId: crypto.randomUUID(),
            jobType: 'TAG_ZPL',
            pieceId: pieceUuid,
            printerId: RECEIPT_PRINTER_UUID,
            printerIp: '192.168.0.102',
            rawCommand: '^XA^XZ',
        },
        ctx,
    );
    assert.equal(wrongLane.status, 'FAILED');
    assert.equal(wrongLane.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(wrongLane.pieceId, pieceUuid);

    // Removed printerId paired with valid hardwareDeviceId + stale IP -> PRINTER_NOT_FOUND
    const mixedIds = await handlePrintJob(
        'RECEIPT_JOB',
        {
            jobId: crypto.randomUUID(),
            pieceId: crypto.randomUUID(),
            printerId: TAG_PRINTER_UUID,
            hardwareDeviceId: RECEIPT_HW_UUID,
            printerIp: '192.168.0.102',
            rawCommand: 'RECEIPT',
        },
        ctx,
    );
    assert.equal(mixedIds.status, 'FAILED');
    assert.equal(mixedIds.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(mixedIds.pieceId, undefined);

    assert.equal(isTagPrintEvent('RECEIPT_JOB', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('TEST_PRINT', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('TAG_JOB', { pieceId: pieceUuid }), true);
    assert.equal(isTagPrintEvent('TAG_ZPL', { pieceId: pieceUuid }), true);
});

test('B04 & B05 follow-up: buildAckBody enforces central 32,768/500 clamps, singular pieceId, and forwards attemptKey', () => {
    assert.equal(MAX_ACK_RESPONSE_BODY_CHARS, 32_768);
    assert.equal(MAX_ACK_ERROR_CHARS, 500);

    const hugeResponseBody = 'A'.repeat(50_000);
    const hugeError = `ffmpeg stderr rtsp://admin:supersecret@192.168.0.50/live ${'E'.repeat(1200)}`;
    const jobUuid = crypto.randomUUID();
    const pieceUuid = crypto.randomUUID();
    const attemptKey = '2026-12-16T12:00:00.000Z';

    const clamped = buildAckBody(
        { version: '1.1.0' },
        {
            jobId: jobUuid,
            attemptKey,
            pieceId: pieceUuid,
            hardwareDeviceId: TAG_HW_UUID,
            targetDeviceId: STANDALONE_DEV_UUID,
            status: 'FAILED',
            success: false,
            error: hugeError,
            errorMessage: hugeError,
            responseBody: hugeResponseBody,
            probeResults: [
                {
                    target: '192.168.0.50:554',
                    host: '192.168.0.50',
                    port: 554,
                    protocol: 'tcp',
                    reachable: false,
                    latencyMs: 50,
                    errorCode: 'ECONNREFUSED',
                    error: 'X'.repeat(900),
                },
            ],
        },
    );

    assert.equal(clamped.attemptKey, attemptKey);
    assert.equal(clamped.pieceId, pieceUuid);
    assert.equal('pieceIds' in clamped, false);
    assert.equal('jobIds' in clamped, false);
    assert.equal(clamped.responseBody.length, 32_768);
    assert.equal(clamped.error.length, 500);
    assert.equal(clamped.errorMessage.length, 500);
    assert.equal(clamped.error.includes('supersecret'), false);
    assert.equal(clamped.probeResults[0].error.length, 500);
});

test('B05: attempt-scoped deduplication keys by jobId:attemptKey, caches terminal ACKs, honors 15m TTL & allows new attemptKey retries', () => {
    assert.equal(DEFAULT_DEDUPE_MAX_ENTRIES, 500);
    assert.equal(DEFAULT_DEDUPE_TTL_MS, 15 * 60 * 1000);

    const jobUuid = crypto.randomUUID();
    assert.equal(
        buildAttemptDedupeKey({ jobId: jobUuid, attemptKey: '2026-12-16T12:00:00.000Z' }),
        `${jobUuid}:2026-12-16T12:00:00.000Z`,
    );
    assert.equal(buildAttemptDedupeKey({ jobId: jobUuid, retryCount: 2 }), `${jobUuid}:2`);
    assert.equal(buildAttemptDedupeKey({ jobId: jobUuid }), `${jobUuid}:initial`);

    const dedupe = new JobDeduplicator(3, 15 * 60 * 1000);
    const t0 = 1_700_000_000_000;
    const key1 = `${jobUuid}:2026-12-16T12:00:00.000Z`;
    const key2 = `${jobUuid}:2026-12-16T12:01:00.000Z`;

    dedupe.markInFlight(key1, t0);
    assert.deepEqual(dedupe.check(key1, t0 + 100), { status: 'in_flight' });

    const terminalAck = { jobId: jobUuid, attemptKey: '2026-12-16T12:00:00.000Z', status: 'PRINTED', success: true };
    dedupe.recordCompletedAck(key1, terminalAck, t0 + 200);

    const replay = dedupe.check(key1, t0 + 10_000);
    assert.equal(replay.status, 'completed');
    assert.deepEqual(replay.ack, terminalAck);
    assert.deepEqual(dedupe.check(key2, t0 + 10_000), { status: 'new' });
    assert.deepEqual(dedupe.check(key1, t0 + 200 + 15 * 60 * 1000 + 1), { status: 'new' });
});

test('buildTestPrintBuffer enforces <=40-column impact lines for TM-U220B without thermal commands', () => {
    const buf = buildTestPrintBuffer({
        stationId: STATION_UUID,
        host: '192.168.0.200',
        port: 9100,
        protocol: 'escpos',
        printerId: TAG_PRINTER_UUID,
        printerName: 'Epson TM-U220B Impact Garment Tag Printer Station 1',
        lane: 'tag',
        impactMode: true,
        columns: 40,
        relayVersion: '1.1.0',
        timestamp: '2026-12-16 12:00:00 UTC',
    });

    assert.ok(buf.includes(Buffer.from([0x1b, 0x40])));
    assert.ok(buf.includes(Buffer.from([0x1b, 0x64, 0x04])));
    assert.ok(buf.includes(Buffer.from([0x1d, 0x56, 0x42, 0x00])));
    assert.equal(buf.includes(Buffer.from([0x1d, 0x76, 0x30])), false);
    assert.equal(buf.includes(Buffer.from([0x1d, 0x28, 0x6b])), false);

    const stripped = buf
        .toString('latin1')
        .replace(/\x1b[@aEd].?|\x1dV../g, '');
    for (const line of stripped.split('\n')) {
        assert.ok(line.length <= 40, `Expected line <= 40 cols, got ${line.length}: "${line}"`);
    }
});

test('N04-R2: streaming size guard rejects oversized Content-Length upfront and aborts chunked streams incrementally without buffering entire body', async () => {
    assert.equal(MAX_CLIP_CAPTURE_SEC, 120);
    assert.equal(MAX_CLIP_LIFECYCLE_SEC, 180);
    assert.equal(resolveClipDurationSec({ durationSec: 250 }), 120);

    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const webpBuf = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    assert.equal(hasValidImageMagicBytes(jpegBuf, 'image/jpeg'), true);
    assert.equal(hasValidImageMagicBytes(pngBuf, 'image/png'), true);
    assert.equal(hasValidImageMagicBytes(webpBuf, 'image/webp'), true);
    assert.equal(hasValidImageMagicBytes(Buffer.from('not an image'), 'image/jpeg'), false);

    const config = createTestConfig({ hasFfmpeg: false });
    const ctx = createJobContext(config);
    const assetUuid = crypto.randomUUID();
    const originalFetch = globalThis.fetch;

    try {
        // 1. Content-Length > maxSizeBytes aborts upfront without calling stream pull()
        let pullsOnDeclaredOversize = 0;
        let clCancelled = false;
        globalThis.fetch = async () => {
            const body = new ReadableStream(
                {
                    pull(controller) {
                        pullsOnDeclaredOversize++;
                        controller.enqueue(new Uint8Array(1024));
                    },
                    cancel() {
                        clCancelled = true;
                    },
                },
                { highWaterMark: 0 },
            );
            return new Response(body, {
                status: 200,
                headers: {
                    'content-type': 'image/jpeg',
                    'content-length': '99999999',
                },
            });
        };

        const clReject = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/huge.jpg',
                uploadUrl: 'https://storage.example/put/huge',
                storageKey: 'tenants/t1/snaps/huge.jpg',
                mediaAssetId: assetUuid,
                expectedMimeType: 'image/jpeg',
                maxSizeBytes: 1024,
            },
            ctx,
        );
        assert.equal(clReject.status, 'FAILED');
        assert.equal(clReject.errorCode, 'PAYLOAD_TOO_LARGE');
        assert.equal(clReject.storageKey, 'tenants/t1/snaps/huge.jpg');
        assert.equal(clReject.mediaAssetId, assetUuid);
        assert.equal(clCancelled, true, 'Must cancel body stream upfront on oversized Content-Length');
        assert.equal(pullsOnDeclaredOversize, 0, 'Must not pull body chunks when Content-Length exceeds maxSizeBytes');

        // 2. Chunked stream (no Content-Length) aborts immediately once bytesRead > maxSizeBytes
        let chunksEmitted = 0;
        let streamCancelled = false;
        globalThis.fetch = async () => {
            const body = new ReadableStream({
                pull(controller) {
                    chunksEmitted++;
                    if (chunksEmitted <= 20) {
                        controller.enqueue(new Uint8Array(512));
                    } else {
                        controller.close();
                    }
                },
                cancel() {
                    streamCancelled = true;
                },
            });
            return new Response(body, {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });
        };

        const streamReject = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/chunked.jpg',
                uploadUrl: 'https://storage.example/put/chunked',
                storageKey: 'tenants/t1/snaps/chunked.jpg',
                mediaAssetId: assetUuid,
                expectedMimeType: 'image/jpeg',
                maxSizeBytes: 1024,
            },
            ctx,
        );
        assert.equal(streamReject.status, 'FAILED');
        assert.equal(streamReject.errorCode, 'PAYLOAD_TOO_LARGE');
        assert.equal(streamReject.storageKey, 'tenants/t1/snaps/chunked.jpg');
        assert.equal(streamReject.mediaAssetId, assetUuid);
        assert.equal(streamCancelled, true, 'Oversized chunked stream must be cancelled incrementally');
        assert.ok(chunksEmitted <= 4, `Expected early incremental abort, but emitted ${chunksEmitted} chunks`);

        // 3. Invalid non-image HTTP 200 payload fails magic-byte guard with INVALID_MEDIA_RESPONSE and skips PUT
        let putCount = 0;
        globalThis.fetch = async (_url, init) => {
            if (init?.method === 'PUT') {
                putCount++;
                return new Response(null, { status: 200 });
            }
            return new Response(Buffer.from('not an image payload', 'utf8'), {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });
        };

        const invalidMedia = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/bad.jpg',
                uploadUrl: 'https://storage.example/put/bad',
                storageKey: 'tenants/t1/snaps/bad.jpg',
                mediaAssetId: assetUuid,
                expectedMimeType: 'image/jpeg',
            },
            ctx,
        );
        assert.equal(invalidMedia.status, 'FAILED');
        assert.equal(invalidMedia.errorCode, 'INVALID_MEDIA_RESPONSE');
        assert.equal(invalidMedia.storageKey, 'tenants/t1/snaps/bad.jpg');
        assert.equal(invalidMedia.mediaAssetId, assetUuid);
        assert.equal(putCount, 0, 'Non-image HTTP 200 payload must never be uploaded');

        // 4. Slow response body read aborted when expiresAt elapses mid-body -> JOB_EXPIRED
        globalThis.fetch = async (_url, init) => {
            const signal = init?.signal;
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/jpeg' }),
                arrayBuffer: () =>
                    new Promise((_resolve, reject) => {
                        const onAbort = () => {
                            const err = new Error('The operation was aborted');
                            err.name = 'AbortError';
                            reject(err);
                        };
                        if (signal?.aborted) {
                            onAbort();
                        } else {
                            signal?.addEventListener('abort', onAbort, { once: true });
                        }
                    }),
            };
        };

        const slowBodyExpired = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/slow.jpg',
                uploadUrl: 'https://storage.example/put/slow',
                storageKey: 'tenants/t1/snaps/slow.jpg',
                mediaAssetId: assetUuid,
                expectedMimeType: 'image/jpeg',
                expiresAt: new Date(Date.now() + 80).toISOString(),
            },
            ctx,
        );
        assert.equal(slowBodyExpired.status, 'FAILED');
        assert.equal(slowBodyExpired.errorCode, 'JOB_EXPIRED');
        assert.equal(slowBodyExpired.storageKey, 'tenants/t1/snaps/slow.jpg');
        assert.equal(slowBodyExpired.mediaAssetId, assetUuid);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('N04-R1: CAMERA_CLIP clamps upload timeout to remaining ms (< 1000ms floor = 1ms) and fails with JOB_EXPIRED when exceeded', async () => {
    const assetUuid = crypto.randomUUID();
    const storageKey = `tenants/t1/clips/${assetUuid}.mp4`;
    const config = createTestConfig({ hasFfmpeg: true });

    // Inject mock ffmpeg runner that writes a valid temp MP4 and leaves ~250ms before expiresAt
    let capturedOutputPath = '';
    const expiresAtMs = Date.now() + 2000;
    const ctx = createJobContext(config, new PrinterRegistry(), {
        runFfmpeg: async (args) => {
            capturedOutputPath = args[args.length - 1];
            await fs.promises.writeFile(capturedOutputPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
            // Wait until only ~180ms remain before expiresAt (strictly < 1000ms)
            const waitMs = Math.max(0, expiresAtMs - Date.now() - 180);
            if (waitMs > 0) {
                await new Promise((r) => setTimeout(r, waitMs));
            }
        },
    });

    const originalFetch = globalThis.fetch;
    let uploadStartedAt = 0;
    let uploadAbortedAt = 0;
    try {
        globalThis.fetch = async (_url, init) => {
            uploadStartedAt = Date.now();
            const signal = init?.signal;
            return new Promise((_resolve, reject) => {
                const onAbort = () => {
                    uploadAbortedAt = Date.now();
                    const err = new Error('The operation was aborted');
                    err.name = 'AbortError';
                    reject(err);
                };
                if (signal?.aborted) {
                    onAbort();
                } else {
                    signal?.addEventListener('abort', onAbort, { once: true });
                }
            });
        };

        const res = await handleMediaJob(
            'CAMERA_CLIP',
            {
                jobId: crypto.randomUUID(),
                rtspUrl: 'rtsp://192.168.0.50:554/h264Preview_01_main',
                uploadUrl: 'https://storage.example/put/clip',
                storageKey,
                mediaAssetId: assetUuid,
                expectedMimeType: 'video/mp4',
                maxSizeBytes: 50_000_000,
                durationSec: 1,
                expiresAt: new Date(expiresAtMs).toISOString(),
            },
            ctx,
        );

        assert.equal(res.status, 'FAILED');
        assert.equal(res.errorCode, 'JOB_EXPIRED');
        assert.equal(res.storageKey, storageKey);
        assert.equal(res.mediaAssetId, assetUuid);
        assert.ok(uploadStartedAt > 0 && uploadAbortedAt >= uploadStartedAt);
        const uploadElapsed = uploadAbortedAt - uploadStartedAt;
        assert.ok(
            uploadElapsed < 600,
            `Expected upload abort strictly within remaining <1000ms deadline, took ${uploadElapsed}ms`,
        );
        // Ensure temp MP4 file was cleaned up in finally
        assert.equal(fs.existsSync(capturedOutputPath), false);
    } finally {
        globalThis.fetch = originalFetch;
        if (capturedOutputPath && fs.existsSync(capturedOutputPath)) {
            await fs.promises.rm(capturedOutputPath, { force: true }).catch(() => undefined);
        }
    }
});

test('N01: LAN_PROBE synthesizes HTTP/HTTPS probe URLs from protocol + host + port + path without pre-built url', async () => {
    const config = createTestConfig();
    const ctx = createJobContext(config);

    const originalFetch = globalThis.fetch;
    const fetchedUrls = [];
    try {
        globalThis.fetch = async (url, init) => {
            fetchedUrls.push({ url: String(url), method: init?.method });
            return new Response(null, { status: 200 });
        };

        const probeRes = await handleLanProbeJob(
            'LAN_PROBE',
            {
                jobId: crypto.randomUUID(),
                pieceId: crypto.randomUUID(),
                targets: [
                    { protocol: 'http', host: '192.168.0.60', port: 8080, path: '/cgi-bin/api.cgi' },
                    { protocol: 'https', host: '192.168.0.61' },
                ],
            },
            ctx,
        );

        assert.equal(probeRes.status, 'COMPLETED');
        assert.equal(probeRes.success, true);
        assert.equal(probeRes.pieceId, undefined);
        assert.equal(probeRes.probeResults?.length, 2);
        assert.equal(probeRes.probeResults?.[0].protocol, 'http');
        assert.equal(probeRes.probeResults?.[0].target, 'http://192.168.0.60:8080/cgi-bin/api.cgi');
        assert.equal(probeRes.probeResults?.[0].statusCode, 200);
        assert.equal(probeRes.probeResults?.[1].protocol, 'https');
        assert.equal(probeRes.probeResults?.[1].target, 'https://192.168.0.61/');
        assert.deepEqual(
            fetchedUrls.map((f) => f.url),
            ['http://192.168.0.60:8080/cgi-bin/api.cgi', 'https://192.168.0.61/'],
        );
    } finally {
        globalThis.fetch = originalFetch;
    }
});
