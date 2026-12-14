// src/sse.ts
import EventSource from 'eventsource';
import { sendAck } from './ack.js';
import type { RelayConfig } from './config.js';
import { JobDeduplicator } from './dedupe.js';
import { CAPABILITY_HANDLERS, JOB_EVENT_NAMES, isJobEventType } from './handlers/index.js';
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

export function startRelayStream(config: RelayConfig): () => void {
    const streamUrl = `${config.serverUrl}/api/stations/${config.stationId}/stream`;
    logger.info(`v${config.version} connecting to ${streamUrl}...`);

    const registry = new PrinterRegistry(config.fallbackPrinterIp, config.fallbackPrinterPort);
    const printerQueue = new PrinterQueueManager();
    const mediaQueue = new BoundedAsyncQueue(config.maxConcurrentMediaJobs);
    const deduplicator = new JobDeduplicator(500);

    const jobContext: RelayJobContext = {
        config,
        registry,
        printerQueue,
        mediaQueue,
    };

    let es: EventSource | null = null;
    let isTerminated = false;
    let tickerTimer: NodeJS.Timeout | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let reconnectAttempt = 0;

    // Heartbeat & status tracking
    const EXPECTED_PING_INTERVAL_SEC = 45;
    let secondsUntilNextPing = EXPECTED_PING_INTERVAL_SEC;
    let connectionUptimeSec = 0;
    let isConnected = false;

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

    function resetPingCountdown(): void {
        secondsUntilNextPing = EXPECTED_PING_INTERVAL_SEC;
    }

    function applyStationConfig(eventName: string, rawPayload: unknown): void {
        if (!rawPayload || typeof rawPayload !== 'object') return;
        const obj = rawPayload as Record<string, unknown>;
        const candidate = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as StationConfigPayload;
        const active = registry.applyConfigUpdate(candidate);

        if (active.length > 0) {
            const summary = active
                .map((p) => {
                    const tag = p.lane || p.name || p.printerId || 'default';
                    return `${tag} -> ${p.host}:${p.port} [${p.protocol}]`;
                })
                .join(', ');
            logger.info(`Live station printer config synced via ${eventName} (${active.length}): ${summary}`);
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

        if (jobId && deduplicator.isDuplicateAndRecord(jobId)) {
            logger.info(`Skipping duplicate ${eventType} [jobId=${jobId}] (already processed).`);
            return;
        }

        const handler = CAPABILITY_HANDLERS[eventType];
        void (async () => {
            try {
                const ack = await handler(eventType, data, jobContext);
                await sendAck(config, ack);
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                logger.error(`Unhandled error executing ${eventType}: ${message}`);
                await sendAck(config, {
                    jobId,
                    pieceId: typeof data.pieceId === 'string' ? data.pieceId : undefined,
                    status: 'FAILED',
                    success: false,
                    errorCode: 'HANDLER_EXCEPTION',
                    error: message,
                });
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
            resetPingCountdown();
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

        es = new EventSource(streamUrl, {
            headers: {
                'x-station-key': config.stationKey,
                'x-relay-version': config.version,
                'x-relay-capabilities': config.capabilities.join(','),
                'x-relay-platform': config.platform,
                'x-relay-arch': config.arch,
                'x-relay-ffmpeg': String(config.hasFfmpeg),
            },
        });

        es.onopen = () => {
            isConnected = true;
            reconnectAttempt = 0;
            connectionUptimeSec = 0;
            resetPingCountdown();
            logger.info('Connected to station stream. Ready for print, camera, and LAN jobs.');
            startTicker();
        };

        es.onerror = (err: unknown) => {
            isConnected = false;
            stopTicker();
            const errObj = err as { status?: number; message?: string } | undefined;
            const status = errObj?.status
                ? `HTTP ${errObj.status}`
                : errObj?.message || 'Socket closed';
            scheduleReconnect(status);
        };

        // 1. Unnamed standard messages
        es.onmessage = (event) => {
            if (!event.data || event.data === ': ping' || event.data === ': keep-alive') {
                resetPingCountdown();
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
        es.addEventListener('ping', resetPingCountdown);
        es.addEventListener('PING', resetPingCountdown);
        es.addEventListener('heartbeat', resetPingCountdown);
        es.addEventListener('HEARTBEAT', resetPingCountdown);
        es.addEventListener('keepalive', resetPingCountdown);
        es.addEventListener('keep-alive', resetPingCountdown);
    }

    initEventSource();

    return () => {
        isTerminated = true;
        isConnected = false;
        stopTicker();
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
