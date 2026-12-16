import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { buildCapabilities } from '../dist/config.js';
import { startRelayStream } from '../dist/sse.js';

function listenServer(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
    });
}

function waitFor(predicate, label, timeoutMs = 5000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const timer = setInterval(() => {
            const value = predicate();
            if (value) {
                clearInterval(timer);
                resolve(value);
                return;
            }
            if (Date.now() - start > timeoutMs) {
                clearInterval(timer);
                reject(new Error(`Timed out waiting for: ${label}`));
            }
        }, 25);
    });
}

test('B01: comment-only SSE server (: ping) keeps idle connection alive without watchdog churn', async (t) => {
    const stationId = crypto.randomUUID();
    const stationKey = 'cz_live_comment_keepalive_secret';
    const connections = [];
    const pingTimers = [];

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === `/api/stations/${stationId}/stream`) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
            });
            res.flushHeaders();
            res.write(': ping\n\n');
            const timer = setInterval(() => {
                if (!res.writableEnded) {
                    res.write(': ping\n\n');
                }
            }, 70);
            pingTimers.push(timer);
            connections.push({ headers: req.headers, res });
            return;
        }
        res.writeHead(404);
        res.end();
    });

    let port;
    try {
        port = await listenServer(server);
    } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
            t.skip(`Local socket bind unavailable in sandbox (${err.code})`);
            return;
        }
        throw err;
    }

    const stopStream = startRelayStream({
        version: '1.1.0',
        serverUrl: `http://127.0.0.1:${port}`,
        stationId,
        stationKey,
        reconnectIntervalMs: 100,
        maxReconnectIntervalMs: 500,
        heartbeatWatchdogMs: 220,
        heartbeatIntervalMs: 30000,
        logLevel: 'error',
        printerTimeoutMs: 2000,
        mediaTimeoutMs: 5000,
        maxConcurrentMediaJobs: 2,
        networkPolicy: { allowLoopbackTargets: true, allowNonLanTargets: false },
        hasFfmpeg: false,
        platform: process.platform,
        arch: process.arch,
        capabilities: buildCapabilities(false),
    });

    try {
        await waitFor(() => connections.length >= 1, 'initial comment-only SSE connection');
        // Wait well past 2x heartbeatWatchdogMs (220ms * 2.5 = 550ms)
        await new Promise((r) => setTimeout(r, 550));
        assert.equal(
            connections.length,
            1,
            'Comment-only `: ping` SSE traffic must keep watchdog reset with zero reconnect churn',
        );
    } finally {
        stopStream();
        for (const timer of pingTimers) clearInterval(timer);
        for (const conn of connections) {
            try {
                conn.res.end();
            } catch {
                // ignore
            }
        }
        await new Promise((r) => setTimeout(r, 50));
        server.close();
    }
});

test('End-to-end SaaS Multiverse contract: silent watchdog reconnect, heartbeat POST, B02 strict removal, B05 cached ACK replay & retry, B03/N04 camera snapshot, N01 HTTP probe', async (t) => {
    const STATION_ID = crypto.randomUUID();
    const STATION_KEY = 'cz_live_multiverse_integration_secret';
    const RECEIPT_PRINTER_ID = crypto.randomUUID();
    const TAG_PRINTER_ID = crypto.randomUUID();
    const RECEIPT_HW_ID = crypto.randomUUID();
    const TAG_HW_ID = crypto.randomUUID();
    const STANDALONE_DEVICE_ID = crypto.randomUUID();

    const streamConnections = [];
    const acks = [];
    const heartbeats = [];
    const uploaded = [];
    const receiptPrints = [];
    const tagPrints = [];

    const receiptPrinter = net.createServer((socket) => {
        const chunks = [];
        socket.on('data', (c) => chunks.push(c));
        socket.on('end', () => receiptPrints.push(Buffer.concat(chunks)));
    });
    const tagPrinter = net.createServer((socket) => {
        const chunks = [];
        socket.on('data', (c) => chunks.push(c));
        socket.on('end', () => tagPrints.push(Buffer.concat(chunks)));
    });

    const httpServer = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');

        if (req.method === 'GET' && url.pathname === `/api/stations/${STATION_ID}/stream`) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
            });
            res.flushHeaders();
            // On connection #1 send NO data after headers so true-silence watchdog triggers reconnect #2
            streamConnections.push({ headers: req.headers, res });
            return;
        }

        if (req.method === 'POST' && url.pathname === `/api/stations/${STATION_ID}/ack`) {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                acks.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v2/stations/heartbeat') {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                heartbeats.push({
                    headers: req.headers,
                    body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }

        if (req.method === 'GET' && url.pathname === '/cam/live.jpg') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]));
            return;
        }

        if ((req.method === 'HEAD' || req.method === 'GET') && url.pathname === '/cam/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }));
            return;
        }

        if (req.method === 'PUT' && url.pathname.startsWith('/storage/')) {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                uploaded.push({
                    path: url.pathname,
                    contentType: req.headers['content-type'],
                    body: Buffer.concat(chunks),
                });
                res.writeHead(200);
                res.end();
            });
            return;
        }

        res.writeHead(404);
        res.end();
    });

    let receiptPort;
    let tagPort;
    let httpPort;
    try {
        receiptPort = await listenServer(receiptPrinter);
        tagPort = await listenServer(tagPrinter);
        httpPort = await listenServer(httpServer);
    } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
            t.skip(`Local socket bind unavailable in sandbox (${err.code})`);
            return;
        }
        throw err;
    }

    const baseUrl = `http://127.0.0.1:${httpPort}`;
    const stopStream = startRelayStream({
        version: '1.1.0',
        serverUrl: baseUrl,
        stationId: STATION_ID,
        stationKey: STATION_KEY,
        fallbackPrinterIp: '127.0.0.1',
        fallbackPrinterPort: receiptPort,
        reconnectIntervalMs: 120,
        maxReconnectIntervalMs: 1000,
        heartbeatWatchdogMs: 250,
        heartbeatIntervalMs: 120,
        logLevel: 'error',
        printerTimeoutMs: 2000,
        mediaTimeoutMs: 5000,
        maxConcurrentMediaJobs: 2,
        networkPolicy: { allowLoopbackTargets: true, allowNonLanTargets: false },
        hasFfmpeg: false,
        platform: process.platform,
        arch: process.arch,
        capabilities: buildCapabilities(false),
    });

    try {
        // 1. Wait for watchdog timeout on silent stream #1 to trigger reconnect #2 with full headers
        await waitFor(() => streamConnections.length >= 2, 'watchdog-triggered reconnect #2', 4000);

        for (const conn of streamConnections.slice(0, 2)) {
            assert.equal(conn.headers['x-station-key'], STATION_KEY);
            assert.equal(conn.headers['x-relay-version'], '1.1.0');
            assert.equal(conn.headers['x-relay-ffmpeg'], 'false');
            assert.equal(String(conn.headers['x-relay-capabilities']).includes('camera.clip'), false);
            assert.equal(String(conn.headers['x-relay-capabilities']).includes('print.raw'), true);
            assert.ok(conn.headers['x-relay-platform']);
            assert.ok(conn.headers['x-relay-arch']);
        }

        const activeSse = streamConnections[1].res;
        const sendSse = (event, data) => {
            activeSse.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        const keepalive = setInterval(() => sendSse('HEARTBEAT', { ts: Date.now() }), 120);

        try {
            // 2. Push authoritative STATION_CONFIG with heartbeatUrl + receipt & tag printers
            sendSse('STATION_CONFIG', {
                heartbeatUrl: '/api/v2/stations/heartbeat',
                printers: [
                    {
                        id: RECEIPT_PRINTER_ID,
                        hardwareDeviceId: RECEIPT_HW_ID,
                        lane: 'receipt',
                        host: '127.0.0.1',
                        port: receiptPort,
                        protocol: 'starprnt',
                        isDefault: true,
                    },
                    {
                        id: TAG_PRINTER_ID,
                        hardwareDeviceId: TAG_HW_ID,
                        lane: 'tag',
                        host: '127.0.0.1',
                        port: tagPort,
                        protocol: 'escpos',
                        impactMode: true,
                        columns: 40,
                    },
                ],
            });

            const hb = await waitFor(() => heartbeats[0], 'client heartbeat POST', 3000);
            assert.equal(hb.headers['x-station-key'], STATION_KEY);
            assert.equal(hb.body.stationId, STATION_ID);
            assert.equal(hb.body.hasFfmpeg, false);

            // 3. B05: TAG_ZPL initial attempt -> redeliver same attemptKey (cached ACK replay, NO re-print) -> new attemptKey (manual retry, prints again)
            const tagJobId = crypto.randomUUID();
            const pieceId = crypto.randomUUID();
            const tagPayload = {
                jobId: tagJobId,
                attemptKey: 'attempt-1',
                stationId: STATION_ID,
                pieceId,
                hardwareDeviceId: TAG_HW_ID,
                rawBase64: Buffer.from('TAG-OK\n', 'ascii').toString('base64'),
            };

            sendSse('TAG_ZPL', tagPayload);
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 1, 'initial TAG_ZPL ack');
            assert.equal(tagPrints.length, 1);
            assert.equal(acks.find((a) => a.jobId === tagJobId).pieceId, pieceId);
            assert.equal('pieceIds' in acks.find((a) => a.jobId === tagJobId), false);

            // Redeliver exact same jobId:attemptKey -> replays cached terminal ACK without printing again
            sendSse('TAG_ZPL', tagPayload);
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 2, 'replayed cached TAG_ZPL ack');
            assert.equal(tagPrints.length, 1, 'Lost-ACK redelivery must NOT double-print physical tag');

            // Dispatch manual retry with new attemptKey -> executes normally
            sendSse('TAG_ZPL', { ...tagPayload, attemptKey: 'attempt-2' });
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 3, 'manual retry TAG_ZPL ack');
            assert.equal(tagPrints.length, 2, 'New attemptKey must execute physical retry');

            // 4. B02: Remove tag printer via CONFIG_UPDATE -> subsequent job carrying stale printerIp STILL fails closed with PRINTER_NOT_FOUND
            sendSse('CONFIG_UPDATE', {
                printers: [
                    {
                        id: RECEIPT_PRINTER_ID,
                        hardwareDeviceId: RECEIPT_HW_ID,
                        lane: 'receipt',
                        host: '127.0.0.1',
                        port: receiptPort,
                        protocol: 'starprnt',
                        isDefault: true,
                    },
                ],
            });
            await new Promise((r) => setTimeout(r, 40));

            const removedJobId = crypto.randomUUID();
            sendSse('TAG_ZPL', {
                jobId: removedJobId,
                attemptKey: 'attempt-1',
                stationId: STATION_ID,
                pieceId: crypto.randomUUID(),
                hardwareDeviceId: TAG_HW_ID,
                printerIp: '127.0.0.1',
                printerPort: tagPort,
                rawBase64: Buffer.from('STALE-IP-MUST-FAIL\n', 'ascii').toString('base64'),
            });
            const ackRemoved = await waitFor(
                () => acks.find((a) => a.jobId === removedJobId),
                'B02 removed printer fail-closed ack',
            );
            assert.equal(ackRemoved.status, 'FAILED');
            assert.equal(ackRemoved.errorCode, 'PRINTER_NOT_FOUND');
            assert.equal(tagPrints.length, 2, 'Removed printer must not be printed to even with stale job IP');
            assert.equal(receiptPrints.length, 0, 'Removed printer must not fall back to default receipt printer');

            // 5. Standalone TEST_PRINT (isStandalone: true + stationId: null + explicit printerIp) succeeds cleanly
            const standaloneJobId = crypto.randomUUID();
            sendSse('TEST_PRINT', {
                jobId: standaloneJobId,
                attemptKey: 'attempt-1',
                isStandalone: true,
                stationId: null,
                pieceId: crypto.randomUUID(), // stray pieceId must be stripped
                targetDeviceId: STANDALONE_DEVICE_ID,
                printerIp: '127.0.0.1',
                printerPort: receiptPort,
                protocol: 'starprnt',
            });
            const ackStandalone = await waitFor(
                () => acks.find((a) => a.jobId === standaloneJobId),
                'standalone TEST_PRINT ack',
            );
            assert.equal(ackStandalone.status, 'PRINTED');
            assert.equal(ackStandalone.targetDeviceId, STANDALONE_DEVICE_ID);
            assert.equal('pieceId' in ackStandalone, false);
            assert.equal('pieceIds' in ackStandalone, false);
            assert.equal(receiptPrints.length, 1);

            // 6. B03/N04: Multiverse CAMERA_SNAPSHOT with context_metadata (mediaAssetId, expectedMimeType, maxSizeBytes, expiresAt)
            const snapJobId = crypto.randomUUID();
            const mediaAssetId = crypto.randomUUID();
            sendSse('CAMERA_SNAPSHOT', {
                jobId: snapJobId,
                attemptKey: 'attempt-1',
                snapshotUrl: `${baseUrl}/cam/live.jpg`,
                uploadUrl: `${baseUrl}/storage/snaps/${mediaAssetId}.jpg`,
                context_metadata: {
                    storageKey: `tenants/t1/snaps/${mediaAssetId}.jpg`,
                    mediaAssetId,
                    expectedMimeType: 'image/jpeg',
                    maxSizeBytes: 5_242_880,
                    expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
            });
            const ackSnap = await waitFor(() => acks.find((a) => a.jobId === snapJobId), 'CAMERA_SNAPSHOT ack');
            assert.equal(ackSnap.status, 'COMPLETED');
            assert.equal(ackSnap.storageKey, `tenants/t1/snaps/${mediaAssetId}.jpg`);
            assert.equal(ackSnap.mediaAssetId, mediaAssetId);
            assert.equal(ackSnap.contentType, 'image/jpeg');
            assert.equal(uploaded.length, 1);
            assert.equal(uploaded[0].contentType, 'image/jpeg');

            // 7. N01: LAN_PROBE with protocol:'http' + host + port + path (no pre-built url)
            const probeJobId = crypto.randomUUID();
            sendSse('LAN_PROBE', {
                jobId: probeJobId,
                attemptKey: 'attempt-1',
                targets: [{ protocol: 'http', host: '127.0.0.1', port: httpPort, path: '/cam/health' }],
            });
            const ackProbe = await waitFor(() => acks.find((a) => a.jobId === probeJobId), 'N01 HTTP LAN_PROBE ack');
            assert.equal(ackProbe.status, 'COMPLETED');
            assert.equal(ackProbe.success, true);
            assert.equal(ackProbe.probeResults[0].protocol, 'http');
            assert.equal(ackProbe.probeResults[0].reachable, true);
            assert.equal(ackProbe.probeResults[0].statusCode, 200);
        } finally {
            clearInterval(keepalive);
        }
    } finally {
        stopStream();
        for (const conn of streamConnections) {
            try {
                conn.res.end();
            } catch {
                // ignore
            }
        }
        await new Promise((r) => setTimeout(r, 80));
        receiptPrinter.close();
        tagPrinter.close();
        httpServer.close();
    }
});
