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

test('B01: comment-only (: ping) and named HEARTBEAT SSE traffic keep idle connection alive without watchdog churn', async (t) => {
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
            let tick = 0;
            const timer = setInterval(() => {
                if (!res.writableEnded) {
                    tick++;
                    if (tick % 3 === 0) {
                        res.write(`event: HEARTBEAT\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
                    } else {
                        res.write(': ping\n\n');
                    }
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
        await waitFor(() => connections.length >= 1, 'initial SSE connection');
        // Wait well past 2.5x heartbeatWatchdogMs with only `: ping` comments + `HEARTBEAT` events
        await new Promise((r) => setTimeout(r, 560));
        assert.equal(
            connections.length,
            1,
            'Idle `: ping` and `HEARTBEAT` SSE traffic must keep watchdog reset with zero reconnect churn',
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

test('N05-R1: production Multiverse wire contract — silent watchdog reconnect, TAG_JOB (TAG_ZPL), B02-R1 authoritative IP override & removal, attemptKey replay/retry, standalone TEST_PRINT, top-level camera snapshot, HTTP LAN_PROBE', async (t) => {
    const STATION_ID = crypto.randomUUID();
    const STATION_KEY = 'cz_live_multiverse_integration_secret';
    const RECEIPT_PRINTER_ID = crypto.randomUUID();
    const TAG_PRINTER_ID = crypto.randomUUID();
    const RECEIPT_HW_ID = crypto.randomUUID();
    const TAG_HW_ID = crypto.randomUUID();
    const STANDALONE_DEVICE_ID = crypto.randomUUID();

    const streamConnections = [];
    const acks = [];
    const uploaded = [];
    const receiptPrints = [];
    const tagPrintsOld = [];
    const tagPrintsNew = [];

    const receiptPrinter = net.createServer((socket) => {
        const chunks = [];
        socket.on('data', (c) => chunks.push(c));
        socket.on('end', () => receiptPrints.push(Buffer.concat(chunks)));
    });
    const tagPrinterOld = net.createServer((socket) => {
        const chunks = [];
        socket.on('data', (c) => chunks.push(c));
        socket.on('end', () => tagPrintsOld.push(Buffer.concat(chunks)));
    });
    const tagPrinterNew = net.createServer((socket) => {
        const chunks = [];
        socket.on('data', (c) => chunks.push(c));
        socket.on('end', () => tagPrintsNew.push(Buffer.concat(chunks)));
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
            // On connection #1 send ZERO bytes after headers so true-silence watchdog triggers reconnect #2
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
    let tagOldPort;
    let tagNewPort;
    let httpPort;
    try {
        receiptPort = await listenServer(receiptPrinter);
        tagOldPort = await listenServer(tagPrinterOld);
        tagNewPort = await listenServer(tagPrinterNew);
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
        // 1. Silent stream #1 triggers watchdog reconnect #2 carrying all 6 x-relay-* headers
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

        // Keep connection #2 alive with realistic `: ping` + `HEARTBEAT` SSE traffic (no synthetic heartbeatUrl)
        let keepaliveTick = 0;
        const keepalive = setInterval(() => {
            keepaliveTick++;
            if (keepaliveTick % 2 === 0) {
                sendSse('HEARTBEAT', { ts: new Date().toISOString() });
            } else {
                activeSse.write(': ping\n\n');
            }
        }, 100);

        try {
            // 2. Push authoritative STATION_CONFIG (without synthetic heartbeatUrl)
            sendSse('STATION_CONFIG', {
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
                        port: tagOldPort,
                        protocol: 'escpos',
                        impactMode: true,
                        columns: 40,
                    },
                ],
            });

            // 3. Production Multiverse TAG_JOB (`jobType: 'TAG_ZPL'`, `printerId`, timestamp-style `attemptKey`)
            // + B05 cached ACK replay (forwarding attemptKey) + manual retry with new timestamp attemptKey
            const tagJobId = crypto.randomUUID();
            const pieceId = crypto.randomUUID();
            const attempt1 = '2026-12-16T12:00:00.000Z';
            const attempt2 = '2026-12-16T12:01:00.000Z';
            const tagPayload = {
                jobId: tagJobId,
                jobType: 'TAG_ZPL',
                attemptKey: attempt1,
                stationId: STATION_ID,
                pieceId,
                printerId: TAG_PRINTER_ID,
                rawBase64: Buffer.from('TAG-OK\n', 'ascii').toString('base64'),
            };

            sendSse('TAG_JOB', tagPayload);
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 1, 'initial TAG_JOB ack');
            assert.equal(tagPrintsOld.length, 1);
            assert.equal(acks.find((a) => a.jobId === tagJobId).pieceId, pieceId);
            assert.equal(acks.find((a) => a.jobId === tagJobId).attemptKey, attempt1);
            assert.equal('pieceIds' in acks.find((a) => a.jobId === tagJobId), false);

            // Lost-ACK redelivery with identical attemptKey replays cached ACK WITHOUT re-printing
            sendSse('TAG_JOB', tagPayload);
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 2, 'cached TAG_JOB replay ack');
            assert.equal(tagPrintsOld.length, 1);
            assert.equal(acks.filter((a) => a.jobId === tagJobId)[1].attemptKey, attempt1);

            // 4. B02-R1: Update tag printer port via CONFIG_UPDATE -> manual retry carrying OLD stale printerPort MUST route to NEW registry port!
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
                    {
                        id: TAG_PRINTER_ID,
                        hardwareDeviceId: TAG_HW_ID,
                        lane: 'tag',
                        host: '127.0.0.1',
                        port: tagNewPort,
                        protocol: 'escpos',
                        impactMode: true,
                        columns: 40,
                    },
                ],
            });
            await new Promise((r) => setTimeout(r, 40));

            sendSse('TAG_JOB', {
                ...tagPayload,
                attemptKey: attempt2,
                printerIp: '127.0.0.1',
                printerPort: tagOldPort, // Stale port from before CONFIG_UPDATE!
            });
            await waitFor(() => acks.filter((a) => a.jobId === tagJobId).length >= 3, 'manual retry TAG_JOB ack');
            const retryAck = acks.filter((a) => a.jobId === tagJobId)[2];
            assert.equal(retryAck.status, 'PRINTED');
            assert.equal(retryAck.attemptKey, attempt2);
            assert.equal(retryAck.targetPort, tagNewPort);
            assert.equal(tagPrintsOld.length, 1, 'Stale job port must NOT be dialed after CONFIG_UPDATE');
            assert.equal(tagPrintsNew.length, 1, 'Authoritative updated registry port MUST receive print');

            // 5. B02-R1: Remove tag printer via CONFIG_UPDATE -> subsequent job carrying stale printerIp/port fails closed (PRINTER_NOT_FOUND)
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
            sendSse('TAG_JOB', {
                jobId: removedJobId,
                jobType: 'TAG_ZPL',
                attemptKey: '2026-12-16T12:02:00.000Z',
                stationId: STATION_ID,
                pieceId: crypto.randomUUID(),
                printerId: TAG_PRINTER_ID,
                hardwareDeviceId: RECEIPT_HW_ID, // Removed printerId paired with valid receipt hardwareDeviceId
                printerIp: '127.0.0.1',
                printerPort: tagNewPort,
                rawBase64: Buffer.from('MUST-FAIL\n', 'ascii').toString('base64'),
            });
            const ackRemoved = await waitFor(
                () => acks.find((a) => a.jobId === removedJobId),
                'B02-R1 removed/conflicting printer fail-closed ack',
            );
            assert.equal(ackRemoved.status, 'FAILED');
            assert.equal(ackRemoved.errorCode, 'PRINTER_NOT_FOUND');
            assert.equal(ackRemoved.attemptKey, '2026-12-16T12:02:00.000Z');
            assert.equal(tagPrintsNew.length, 1);
            assert.equal(receiptPrints.length, 0);

            // 6. Standalone TEST_PRINT with explicit `isStandalone: true` succeeds cleanly and strips stray pieceId
            const standaloneJobId = crypto.randomUUID();
            sendSse('TEST_PRINT', {
                jobId: standaloneJobId,
                attemptKey: '2026-12-16T12:03:00.000Z',
                isStandalone: true,
                stationId: null,
                pieceId: crypto.randomUUID(),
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
            assert.equal(ackStandalone.attemptKey, '2026-12-16T12:03:00.000Z');
            assert.equal(ackStandalone.targetDeviceId, STANDALONE_DEVICE_ID);
            assert.equal('pieceId' in ackStandalone, false);
            assert.equal('pieceIds' in ackStandalone, false);
            assert.equal(receiptPrints.length, 1);

            // 7. Production Multiverse CAMERA_SNAPSHOT with TOP-LEVEL camera metadata fields
            const snapJobId = crypto.randomUUID();
            const mediaAssetId = crypto.randomUUID();
            const storageKey = `tenants/t1/snaps/${mediaAssetId}.jpg`;
            sendSse('CAMERA_SNAPSHOT', {
                jobId: snapJobId,
                attemptKey: '2026-12-16T12:04:00.000Z',
                snapshotUrl: `${baseUrl}/cam/live.jpg`,
                uploadUrl: `${baseUrl}/storage/snaps/${mediaAssetId}.jpg`,
                storageKey,
                mediaAssetId,
                expectedMimeType: 'image/jpeg',
                maxSizeBytes: 5_242_880,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
            });
            const ackSnap = await waitFor(() => acks.find((a) => a.jobId === snapJobId), 'CAMERA_SNAPSHOT ack');
            assert.equal(ackSnap.status, 'COMPLETED');
            assert.equal(ackSnap.attemptKey, '2026-12-16T12:04:00.000Z');
            assert.equal(ackSnap.storageKey, storageKey);
            assert.equal(ackSnap.mediaAssetId, mediaAssetId);
            assert.equal(ackSnap.contentType, 'image/jpeg');
            assert.equal(uploaded.length, 1);
            assert.equal(uploaded[0].contentType, 'image/jpeg');

            // 8. N01: LAN_PROBE with protocol:'http' + host + port + path (no pre-built url)
            const probeJobId = crypto.randomUUID();
            sendSse('LAN_PROBE', {
                jobId: probeJobId,
                attemptKey: '2026-12-16T12:05:00.000Z',
                targets: [{ protocol: 'http', host: '127.0.0.1', port: httpPort, path: '/cam/health' }],
            });
            const ackProbe = await waitFor(() => acks.find((a) => a.jobId === probeJobId), 'HTTP LAN_PROBE ack');
            assert.equal(ackProbe.status, 'COMPLETED');
            assert.equal(ackProbe.success, true);
            assert.equal(ackProbe.attemptKey, '2026-12-16T12:05:00.000Z');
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
        tagPrinterOld.close();
        tagPrinterNew.close();
        httpServer.close();
    }
});
