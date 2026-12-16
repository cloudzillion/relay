import assert from 'node:assert/strict';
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

test('SSE watchdog forces reconnect with all x-relay-* headers, supports heartbeatUrl, fail-closed removal, and camera metadata', async (t) => {
    const STATION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const STATION_KEY = 'cz_live_integration_secret';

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
            // Send only standard SSE comment (discarded by eventsource@2.0.2) so connection #1 opens
            // and the SSE inactivity watchdog must trigger a reconnect with full x-relay-* headers
            res.write(': ping\n\n');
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
            res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]));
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
        // 1. Wait for watchdog timeout on silent stream #1 to trigger reconnect #2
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

        // Keep connection #2 alive with named HEARTBEAT every 120ms while tests run
        const keepalive = setInterval(() => sendSse('HEARTBEAT', { ts: Date.now() }), 120);

        try {
            // 2. Push STATION_CONFIG with heartbeatUrl + receipt & tag printers
            sendSse('STATION_CONFIG', {
                heartbeatUrl: '/api/v2/stations/heartbeat',
                printers: [
                    {
                        id: 'prt-receipt',
                        hardwareDeviceId: 'hw-receipt-1',
                        lane: 'receipt',
                        host: '127.0.0.1',
                        port: receiptPort,
                        protocol: 'starprnt',
                        isDefault: true,
                    },
                    {
                        id: 'prt-tag',
                        hardwareDeviceId: 'hw-tag-1',
                        lane: 'tag',
                        host: '127.0.0.1',
                        port: tagPort,
                        protocol: 'escpos',
                        impactMode: true,
                        columns: 40,
                    },
                ],
            });

            // Wait for client heartbeat POST using Relay credentials
            const hb = await waitFor(() => heartbeats[0], 'client heartbeat POST', 3000);
            assert.equal(hb.headers['x-station-key'], STATION_KEY);
            assert.equal(hb.body.stationId, STATION_ID);
            assert.equal(hb.body.hasFfmpeg, false);
            assert.equal(hb.body.capabilities.includes('camera.clip'), false);

            // 3. Dispatch TAG_ZPL -> singular pieceId only, printed to tag printer
            sendSse('TAG_ZPL', {
                jobId: 'job-tagzpl-1',
                pieceId: 'piece-777',
                hardwareDeviceId: 'hw-tag-1',
                rawBase64: Buffer.from('TAG-OK\n', 'ascii').toString('base64'),
            });
            const ackTag = await waitFor(() => acks.find((a) => a.jobId === 'job-tagzpl-1'), 'TAG_ZPL ack');
            assert.equal(ackTag.status, 'PRINTED');
            assert.equal(ackTag.pieceId, 'piece-777');
            assert.equal('pieceIds' in ackTag, false);
            assert.equal(ackTag.hardwareDeviceId, 'hw-tag-1');
            assert.equal(tagPrints.length, 1);

            // 4. Remove tag printer via CONFIG_UPDATE -> subsequent TAG_ZPL must fail closed (PRINTER_NOT_FOUND)
            sendSse('CONFIG_UPDATE', {
                printers: [
                    {
                        id: 'prt-receipt',
                        hardwareDeviceId: 'hw-receipt-1',
                        lane: 'receipt',
                        host: '127.0.0.1',
                        port: receiptPort,
                        protocol: 'starprnt',
                        isDefault: true,
                    },
                ],
            });
            await new Promise((r) => setTimeout(r, 40));

            sendSse('TAG_ZPL', {
                jobId: 'job-tagzpl-removed',
                pieceId: 'piece-888',
                hardwareDeviceId: 'hw-tag-1',
                rawBase64: Buffer.from('SHOULD-NOT-PRINT\n', 'ascii').toString('base64'),
            });
            const ackRemoved = await waitFor(
                () => acks.find((a) => a.jobId === 'job-tagzpl-removed'),
                'removed printer fail-closed ack',
            );
            assert.equal(ackRemoved.status, 'FAILED');
            assert.equal(ackRemoved.errorCode, 'PRINTER_NOT_FOUND');
            assert.equal(receiptPrints.length, 0, 'Must never misroute removed tag printer job to default receipt printer');

            // 5. Standalone TEST_PRINT (stationId: null + explicit printerIp + targetDeviceId) -> no pieceId
            sendSse('TEST_PRINT', {
                jobId: 'job-standalone-1',
                stationId: null,
                pieceId: 'stray-must-be-stripped',
                targetDeviceId: 'standalone-printer-42',
                printerIp: '127.0.0.1',
                printerPort: receiptPort,
                protocol: 'starprnt',
            });
            const ackStandalone = await waitFor(
                () => acks.find((a) => a.jobId === 'job-standalone-1'),
                'standalone TEST_PRINT ack',
            );
            assert.equal(ackStandalone.status, 'PRINTED');
            assert.equal(ackStandalone.targetDeviceId, 'standalone-printer-42');
            assert.equal('pieceId' in ackStandalone, false);
            assert.equal('pieceIds' in ackStandalone, false);
            assert.equal(receiptPrints.length, 1);

            // 6. CAMERA_SNAPSHOT with context_metadata (storageKey, mediaAssetId, expectedMimeType)
            sendSse('CAMERA_SNAPSHOT', {
                jobId: 'job-snap-e2e',
                snapshotUrl: `${baseUrl}/cam/live.jpg`,
                uploadUrl: `${baseUrl}/storage/snaps/e2e.jpg`,
                context_metadata: {
                    storageKey: 'tenants/t1/snaps/e2e.jpg',
                    mediaAssetId: 'ma-e2e-1',
                    expectedMimeType: 'image/jpeg',
                    expires_at: new Date(Date.now() + 60000).toISOString(),
                },
            });
            const ackSnap = await waitFor(() => acks.find((a) => a.jobId === 'job-snap-e2e'), 'CAMERA_SNAPSHOT ack');
            assert.equal(ackSnap.status, 'COMPLETED');
            assert.equal(ackSnap.storageKey, 'tenants/t1/snaps/e2e.jpg');
            assert.equal(ackSnap.mediaAssetId, 'ma-e2e-1');
            assert.equal(ackSnap.contentType, 'image/jpeg');
            assert.equal(uploaded.length, 1);
            assert.equal(uploaded[0].contentType, 'image/jpeg');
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
