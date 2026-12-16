// src/sse.ts
import diagnosticsChannel from 'diagnostics_channel';
import EventSource from 'eventsource';
import http from 'http';
import https from 'https';
import net from 'net';
import type { Duplex } from 'stream';
import { sendAck, type AckPayload } from './ack.js';
import type { RelayConfig } from './config.js';
import {
    buildAttemptDedupeKey,
    DEFAULT_DEDUPE_MAX_ENTRIES,
    DEFAULT_DEDUPE_TTL_MS,
    JobDeduplicator,
} from './dedupe.js';
import { CAPABILITY_HANDLERS, JOB_EVENT_NAMES, isJobEventType } from './handlers/index.js';
import { extractMediaMetadata } from './handlers/media.js';
import { isTagPrintEvent } from './handlers/print.js';
import { BoundedAsyncQueue, type JobEventType, type RelayJobContext } from './handlers/types.js';
import { clearLiveStatus, getTimestamp, logger } from './logger.js';
import { PrinterQueueManager } from './printer.js';
import { PrinterRegistry, type StationConfigPayload } from './registry.js';

export type { PrintJobData } from './handlers/print.js';

const CONFIG_EVENT_NAMES = [
    'CONNECTED',
    'STATION_CONFIG',
    'CONFIG_UPDATE',
    'PRINTER_CONFIG',
    'PRINTERS_SYNC',
] as const;

const CONFIG_EVENT_SET = new Set<string>(CONFIG_EVENT_NAMES);
const KEEPALIVE_EVENTS = new Set<string>(['PING', 'HEARTBEAT', 'KEEPALIVE', 'KEEP-ALIVE']);
const MEDIA_EVENTS = new Set<JobEventType>(['CAMERA_SNAPSHOT', 'CAMERA_CLIP', 'LOCAL_FETCH']);

export type ExtendedEventSourceInit = EventSource.EventSourceInitDict & {
    agent?: http.Agent;
    https?: EventSource.EventSourceInitDict['https'] & {
        servername?: string;
        agent?: https.Agent;
    };
};

export type StartRelayStreamOptions = {
    EventSourceCtor?: typeof EventSource;
};

export class ObservedHttpsAgent extends https.Agent {
    private readonly onSocket: (socket: net.Socket) => void;

    constructor(onSocket: (socket: net.Socket) => void) {
        super({ keepAlive: false });
        this.onSocket = onSocket;
    }

    override createConnection(
        options: https.RequestOptions | Parameters<typeof net.connect>[0],
        callback?: (err: Error | null, stream: Duplex) => void,
    ): net.Socket {
        const wrappedCb = callback
            ? (err: Error | null, stream: Duplex) => {
                  if (!err && stream instanceof net.Socket) {
                      this.onSocket(stream);
                  }
                  callback(err, stream);
              }
            : undefined;
        const socket = super.createConnection(options as never, wrappedCb as never) as net.Socket;
        if (socket) {
            this.onSocket(socket);
        }
        return socket;
    }
}

export class ObservedHttpAgent extends http.Agent {
    private readonly onSocket: (socket: net.Socket) => void;

    constructor(onSocket: (socket: net.Socket) => void) {
        super({ keepAlive: false });
        this.onSocket = onSocket;
    }

    override createConnection(
        options: http.ClientRequestArgs | Parameters<typeof net.connect>[0],
        callback?: (err: Error | null, stream: Duplex) => void,
    ): net.Socket {
        const wrappedCb = callback
            ? (err: Error | null, stream: Duplex) => {
                  if (!err && stream instanceof net.Socket) {
                      this.onSocket(stream);
                  }
                  callback(err, stream);
              }
            : undefined;
        const socket = super.createConnection(options as never, wrappedCb as never) as net.Socket;
        if (socket) {
            this.onSocket(socket);
        }
        return socket;
    }
}

export function buildEventSourceInit(
    streamUrl: string,
    config: RelayConfig,
    onSocket: (socket: net.Socket) => void,
): { initDict: ExtendedEventSourceInit; agent: http.Agent | https.Agent } {
    const parsedUrl = new URL(streamUrl);
    const headers = buildRelayHeaders(config);

    if (parsedUrl.protocol === 'https:') {
        const agent = new ObservedHttpsAgent(onSocket);
        return {
            agent,
            initDict: {
                headers,
                https: {
                    servername: parsedUrl.hostname,
                    agent,
                },
            },
        };
    }

    const agent = new ObservedHttpAgent(onSocket);
    return {
        agent,
        initDict: {
            headers,
            agent,
        },
    };
}

function capabilityForEvent(eventType: JobEventType): string {
    if (eventType === 'CAMERA_SNAPSHOT') return 'camera.snapshot';
    if (eventType === 'CAMERA_CLIP') return 'camera.clip';
    if (eventType === 'LOCAL_FETCH') return 'local.http';
    if (eventType === 'LAN_PROBE') return 'lan.probe';
    return 'print.raw';
}

function resolveSameOriginUrl(rawTarget: string, baseServerUrl: string): string | null {
    try {
        const base = new URL(baseServerUrl);
        const resolved = new URL(rawTarget, base);
        if (resolved.origin !== base.origin) {
            logger.warn(
                `Ignoring heartbeatUrl with mismatched origin (${resolved.origin} !== ${base.origin}).`,
            );
            return null;
        }
        return resolved.toString();
    } catch {
        return null;
    }
}

export function buildRelayHeaders(config: RelayConfig): Record<string, string> {
    return {
        'x-station-key': config.stationKey,
        'x-relay-version': config.version,
        'x-relay-capabilities': config.capabilities.join(','),
        'x-relay-platform': config.platform,
        'x-relay-arch': config.arch,
        'x-relay-ffmpeg': String(config.hasFfmpeg),
    };
}

export function startRelayStream(config: RelayConfig, options?: StartRelayStreamOptions): () => void {
    const EventSourceImpl = options?.EventSourceCtor ?? EventSource;
    const streamUrl = `${config.serverUrl}/api/stations/${config.stationId}/stream`;
    const parsedStreamUrl = new URL(streamUrl);
    const expectedStreamPath = `${parsedStreamUrl.pathname}${parsedStreamUrl.search}`;
    logger.info(`v${config.version} connecting to ${streamUrl}...`);

    const registry = new PrinterRegistry(config.fallbackPrinterIp, config.fallbackPrinterPort);
    const printerQueue = new PrinterQueueManager();
    const mediaQueue = new BoundedAsyncQueue(config.maxConcurrentMediaJobs);
    const deduplicator = new JobDeduplicator<AckPayload>(DEFAULT_DEDUPE_MAX_ENTRIES, DEFAULT_DEDUPE_TTL_MS);

    const jobContext: RelayJobContext = {
        config,
        registry,
        printerQueue,
        mediaQueue,
    };

    let es: EventSource | null = null;
    let activeAgent: http.Agent | https.Agent | null = null;
    let activeSocket: net.Socket | null = null;
    let activeResponse: http.IncomingMessage | null = null;
    let isTerminated = false;
    let tickerTimer: NodeJS.Timeout | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let heartbeatPostTimer: NodeJS.Timeout | null = null;
    let reconnectAttempt = 0;

    // Optional client-initiated heartbeat POST target (configured via env or STATION_CONFIG)
    let activeHeartbeatUrl: string | null = config.heartbeatUrl
        ? resolveSameOriginUrl(config.heartbeatUrl, config.serverUrl)
        : null;
    let activeHeartbeatIntervalMs = config.heartbeatIntervalMs;

    // Heartbeat & status tracking
    const EXPECTED_PING_INTERVAL_SEC = 45;
    let secondsUntilNextPing = EXPECTED_PING_INTERVAL_SEC;
    let connectionUptimeSec = 0;
    let isConnected = false;
    let lastActivityAt = 0;

    function renderStatusLine(): void {
        if (!process.stdout.isTTY || !isConnected) return;

        const uptimeMins = Math.floor(connectionUptimeSec / 60);
        const uptimeSecs = connectionUptimeSec % 60;
        const uptimeStr = `${uptimeMins}m ${uptimeSecs}s`;

        const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
        const spinner = frames[connectionUptimeSec % frames.length];

        const pingStatus =
            secondsUntilNextPing > 0
                ? `Next ping in: ${secondsUntilNextPing}s`
                : 'Heartbeat syncing...';

        process.stdout.write(
            `\r\x1b[K[${getTimestamp()}] ${spinner} [Active] Uptime: ${uptimeStr} | ${pingStatus} `,
        );
    }

    function startTicker(): void {
        if (tickerTimer) clearInterval(tickerTimer);
        tickerTimer = setInterval(() => {
            if (isConnected) {
                connectionUptimeSec++;
                if (secondsUntilNextPing > 0) {
                    secondsUntilNextPing--;
                }
                renderStatusLine();
            }
        }, 1000);
    }

    function stopTicker(): void {
        if (tickerTimer) {
            clearInterval(tickerTimer);
            tickerTimer = null;
        }
        clearLiveStatus();
    }

    function clearWatchdog(): void {
        if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
    }

    function resetWatchdog(): void {
        clearWatchdog();
        if (isTerminated) return;
        const timeoutMs = config.heartbeatWatchdogMs;
        watchdogTimer = setTimeout(() => {
            watchdogTimer = null;
            if (isTerminated) return;
            const silentMs = lastActivityAt > 0 ? Date.now() - lastActivityAt : timeoutMs;
            logger.debug(`SSE inactivity watchdog fired after ${silentMs}ms without traffic.`);
            isConnected = false;
            stopTicker();
            stopHeartbeatPost();
            scheduleReconnect('SSE heartbeat watchdog timeout');
        }, timeoutMs);
    }

    function recordStreamActivity(): void {
        lastActivityAt = Date.now();
        secondsUntilNextPing = EXPECTED_PING_INTERVAL_SEC;
        resetWatchdog();
    }

    // Observes raw incoming bytes on the established SSE socket/response so SSE comment lines (`: ping`)
    // also reset `lastActivityAt` and the inactivity watchdog (B01).
    const onSocketData = (chunk: Buffer): void => {
        if (isConnected && chunk && chunk.length > 0) {
            recordStreamActivity();
        }
    };

    const onResponseData = (chunk: Buffer): void => {
        if (isConnected && chunk && chunk.length > 0) {
            recordStreamActivity();
        }
    };

    function cleanupSocketObserver(): void {
        if (activeSocket) {
            activeSocket.off('data', onSocketData);
            activeSocket = null;
        }
        if (activeResponse) {
            activeResponse.off('data', onResponseData);
            activeResponse = null;
        }
        if (activeAgent) {
            activeAgent.destroy();
            activeAgent = null;
        }
    }

    // Observe the underlying Node IncomingMessage for this station's SSE request so raw `: ping`
    // SSE comment lines reset the inactivity watchdog even when eventsource@2.0.2 discards comments
    // and bypasses custom Agent options.
    const onClientRequestCreated = (message: unknown): void => {
        if (isTerminated || !message || typeof message !== 'object') return;
        const req = (message as { request?: http.ClientRequest }).request;
        if (!req) return;
        const reqKey = req.getHeader('x-station-key');
        const reqAccept = req.getHeader('accept');
        if (
            req.path === expectedStreamPath &&
            reqKey === config.stationKey &&
            typeof reqAccept === 'string' &&
            reqAccept.includes('text/event-stream')
        ) {
            req.once('response', (res: http.IncomingMessage) => {
                if (isTerminated || res.statusCode !== 200) return;
                // Attach on nextTick so eventsource's synchronous response handler attaches first
                process.nextTick(() => {
                    if (isTerminated || res.destroyed) return;
                    if (activeResponse && activeResponse !== res) {
                        activeResponse.off('data', onResponseData);
                    }
                    activeResponse = res;
                    res.off('data', onResponseData);
                    res.on('data', onResponseData);
                });
            });
        }
    };

    diagnosticsChannel.subscribe('http.client.request.created', onClientRequestCreated);

    function stopHeartbeatPost(): void {
        if (heartbeatPostTimer) {
            clearInterval(heartbeatPostTimer);
            heartbeatPostTimer = null;
        }
    }

    async function sendClientHeartbeat(): Promise<void> {
        if (!activeHeartbeatUrl || isTerminated || !isConnected) return;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const res = await fetch(activeHeartbeatUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...buildRelayHeaders(config),
                },
                body: JSON.stringify({
                    stationId: config.stationId,
                    version: config.version,
                    capabilities: config.capabilities,
                    hasFfmpeg: config.hasFfmpeg,
                    platform: config.platform,
                    arch: config.arch,
                }),
                signal: controller.signal,
            });
            clearTimeout(timer);
            if (!res.ok) {
                logger.warn(`Client heartbeat POST ${activeHeartbeatUrl} returned HTTP ${res.status}.`);
            } else {
                logger.debug(`Client heartbeat delivered to ${activeHeartbeatUrl}.`);
            }
        } catch (err: unknown) {
            clearTimeout(timer);
            logger.warn(`Client heartbeat POST failed: ${String(err)}`);
        }
    }

    function startHeartbeatPost(): void {
        stopHeartbeatPost();
        if (!activeHeartbeatUrl || isTerminated || !isConnected) return;
        heartbeatPostTimer = setInterval(() => {
            void sendClientHeartbeat();
        }, activeHeartbeatIntervalMs);
    }

    function applyStationConfig(eventName: string, rawPayload: unknown): void {
        if (!rawPayload || typeof rawPayload !== 'object') return;
        const obj = rawPayload as Record<string, unknown>;
        const candidate = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as StationConfigPayload;

        // Pick up optional dynamic heartbeatUrl from STATION_CONFIG / CONFIG_UPDATE
        if (typeof candidate.heartbeatUrl === 'string' && candidate.heartbeatUrl.trim().length > 0) {
            const resolved = resolveSameOriginUrl(candidate.heartbeatUrl.trim(), config.serverUrl);
            if (resolved) {
                const urlChanged = resolved !== activeHeartbeatUrl;
                let intervalChanged = false;
                activeHeartbeatUrl = resolved;
                if (
                    typeof candidate.heartbeatIntervalMs === 'number' &&
                    Number.isFinite(candidate.heartbeatIntervalMs) &&
                    candidate.heartbeatIntervalMs >= 5000 &&
                    candidate.heartbeatIntervalMs <= 85000
                ) {
                    const nextInterval = Math.round(candidate.heartbeatIntervalMs);
                    intervalChanged = nextInterval !== activeHeartbeatIntervalMs;
                    activeHeartbeatIntervalMs = nextInterval;
                }
                if ((urlChanged || intervalChanged) && isConnected) {
                    logger.info(
                        `Enabled periodic client heartbeat (${activeHeartbeatIntervalMs}ms) -> ${activeHeartbeatUrl}`,
                    );
                    startHeartbeatPost();
                }
            }
        }

        const active = registry.applyConfigUpdate(candidate);

        if (active.length > 0) {
            const summary = active
                .map((p) => {
                    const tag = p.lane || p.name || p.printerId || 'default';
                    return `${tag} -> ${p.host}:${p.port} [${p.protocol}]`;
                })
                .join(', ');
            logger.info(`Live station printer config synced via ${eventName} (${active.length}): ${summary}`);
        } else if (Array.isArray(candidate.printers) && candidate.printers.length === 0) {
            logger.info(`Live station printer config cleared via ${eventName} (0 printers registered).`);
        } else {
            logger.debug(`Received ${eventName} event without printer entries.`);
        }
    }

    function dispatchJob(eventType: JobEventType, rawPayload: unknown): void {
        if (!rawPayload || typeof rawPayload !== 'object') {
            logger.warn(`Ignoring ${eventType} with non-object payload.`);
            return;
        }

        const data = rawPayload as Record<string, unknown>;
        const jobId = typeof data.jobId === 'string' && data.jobId.trim() ? data.jobId.trim() : undefined;
        const rawAttemptKey = data.attemptKey ?? data.attempt_key;
        const attemptKey =
            typeof rawAttemptKey === 'string' && rawAttemptKey.trim().length > 0
                ? rawAttemptKey.trim()
                : typeof rawAttemptKey === 'number' && Number.isFinite(rawAttemptKey)
                  ? String(rawAttemptKey)
                  : undefined;
        const dedupeKey = buildAttemptDedupeKey(data);

        if (dedupeKey) {
            const existing = deduplicator.check(dedupeKey);
            if (existing.status === 'in_flight') {
                logger.info(`Skipping duplicate in-flight ${eventType} [${dedupeKey}].`);
                return;
            }
            if (existing.status === 'completed') {
                if (existing.ack) {
                    logger.info(
                        `Replaying cached terminal ACK for duplicate ${eventType} [${dedupeKey}] without re-executing.`,
                    );
                    void sendAck(config, existing.ack);
                } else {
                    logger.info(`Skipping already-completed ${eventType} [${dedupeKey}].`);
                }
                return;
            }
            deduplicator.markInFlight(dedupeKey);
        }

        const handler = CAPABILITY_HANDLERS[eventType];
        void (async () => {
            let ack: AckPayload;
            try {
                ack = await handler(eventType, data, jobContext);
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                logger.error(`Unhandled error executing ${eventType}: ${message}`);
                const mediaMeta = MEDIA_EVENTS.has(eventType) ? extractMediaMetadata(data) : undefined;
                const pieceId =
                    isTagPrintEvent(eventType, data) && typeof data.pieceId === 'string' && data.pieceId.trim()
                        ? data.pieceId.trim()
                        : undefined;

                ack = {
                    jobId,
                    attemptKey,
                    pieceId,
                    capability: capabilityForEvent(eventType),
                    storageKey: mediaMeta?.storageKey,
                    mediaAssetId: mediaMeta?.mediaAssetId,
                    status: 'FAILED',
                    success: false,
                    errorCode: 'HANDLER_EXCEPTION',
                    error: message,
                };
            }

            if (attemptKey && ack.attemptKey === undefined) {
                ack = { ...ack, attemptKey };
            }

            const delivered = await sendAck(config, ack);
            if (dedupeKey) {
                // Cache terminal ACK per `${jobId}:${attemptKey}` so lost-ACK redelivery replays the
                // cached ACK without repeating physical print/capture, while a new attemptKey executes normally.
                deduplicator.recordCompletedAck(dedupeKey, ack);
                if (!delivered) {
                    logger.debug(`Cached terminal ACK for [${dedupeKey}] for lost-ACK replay recovery.`);
                }
            }
        })();
    }

    function handleParsedEnvelope(parsed: Record<string, unknown>, explicitEvent?: string): void {
        const rawEventName =
            explicitEvent ||
            (typeof parsed.event === 'string' ? parsed.event : undefined) ||
            (typeof parsed.type === 'string' ? parsed.type : undefined);
        const normalizedEvent = rawEventName ? rawEventName.trim().toUpperCase() : undefined;

        if (normalizedEvent && KEEPALIVE_EVENTS.has(normalizedEvent)) {
            recordStreamActivity();
            return;
        }

        if (normalizedEvent && CONFIG_EVENT_SET.has(normalizedEvent)) {
            applyStationConfig(normalizedEvent, parsed);
            return;
        }

        const innerData =
            parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : parsed;

        if (normalizedEvent && isJobEventType(normalizedEvent)) {
            dispatchJob(normalizedEvent, innerData);
            return;
        }

        // Backwards-compatible fallback: direct unnamed PrintJobData payload
        if (
            parsed.pieceId !== undefined ||
            parsed.zplCommand !== undefined ||
            parsed.rawCommand !== undefined ||
            parsed.rawBase64 !== undefined ||
            parsed.payloadBase64 !== undefined
        ) {
            dispatchJob('PRINT_JOB', parsed);
            return;
        }

        // Fallback: unnamed config snapshot containing a printers array/map
        if (parsed.printers !== undefined) {
            applyStationConfig('STATION_CONFIG', parsed);
            return;
        }

        logger.debug(`Ignoring unrecognized SSE message (event=${rawEventName || 'message'}).`);
    }

    function scheduleReconnect(statusReason: string): void {
        if (isTerminated) return;
        if (reconnectTimer) return;

        clearWatchdog();
        stopHeartbeatPost();
        cleanupSocketObserver();

        if (es) {
            es.close();
            es = null;
        }

        const expDelay = Math.min(
            config.reconnectIntervalMs * Math.pow(2, Math.min(reconnectAttempt, 6)),
            config.maxReconnectIntervalMs,
        );
        // Add +/- 15% jitter to prevent thundering herd reconnects
        const jitter = Math.round(expDelay * (0.85 + Math.random() * 0.3));
        reconnectAttempt++;

        logger.warn(
            `Connection interrupted (${statusReason}). Reconnecting in ${(jitter / 1000).toFixed(1)}s (attempt #${reconnectAttempt})...`,
        );

        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            initEventSource();
        }, jitter);
    }

    function initEventSource(): void {
        if (isTerminated) return;

        cleanupSocketObserver();

        const { initDict, agent } = buildEventSourceInit(streamUrl, config, (socket) => {
            if (activeSocket && activeSocket !== socket) {
                activeSocket.off('data', onSocketData);
            }
            activeSocket = socket;
            if (isConnected) {
                activeSocket.off('data', onSocketData);
                activeSocket.on('data', onSocketData);
            }
        });
        activeAgent = agent;

        es = new EventSourceImpl(streamUrl, initDict);
        resetWatchdog();

        es.onopen = () => {
            isConnected = true;
            reconnectAttempt = 0;
            connectionUptimeSec = 0;
            // Attach raw stream data observer after HTTP 200 opens so `: ping` comments reset lastActivityAt
            if (activeSocket) {
                activeSocket.off('data', onSocketData);
                activeSocket.on('data', onSocketData);
            }
            recordStreamActivity();
            logger.info('Connected to station stream. Ready for print, camera, and LAN jobs.');
            startTicker();
            startHeartbeatPost();
        };

        es.onerror = (err: unknown) => {
            isConnected = false;
            stopTicker();
            clearWatchdog();
            stopHeartbeatPost();
            cleanupSocketObserver();
            const errObj = err as { status?: number; message?: string } | undefined;
            const status = errObj?.status
                ? `HTTP ${errObj.status}`
                : errObj?.message || 'Socket closed';
            scheduleReconnect(status);
        };

        // 1. Unnamed standard messages
        es.onmessage = (event) => {
            recordStreamActivity();
            if (!event.data || event.data === ': ping' || event.data === ': keep-alive') {
                return;
            }

            try {
                const parsed = JSON.parse(event.data) as Record<string, unknown>;
                handleParsedEnvelope(parsed);
            } catch (err: unknown) {
                logger.error(`Error parsing incoming SSE message: ${String(err)}`);
            }
        };

        // 2. Named capability job events
        for (const eventName of JOB_EVENT_NAMES) {
            es.addEventListener(eventName, (event: Event & { data?: string }) => {
                recordStreamActivity();
                if (!event.data) return;
                try {
                    const parsed = JSON.parse(event.data) as Record<string, unknown>;
                    handleParsedEnvelope(parsed, eventName);
                } catch (err: unknown) {
                    logger.error(`Error parsing named ${eventName} event: ${String(err)}`);
                }
            });
        }

        // 3. Named station config / handshake events
        for (const configEvent of CONFIG_EVENT_NAMES) {
            es.addEventListener(configEvent, (event: Event & { data?: string }) => {
                recordStreamActivity();
                if (!event.data) return;
                try {
                    const parsed = JSON.parse(event.data) as Record<string, unknown>;
                    applyStationConfig(configEvent, parsed);
                } catch (err: unknown) {
                    logger.error(`Error parsing named ${configEvent} event: ${String(err)}`);
                }
            });
        }

        // 4. Keepalive event listeners
        es.addEventListener('ping', recordStreamActivity);
        es.addEventListener('PING', recordStreamActivity);
        es.addEventListener('heartbeat', recordStreamActivity);
        es.addEventListener('HEARTBEAT', recordStreamActivity);
        es.addEventListener('keepalive', recordStreamActivity);
        es.addEventListener('keep-alive', recordStreamActivity);
    }

    initEventSource();

    return () => {
        isTerminated = true;
        isConnected = false;
        diagnosticsChannel.unsubscribe('http.client.request.created', onClientRequestCreated);
        stopTicker();
        clearWatchdog();
        stopHeartbeatPost();
        cleanupSocketObserver();
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (es) {
            es.close();
            es = null;
        }
    };
}
