import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAckBody } from '../dist/ack.js';
import { buildCapabilities } from '../dist/config.js';
import { CAPABILITY_HANDLERS } from '../dist/handlers/index.js';
import { extractMediaMetadata, handleMediaJob, MAX_CLIP_DURATION_SEC } from '../dist/handlers/media.js';
import { handlePrintJob, isTagPrintEvent } from '../dist/handlers/print.js';
import { handleLanProbeJob } from '../dist/handlers/probe.js';
import { BoundedAsyncQueue } from '../dist/handlers/types.js';
import { PrinterQueueManager } from '../dist/printer.js';
import { buildTestPrintBuffer } from '../dist/protocols.js';
import { PrinterRegistry } from '../dist/registry.js';
import { buildRelayHeaders } from '../dist/sse.js';

function createTestConfig(overrides = {}) {
    const hasFfmpeg = overrides.hasFfmpeg ?? false;
    return {
        version: '1.1.0',
        serverUrl: 'https://cloudzillion.com',
        stationId: '11111111-2222-3333-4444-555555555555',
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

test('PrinterRegistry supports hardwareDeviceId/targetDeviceId and fails closed on missing or removed routes', () => {
    const registry = new PrinterRegistry('192.168.0.250', 9100);
    registry.applyConfigUpdate({
        printers: [
            {
                id: 'prt-receipt',
                hardwareDeviceId: 'hw-receipt-01',
                lane: 'receipt',
                host: '192.168.0.102',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
            {
                id: 'prt-tag',
                hardwareDeviceId: 'hw-tag-02',
                lane: 'tag',
                host: '192.168.0.200',
                port: 9100,
                protocol: 'escpos',
                impactMode: true,
                columns: 40,
            },
        ],
    });

    // Lookup by hardwareDeviceId & targetDeviceId
    const byHw = registry.resolveTarget({ hardwareDeviceId: 'hw-tag-02' });
    assert.ok(byHw);
    assert.equal(byHw.host, '192.168.0.200');
    assert.equal(byHw.protocol, 'escpos');
    assert.equal(byHw.impactMode, true);
    assert.equal(byHw.columns, 40);

    const byTargetDev = registry.resolveTarget({ targetDeviceId: 'hw-receipt-01' });
    assert.ok(byTargetDev);
    assert.equal(byTargetDev.host, '192.168.0.102');
    assert.equal(byTargetDev.protocol, 'starprnt');

    // Standalone device with stationId: null + explicit IP + targetDeviceId resolves directly
    const standalone = registry.resolveTarget({
        printerIp: '192.168.0.155',
        printerPort: 9100,
        targetDeviceId: 'standalone-dev-99',
        protocol: 'star_line',
    });
    assert.ok(standalone);
    assert.equal(standalone.source, 'job');
    assert.equal(standalone.host, '192.168.0.155');
    assert.equal(standalone.targetDeviceId, 'standalone-dev-99');
    assert.equal(standalone.protocol, 'star_line');

    // Remove tag printer via CONFIG_UPDATE -> must fail closed (NEVER fall back to default receipt or env_fallback)
    registry.applyConfigUpdate({
        printers: [
            {
                id: 'prt-receipt',
                hardwareDeviceId: 'hw-receipt-01',
                lane: 'receipt',
                host: '192.168.0.102',
                port: 9100,
                protocol: 'starprnt',
                isDefault: true,
            },
        ],
    });

    assert.equal(registry.resolveTarget({ printerId: 'prt-tag' }), null);
    assert.equal(registry.resolveTarget({ hardwareDeviceId: 'hw-tag-02' }), null);
    assert.equal(registry.resolveTarget({ targetDeviceId: 'hw-tag-02' }), null);
    assert.equal(registry.resolveTarget({}, 'tag'), null);
    assert.equal(registry.resolveTarget({ lane: 'tag' }), null);

    // Generic job with NO explicit ID or lane still falls back to default printer
    const generic = registry.resolveTarget({});
    assert.ok(generic);
    assert.equal(generic.host, '192.168.0.102');
    assert.equal(generic.source, 'registry_default');
});

test('TAG_ZPL is registered and print handler fails closed with PRINTER_NOT_FOUND + strips pieceId on non-tag jobs', async () => {
    assert.equal(typeof CAPABILITY_HANDLERS.TAG_ZPL, 'function');

    const config = createTestConfig();
    const registry = new PrinterRegistry('192.168.0.250', 9100);
    registry.applyConfigUpdate({
        printers: [
            { id: 'prt-receipt', lane: 'receipt', host: '192.168.0.102', port: 9100, protocol: 'starprnt', isDefault: true },
        ],
    });
    const ctx = createJobContext(config, registry);

    // TAG_ZPL when tag lane is missing -> PRINTER_NOT_FOUND, echoes singular pieceId
    const tagFail = await handlePrintJob(
        'TAG_ZPL',
        { jobId: 'job-tag-1', pieceId: 'piece-1', rawCommand: '^XA^XZ' },
        ctx,
    );
    assert.equal(tagFail.status, 'FAILED');
    assert.equal(tagFail.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(tagFail.pieceId, 'piece-1');

    // TEST_PRINT and RECEIPT_JOB with accidental pieceId -> pieceId MUST be stripped
    const testFail = await handlePrintJob(
        'TEST_PRINT',
        { jobId: 'job-test-1', pieceId: 'stray-piece', hardwareDeviceId: 'missing-hw' },
        ctx,
    );
    assert.equal(testFail.status, 'FAILED');
    assert.equal(testFail.errorCode, 'PRINTER_NOT_FOUND');
    assert.equal(testFail.pieceId, undefined);
    assert.equal(testFail.hardwareDeviceId, 'missing-hw');

    assert.equal(isTagPrintEvent('RECEIPT_JOB', { pieceId: 'p1' }), false);
    assert.equal(isTagPrintEvent('TEST_PRINT', { pieceId: 'p1' }), false);
    assert.equal(isTagPrintEvent('LAN_PROBE', { pieceId: 'p1' }), false);
    assert.equal(isTagPrintEvent('CAMERA_SNAPSHOT', { pieceId: 'p1' }), false);
    assert.equal(isTagPrintEvent('TAG_JOB', { pieceId: 'p1' }), true);
    assert.equal(isTagPrintEvent('TAG_ZPL', { pieceId: 'p1' }), true);
    assert.equal(isTagPrintEvent('PRINT_JOB', { pieceId: 'p1', lane: 'receipt' }), false);
    assert.equal(isTagPrintEvent('PRINT_JOB', { pieceId: 'p1', lane: 'tag' }), true);
});

test('buildAckBody emits only singular pieceId (never pieceId + pieceIds) and preserves media/device IDs', () => {
    const tagBody = buildAckBody(
        { version: '1.1.0' },
        {
            jobId: 'job-1',
            pieceId: 'piece-abc',
            hardwareDeviceId: 'hw-1',
            targetDeviceId: 'dev-1',
            status: 'PRINTED',
            success: true,
        },
    );
    assert.equal(tagBody.pieceId, 'piece-abc');
    assert.equal('pieceIds' in tagBody, false);
    assert.equal('jobIds' in tagBody, false);
    assert.equal(tagBody.hardwareDeviceId, 'hw-1');
    assert.equal(tagBody.targetDeviceId, 'dev-1');

    const mediaBody = buildAckBody(
        { version: '1.1.0' },
        {
            jobId: 'job-cam-1',
            capability: 'camera.snapshot',
            storageKey: 'tenants/t1/snaps/s1.jpg',
            mediaAssetId: 'asset-999',
            status: 'FAILED',
            success: false,
            errorCode: 'JOB_EXPIRED',
            error: 'Expired',
        },
    );
    assert.equal(mediaBody.storageKey, 'tenants/t1/snaps/s1.jpg');
    assert.equal(mediaBody.mediaAssetId, 'asset-999');
    assert.equal('pieceId' in mediaBody, false);
    assert.equal('pieceIds' in mediaBody, false);
});

test('buildTestPrintBuffer enforces <=40-column impact lines for TM-U220B without thermal commands', () => {
    const buf = buildTestPrintBuffer({
        stationId: '11111111-2222-3333-4444-555555555555',
        host: '192.168.0.200',
        port: 9100,
        protocol: 'escpos',
        printerId: 'hardware-device-12345678-90ab-cdef-1234-567890abcdef',
        printerName: 'Epson TM-U220B Impact Garment Tag Printer Station 1',
        lane: 'tag',
        impactMode: true,
        columns: 40,
        relayVersion: '1.1.0',
        timestamp: '2026-12-16 10:00:00 UTC',
    });

    // Must contain impact-safe init, feed, partial cut; must NOT contain thermal raster (1D 76 30) or QR (1D 28 6B)
    assert.ok(buf.includes(Buffer.from([0x1b, 0x40])));
    assert.ok(buf.includes(Buffer.from([0x1b, 0x64, 0x04])));
    assert.ok(buf.includes(Buffer.from([0x1d, 0x56, 0x42, 0x00])));
    assert.equal(buf.includes(Buffer.from([0x1d, 0x76, 0x30])), false);
    assert.equal(buf.includes(Buffer.from([0x1d, 0x28, 0x6b])), false);

    // Strip ESC/GS binary command sequences and verify every printed line is <= 40 columns
    const stripped = buf
        .toString('latin1')
        .replace(/\x1b[@aEd].?|\x1dV../g, '');
    const lines = stripped.split('\n');
    for (const line of lines) {
        assert.ok(line.length <= 40, `Expected line <= 40 cols, got ${line.length}: "${line}"`);
    }
});

test('media handler extracts nested context_metadata, enforces expires_at & expectedMimeType, and echoes storageKey + mediaAssetId on all failures', async () => {
    assert.equal(MAX_CLIP_DURATION_SEC, 180);

    const extracted = extractMediaMetadata({
        context_metadata: {
            storageKey: 'clips/k1.mp4',
            mediaAssetId: 'ma-1',
            expectedMimeType: 'video/mp4',
            expires_at: '2026-12-16T12:00:00.000Z',
        },
    });
    assert.equal(extracted.storageKey, 'clips/k1.mp4');
    assert.equal(extracted.mediaAssetId, 'ma-1');
    assert.equal(extracted.expectedMimeType, 'video/mp4');
    assert.equal(extracted.expiresAtMs, Date.parse('2026-12-16T12:00:00.000Z'));

    const config = createTestConfig({ hasFfmpeg: false });
    const ctx = createJobContext(config);

    // 1. Expired CAMERA_CLIP fails fast with JOB_EXPIRED and echoes storageKey + mediaAssetId
    const expiredClip = await handleMediaJob(
        'CAMERA_CLIP',
        {
            jobId: 'clip-exp-1',
            rtspUrl: 'rtsp://192.168.0.50:554/stream',
            uploadUrl: 'https://storage.example/upload',
            context_metadata: {
                storageKey: 'clips/expired.mp4',
                mediaAssetId: 'asset-exp-1',
                expires_at: new Date(Date.now() - 5000).toISOString(),
            },
        },
        ctx,
    );
    assert.equal(expiredClip.status, 'FAILED');
    assert.equal(expiredClip.errorCode, 'JOB_EXPIRED');
    assert.equal(expiredClip.storageKey, 'clips/expired.mp4');
    assert.equal(expiredClip.mediaAssetId, 'asset-exp-1');
    assert.equal(expiredClip.pieceId, undefined);

    // 2. CAMERA_CLIP without ffmpeg fails with DEPENDENCY_MISSING and echoes storageKey + mediaAssetId
    const noFfmpegClip = await handleMediaJob(
        'CAMERA_CLIP',
        {
            jobId: 'clip-noffmpeg-1',
            rtspUrl: 'rtsp://192.168.0.50:554/stream',
            uploadUrl: 'https://storage.example/upload',
            storageKey: 'clips/no-ffmpeg.mp4',
            mediaAssetId: 'asset-noffmpeg-1',
            expires_at: new Date(Date.now() + 60000).toISOString(),
        },
        ctx,
    );
    assert.equal(noFfmpegClip.status, 'FAILED');
    assert.equal(noFfmpegClip.errorCode, 'DEPENDENCY_MISSING');
    assert.equal(noFfmpegClip.storageKey, 'clips/no-ffmpeg.mp4');
    assert.equal(noFfmpegClip.mediaAssetId, 'asset-noffmpeg-1');

    // 3. CAMERA_SNAPSHOT enforces expectedMimeType over camera Content-Type & rejects HTML error pages
    const originalFetch = globalThis.fetch;
    const putCalls = [];
    try {
        // Case A: Camera returns application/octet-stream, expectedMimeType is image/jpeg -> PUT uses image/jpeg
        globalThis.fetch = async (url, init) => {
            if (init?.method === 'PUT') {
                putCalls.push({ url: String(url), headers: init.headers, body: init.body });
                return new Response(null, { status: 200 });
            }
            return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]), {
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
            });
        };

        const snapOk = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: 'snap-mime-1',
                snapshotUrl: 'http://192.168.0.60/snap.jpg',
                uploadUrl: 'https://storage.example/put/snap1',
                uploadHeaders: { 'content-type': 'wrong/type', 'x-sig': 'ok' },
                context_metadata: {
                    storageKey: 'snaps/snap1.jpg',
                    mediaAssetId: 'asset-snap-1',
                    expectedMimeType: 'image/jpeg',
                    expires_at: new Date(Date.now() + 60000).toISOString(),
                },
            },
            ctx,
        );
        assert.equal(snapOk.status, 'COMPLETED');
        assert.equal(snapOk.success, true);
        assert.equal(snapOk.storageKey, 'snaps/snap1.jpg');
        assert.equal(snapOk.mediaAssetId, 'asset-snap-1');
        assert.equal(snapOk.contentType, 'image/jpeg');
        assert.equal(putCalls.length, 1);
        assert.equal(putCalls[0].headers['Content-Type'], 'image/jpeg');
        assert.equal('content-type' in putCalls[0].headers, false);

        // Case B: Camera returns HTTP 200 HTML error page -> rejected BEFORE PUT, echoes storageKey + mediaAssetId
        globalThis.fetch = async (url, init) => {
            if (init?.method === 'PUT') {
                putCalls.push({ url: String(url), headers: init.headers });
                return new Response(null, { status: 200 });
            }
            return new Response('<!DOCTYPE html><html><body>Login Required</body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
            });
        };

        const snapHtml = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: 'snap-html-1',
                snapshotUrl: 'http://192.168.0.60/snap.jpg',
                uploadUrl: 'https://storage.example/put/snap2',
                context_metadata: {
                    storageKey: 'snaps/snap2.jpg',
                    mediaAssetId: 'asset-snap-2',
                    expectedMimeType: 'image/jpeg',
                },
            },
            ctx,
        );
        assert.equal(snapHtml.status, 'FAILED');
        assert.equal(snapHtml.errorCode, 'INVALID_MEDIA_RESPONSE');
        assert.equal(snapHtml.storageKey, 'snaps/snap2.jpg');
        assert.equal(snapHtml.mediaAssetId, 'asset-snap-2');
        assert.equal(putCalls.length, 1, 'HTML error page must not be uploaded');

        // Case C: Presigned PUT fails HTTP 403 -> failure ACK still echoes storageKey + mediaAssetId
        globalThis.fetch = async (_url, init) => {
            if (init?.method === 'PUT') {
                return new Response('Forbidden', { status: 403 });
            }
            return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            });
        };

        const snapPutFail = await handleMediaJob(
            'CAMERA_SNAPSHOT',
            {
                jobId: 'snap-putfail-1',
                snapshotUrl: 'http://192.168.0.60/snap.jpg',
                uploadUrl: 'https://storage.example/put/snap3',
                storageKey: 'snaps/snap3.jpg',
                mediaAssetId: 'asset-snap-3',
                expectedMimeType: 'image/jpeg',
            },
            ctx,
        );
        assert.equal(snapPutFail.status, 'FAILED');
        assert.equal(snapPutFail.errorCode, 'UPLOAD_HTTP_403');
        assert.equal(snapPutFail.storageKey, 'snaps/snap3.jpg');
        assert.equal(snapPutFail.mediaAssetId, 'asset-snap-3');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('LAN_PROBE returns COMPLETED + success:false on unreachable/blocked targets and never attaches pieceId', async () => {
    const config = createTestConfig();
    const ctx = createJobContext(config);

    const res = await handleLanProbeJob(
        'LAN_PROBE',
        {
            jobId: 'probe-policy-1',
            pieceId: 'should-be-ignored',
            targets: [{ host: '8.8.8.8', port: 9100 }],
        },
        ctx,
    );
    assert.equal(res.status, 'COMPLETED');
    assert.equal(res.success, false);
    assert.equal(res.errorCode, 'TARGET_BLOCKED_POLICY');
    assert.equal(res.pieceId, undefined);
    assert.equal(res.probeResults?.length, 1);
    assert.equal(res.probeResults?.[0].reachable, false);
});
