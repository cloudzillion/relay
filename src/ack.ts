// src/ack.ts
import type { RelayConfig } from './config.js';
import { logger } from './logger.js';
import { redactTextCredentials } from './network.js';

export const MAX_ACK_RESPONSE_BODY_CHARS = 32_768;
export const MAX_ACK_ERROR_CHARS = 500;

export type ProbeTargetResult = {
    target: string;
    host: string;
    port?: number;
    protocol: 'tcp' | 'http' | 'https';
    reachable: boolean;
    statusCode?: number;
    latencyMs: number;
    errorCode?: string;
    error?: string;
};

export type AckPayload = {
    // Existing garment/print ACK fields (preserved for backwards compatibility)
    pieceId?: string;
    pieceIds?: string[];
    status: 'PRINTED' | 'COMPLETED' | 'FAILED';
    success: boolean;
    error?: string;
    errorMessage?: string;
    printedBy?: string;

    // Additive optional telemetry & capability fields
    jobId?: string;
    attemptKey?: string;
    capability?: string;
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    lane?: string;
    targetHost?: string;
    targetPort?: number;
    protocol?: string;
    bytesSent?: number;
    latencyMs?: number;
    errorCode?: string;

    // Optional media / object storage upload metadata
    storageKey?: string;
    mediaAssetId?: string;
    contentType?: string;
    bytesUploaded?: number;
    durationMs?: number;

    // Optional LAN_PROBE results
    probeResults?: ProbeTargetResult[];

    // Optional LOCAL_FETCH lightweight response payload (when no uploadUrl is used)
    httpStatus?: number;
    responseBody?: string;
};

const ACK_TIMEOUT_MS = 10000;

function clampString(value: string, maxChars: number): string {
    if (value.length <= maxChars) return value;
    return value.slice(0, maxChars);
}

export function buildAckBody(config: Pick<RelayConfig, 'version'>, payload: AckPayload): Record<string, unknown> {
    const body: Record<string, unknown> = {
        status: payload.status,
        success: payload.success,
        printedBy: payload.printedBy || `CLOUDZILLION_RELAY_V${config.version}`,
    };

    // Emit ONLY singular pieceId when present (never co-send pieceId + pieceIds to avoid CONFLICTING_ACK_IDENTIFIERS)
    if (payload.pieceId) {
        body.pieceId = payload.pieceId;
    } else if (payload.pieceIds && payload.pieceIds.length > 0) {
        body.pieceIds = payload.pieceIds;
    }

    if (payload.error || payload.errorMessage) {
        const rawError = payload.error || payload.errorMessage || '';
        const safeError = clampString(redactTextCredentials(rawError), MAX_ACK_ERROR_CHARS);
        const safeErrorMessage = payload.errorMessage
            ? clampString(redactTextCredentials(payload.errorMessage), MAX_ACK_ERROR_CHARS)
            : safeError;
        body.error = safeError;
        body.errorMessage = safeErrorMessage;
    }

    // Additive optional fields (only included when defined)
    const optionalFields: Array<keyof AckPayload> = [
        'jobId',
        'attemptKey',
        'capability',
        'printerId',
        'hardwareDeviceId',
        'targetDeviceId',
        'lane',
        'targetHost',
        'targetPort',
        'protocol',
        'bytesSent',
        'latencyMs',
        'errorCode',
        'storageKey',
        'mediaAssetId',
        'contentType',
        'bytesUploaded',
        'durationMs',
        'httpStatus',
    ];

    for (const key of optionalFields) {
        if (payload[key] !== undefined) {
            body[key] = payload[key];
        }
    }

    if (payload.probeResults !== undefined) {
        body.probeResults = payload.probeResults.map((entry) =>
            entry.error
                ? {
                      ...entry,
                      error: clampString(redactTextCredentials(entry.error), MAX_ACK_ERROR_CHARS),
                  }
                : entry,
        );
    }

    if (payload.responseBody !== undefined) {
        body.responseBody = clampString(payload.responseBody, MAX_ACK_RESPONSE_BODY_CHARS);
    }

    return body;
}

export async function sendAck(config: RelayConfig, payload: AckPayload): Promise<boolean> {
    const body = buildAckBody(config, payload);
    const ackUrl = `${config.serverUrl}/api/stations/${config.stationId}/ack`;
    const serialized = JSON.stringify(body);

    for (let attempt = 1; attempt <= 2; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ACK_TIMEOUT_MS);
        try {
            const response = await fetch(ackUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-station-key': config.stationKey,
                    'x-relay-version': config.version,
                },
                body: serialized,
                signal: controller.signal,
            });

            clearTimeout(timer);

            if (response.ok) {
                logger.debug(
                    `ACK delivered (${payload.status}) for ${payload.jobId || payload.pieceId || payload.capability || 'job'}.`,
                );
                return true;
            }

            const errText = await response.text().catch(() => '');
            logger.warn(
                `ACK endpoint returned HTTP ${response.status} (attempt ${attempt}/2): ${errText.slice(0, 300)}`,
            );
            // Do not retry 4xx client errors
            if (response.status >= 400 && response.status < 500) {
                return false;
            }
        } catch (err: unknown) {
            clearTimeout(timer);
            logger.warn(
                `Network error delivering ACK to backend API (attempt ${attempt}/2): ${String(err)}`,
            );
        }

        if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 750));
        }
    }

    return false;
}
