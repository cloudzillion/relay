import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import { buildRelayHeaders } from '../dist/sse.js';

const STATION_UUID = '9f1e2c3d-4b5a-4e6f-8a7b-1c2d3e4f5a6b';
const RECEIPT_PRINTER_UUID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TAG_PRINTER_UUID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const RECEIPT_HW_UUID = '3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f';
const TAG_HW_UUID = '4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a';
const STANDALONE_DEV_UUID = '5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8a9b';

function createTestConfig(overrides = {}) {
    const hasFfmpeg = overrides.hasFfmpeg ?? false;
    return {
        version: '1.1.0',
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

function createJobContext(config, registry = new PrinterRegistry()) {
    return {
        config,
        registry,
        printerQueue: new PrinterQueueManager(),
        mediaQueue: new BoundedAsyncQueue(2),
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
    assert.equal(headersNoFfmpeg['x-relay-version'], '1.1.0');
    assert.ok(headersNoFfmpeg['x-relay-platform']);
    assert.ok(headersNoFfmpeg['x-relay-arch']);
});

test('B02: PrinterRegistry enforces authoritative snapshot even when stale printerIp is sent, while permitting standalone & pre-config direct routing', () => {
    const registry = new PrinterRegistry('192.168.0.250', 9100);
    assert.equal(registry.hasAuthoritativeSnapshot(), false);

    // Before any authoritative STATION_CONFIG snapshot exists, direct job printerIp routing is permitted
    const preConfig = registry.resolveTarget({
        printerId: TAG_PRINTER_UUID,
        printerIp: '192.168.0.200',
        printerPort: 9100,
        protocol: 'escpos',
    });
    assert.ok(preConfig);
    assert.equal(preConfig.source, 'job');
    assert.equal(preConfig.host, '192.168.0.200');

    // Receive authoritative STATION_CONFIG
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

    // Lookup by hardwareDeviceId & targetDeviceId
    const byHw = registry.resolveTarget({ hardwareDeviceId: TAG_HW_UUID });
    assert.ok(byHw);
    assert.equal(byHw.host, '192.168.0.200');
    assert.equal(byHw.impactMode, true);
    assert.equal(byHw.columns, 40);

    const byTargetDev = registry.resolveTarget({ targetDeviceId: RECEIPT_HW_UUID });
    assert.ok(byTargetDev);
    assert.equal(byTargetDev.host, '192.168.0.102');

    // Remove tag printer via CONFIG_UPDATE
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

    // B02: Removed explicit printerId/hardwareDeviceId/lane MUST return null EVEN IF job includes stale printerIp/host
    assert.equal(registry.resolveTarget({ printerId: TAG_PRINTER_UUID, printerIp: '192.168.0.200' }), null);
    assert.equal(registry.resolveTarget({ hardwareDeviceId: TAG_HW_UUID, host: '192.168.0.200' }), null);
    assert.equal(registry.resolveTarget({ targetDeviceId: TAG_HW_UUID, printerIp: '192.168.0.200' }), null);
    assert.equal(registry.resolveTarget({ lane: 'tag', printerIp: '192.168.0.200' }), null);
    assert.equal(registry.resolveTarget({ printerIp: '192.168.0.200' }, 'tag'), null);

    // Standalone override (isStandalone: true OR stationId: null) permits direct printerIp routing
    const standaloneFlag = registry.resolveTarget({
        isStandalone: true,
        hardwareDeviceId: STANDALONE_DEV_UUID,
        printerIp: '192.168.0.155',
        printerPort: 9100,
        protocol: 'star_line',
    });
    assert.ok(standaloneFlag);
    assert.equal(standaloneFlag.source, 'job');
    assert.equal(standaloneFlag.host, '192.168.0.155');
    assert.equal(standaloneFlag.hardwareDeviceId, STANDALONE_DEV_UUID);

    const standaloneStationNull = registry.resolveTarget({
        stationId: null,
        targetDeviceId: STANDALONE_DEV_UUID,
        printerIp: '192.168.0.156',
        printerPort: 9100,
        protocol: 'escpos',
    });
    assert.ok(standaloneStationNull);
    assert.equal(standaloneStationNull.source, 'job');
    assert.equal(standaloneStationNull.host, '192.168.0.156');
    assert.equal(standaloneStationNull.targetDeviceId, STANDALONE_DEV_UUID);
});

test('TAG_ZPL is registered and print handler fails closed with PRINTER_NOT_FOUND + strips pieceId on non-tag jobs', async () => {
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
    const jobUuid = crypto.randomUUID();
    const pieceUuid = crypto.randomUUID();

    // Even with stale printerIp, removed tag printer fails closed with PRINTER_NOT_FOUND
    const tagFail = await handlePrintJob(
        'TAG_ZPL',
        {
            jobId: jobUuid,
            stationId: STATION_UUID,
            pieceId: pieceUuid,
            hardwareDeviceId: TAG_HW_UUID,
            printerIp: '192.168.0.200',
            rawCommand: '^XA^XZ',
        },
        ctx,
    );
    assert.equal(tagFail.status, 'FAILED');
    assert.equal(tagFail.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(tagFail.pieceId, pieceUuid);

    // TEST_PRINT and RECEIPT_JOB strip stray pieceId
    const testFail = await handlePrintJob(
        'TEST_PRINT',
        {
            jobId: crypto.randomUUID(),
            pieceId: crypto.randomUUID(),
            hardwareDeviceId: crypto.randomUUID(),
            printerIp: '192.168.0.201',
        },
        ctx,
    );
    assert.equal(testFail.status, 'FAILED');
    assert.equal(testFail.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(testFail.pieceId, undefined);

    assert.equal(isTagPrintEvent('RECEIPT_JOB', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('TEST_PRINT', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('LAN_PROBE', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('CAMERA_SNAPSHOT', { pieceId: pieceUuid }), false);
    assert.equal(isTagPrintEvent('TAG_JOB', { pieceId: pieceUuid }), true);
    assert.equal(isTagPrintEvent('TAG_ZPL', { pieceId: pieceUuid }), true);
    assert.equal(isTagPrintEvent('PRINT_JOB', { pieceId: pieceUuid, lane: 'receipt' }), false);
    assert.equal(isTagPrintEvent('PRINT_JOB', { pieceId: pieceUuid, lane: 'tag' }), true);
});

test('B04: buildAckBody enforces central 32,768-char responseBody and 500-char error clamps + singular pieceId', () => {
    assert.equal(MAX_ACK_RESPONSE_BODY_CHARS, 32_768);
    assert.equal(MAX_ACK_ERROR_CHARS, 500);

    const hugeResponseBody = 'A'.repeat(50_000);
    const hugeError = `ffmpeg stderr rtsp://admin:supersecret@192.168.0.50/live ${'E'.repeat(1200)}`;
    const jobUuid = crypto.randomUUID();
    const pieceUuid = crypto.randomUUID();

    const clamped = buildAckBody(
        { version: '1.1.0' },
        {
            jobId: jobUuid,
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
    assert.equal(buildAttemptDedupeKey({ jobId: jobUuid, attemptKey: 'att-1' }), `${jobUuid}:att-1`);
    assert.equal(
        buildAttemptDedupeKey({ jobId: jobUuid, dispatchedAt: '2026-12-16T11:00:00Z' }),
        `${jobUuid}:2026-12-16T11:00:00Z`,
    );
    assert.equal(buildAttemptDedupeKey({ jobId: jobUuid, retryCount: 2 }), `${jobUuid}:2`);
    assert.equal(buildAttemptDedupeKey({ jobId: jobUuid }), `${jobUuid}:initial`);
    assert.equal(buildAttemptDedupeKey({ attemptKey: 'no-job' }), undefined);

    const dedupe = new JobDeduplicator(3, 15 * 60 * 1000);
    const t0 = 1_700_000_000_000;
    const key1 = `${jobUuid}:attempt-1`;
    const key2 = `${jobUuid}:attempt-2`;

    assert.deepEqual(dedupe.check(key1, t0), { status: 'new' });
    dedupe.markInFlight(key1, t0);
    assert.deepEqual(dedupe.check(key1, t0 + 100), { status: 'in_flight' });

    const terminalAck = { jobId: jobUuid, status: 'PRINTED', success: true };
    dedupe.recordCompletedAck(key1, terminalAck, t0 + 200);

    // Identical attemptKey within TTL returns cached terminal ACK
    const replay = dedupe.check(key1, t0 + 10_000);
    assert.equal(replay.status, 'completed');
    assert.deepEqual(replay.ack, terminalAck);

    // Manual retry with new attemptKey is treated as new
    assert.deepEqual(dedupe.check(key2, t0 + 10_000), { status: 'new' });

    // After 15m TTL expires, entry is evicted
    assert.deepEqual(dedupe.check(key1, t0 + 200 + 15 * 60 * 1000 + 1), { status: 'new' });

    // Bounded capacity eviction
    dedupe.recordCompletedAck('k:1', terminalAck, t0);
    dedupe.recordCompletedAck('k:2', terminalAck, t0 + 1);
    dedupe.recordCompletedAck('k:3', terminalAck, t0 + 2);
    dedupe.recordCompletedAck('k:4', terminalAck, t0 + 3);
    assert.equal(dedupe.size(t0 + 4), 3);
    assert.deepEqual(dedupe.check('k:1', t0 + 4), { status: 'new' });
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
        timestamp: '2026-12-16 11:00:00 UTC',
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

test('B03 & N04: media handler enforces 120s capture / 180s lifecycle bounds, magic bytes, maxSizeBytes, and full body-read expiresAt abort', async () => {
    assert.equal(MAX_CLIP_CAPTURE_SEC, 120);
    assert.equal(MAX_CLIP_LIFECYCLE_SEC, 180);
    assert.equal(resolveClipDurationSec({ durationSec: 250 }), 120);
    assert.equal(resolveClipDurationSec({ durationSec: 45 }), 45);

    // Image magic bytes checks
    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const webpBuf = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const plainTextBuf = Buffer.from('not an image body at all', 'utf8');

    assert.equal(hasValidImageMagicBytes(jpegBuf, 'image/jpeg'), true);
    assert.equal(hasValidImageMagicBytes(pngBuf, 'image/png'), true);
    assert.equal(hasValidImageMagicBytes(webpBuf, 'image/webp'), true);
    assert.equal(hasValidImageMagicBytes(pngBuf, 'image/jpeg'), false);
    assert.equal(hasValidImageMagicBytes(plainTextBuf, 'image/jpeg'), false);

    const assetUuid = crypto.randomUUID();
    const extracted = extractMediaMetadata({
        context_metadata: {
            storageKey: 'tenants/t1/clips/clip-1.mp4',
            mediaAssetId: assetUuid,
            expectedMimeType: 'video/mp4',
            maxSizeBytes: 10_485_760,
            expiresAt: '2026-12-16T12:00:00.000Z',
        },
    });
    assert.equal(extracted.storageKey, 'tenants/t1/clips/clip-1.mp4');
    assert.equal(extracted.mediaAssetId, assetUuid);
    assert.equal(extracted.expectedMimeType, 'video/mp4');
    assert.equal(extracted.maxSizeBytes, 10_485_760);

    const config = createTestConfig({ hasFfmpeg: false });
    const ctx = createJobContext(config);

    const originalFetch = globalThis.fetch;
    const putCalls = [];
    try {
        // 1. Valid PNG magic bytes + expectedMimeType image/png -> uploads with exact Content-Type: image/png
        globalThis.fetch = async (url, init) => {
            if (init?.method === 'PUT') {
                putCalls.push({ url: String(url), headers: init.headers });
                return new Response(null, { status: 200 });
            }
            return new Response(pngBuf, {
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
            });
        };

        const pngOk = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/snap.png',
                uploadUrl: 'https://storage.example/put/snap-png',
                context_metadata: {
                    storageKey: 'tenants/t1/snaps/s1.png',
                    mediaAssetId: assetUuid,
                    expectedMimeType: 'image/png',
                    maxSizeBytes: 1024,
                    expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
            },
            ctx,
        );
        assert.equal(pngOk.status, 'COMPLETED');
        assert.equal(pngOk.contentType, 'image/png');
        assert.equal(pngOk.storageKey, 'tenants/t1/snaps/s1.png');
        assert.equal(pngOk.mediaAssetId, assetUuid);
        assert.equal(putCalls.length, 1);
        assert.equal(putCalls[0].headers['Content-Type'], 'image/png');

        // 2. Non-image plain text with HTTP 200 fails magic-byte check with INVALID_MEDIA_RESPONSE
        globalThis.fetch = async () =>
            new Response(plainTextBuf, {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });

        const invalidMagic = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/bad.jpg',
                uploadUrl: 'https://storage.example/put/bad',
                context_metadata: {
                    storageKey: 'tenants/t1/snaps/bad.jpg',
                    mediaAssetId: assetUuid,
                    expectedMimeType: 'image/jpeg',
                },
            },
            ctx,
        );
        assert.equal(invalidMagic.status, 'FAILED');
        assert.equal(invalidMagic.errorCode, 'INVALID_MEDIA_RESPONSE');
        assert.equal(invalidMagic.storageKey, 'tenants/t1/snaps/bad.jpg');
        assert.equal(invalidMagic.mediaAssetId, assetUuid);
        assert.equal(putCalls.length, 1);

        // 3. Exceeding maxSizeBytes fails BEFORE PUT with PAYLOAD_TOO_LARGE
        globalThis.fetch = async () =>
            new Response(jpegBuf, {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });

        const tooLarge = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/big.jpg',
                uploadUrl: 'https://storage.example/put/big',
                context_metadata: {
                    storageKey: 'tenants/t1/snaps/big.jpg',
                    mediaAssetId: assetUuid,
                    expectedMimeType: 'image/jpeg',
                    maxSizeBytes: 4,
                },
            },
            ctx,
        );
        assert.equal(tooLarge.status, 'FAILED');
        assert.equal(tooLarge.errorCode, 'PAYLOAD_TOO_LARGE');
        assert.equal(tooLarge.storageKey, 'tenants/t1/snaps/big.jpg');
        assert.equal(tooLarge.mediaAssetId, assetUuid);
        assert.equal(putCalls.length, 1);

        // 4. Slow response body read aborted when expiresAt elapses mid-body (NOT cleared on headers!)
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

        const bodyAbort = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: crypto.randomUUID(),
                snapshotUrl: 'http://192.168.0.60/slow.jpg',
                uploadUrl: 'https://storage.example/put/slow',
                context_metadata: {
                    storageKey: 'tenants/t1/snaps/slow.jpg',
                    mediaAssetId: assetUuid,
                    expectedMimeType: 'image/jpeg',
                    expiresAt: new Date(Date.now() + 80).toISOString(),
                },
            },
            ctx,
        );
        assert.equal(bodyAbort.status, 'FAILED');
        assert.equal(bodyAbort.errorCode, 'JOB_EXPIRED');
        assert.equal(bodyAbort.storageKey, 'tenants/t1/snaps/slow.jpg');
        assert.equal(bodyAbort.mediaAssetId, assetUuid);
    } finally {
        globalThis.fetch = originalFetch;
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
