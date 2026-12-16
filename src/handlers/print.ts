// src/handlers/print.ts
import type { AckPayload } from '../ack.js';
import { logger } from '../logger.js';
import { validateLanHost, validatePort } from '../network.js';
import { spoolRawBytes } from '../printer.js';
import { buildTestPrintBuffer, decodePrintPayload } from '../protocols.js';
import type { RawPrinterInput } from '../registry.js';
import type { JobEventType, RelayJobContext } from './types.js';

export type PrintJobData = {
    // Existing backwards-compatible fields
    pieceId?: string;
    orderNumber?: string;
    tagBarcode?: string;
    pieceNumber?: number;
    totalPieces?: number;
    garmentLabel?: string;
    garmentType?: string;
    customerName?: string;
    dueDateIso?: string;
    zplCommand?: string;
    rawCommand?: string;

    // Additive optional routing, standalone device, protocol, and binary encoding fields
    jobId?: string;
    jobType?: string;
    isTagJob?: boolean;
    isStandalone?: boolean;
    stationId?: string | null;
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    deviceId?: string;
    lane?: string;
    role?: string;
    printerIp?: string;
    host?: string;
    ip?: string;
    printerPort?: number | string;
    port?: number | string;
    protocol?: string;
    driver?: string;
    impactMode?: boolean;
    columns?: number | string;
    printer?: RawPrinterInput;
    rawBase64?: string;
    payloadBase64?: string;
    dataBase64?: string;
    command?: string;
    payload?: string;
    encoding?: string;
    timeoutMs?: number;
};

function inferDefaultLane(eventType: JobEventType): string | undefined {
    if (eventType === 'RECEIPT_JOB') return 'receipt';
    if (eventType === 'TAG_JOB' || eventType === 'TAG_ZPL') return 'tag';
    return undefined;
}

/**
 * Determines whether a job event is a garment tag job allowed to echo `pieceId` in `/ack`.
 * Always returns false for RECEIPT_JOB, TEST_PRINT, LAN_PROBE, LOCAL_FETCH, and CAMERA_* events
 * so the server never rejects non-tag ACKs with `400 NOT_TAG_JOB`.
 */
export function isTagPrintEvent(eventType: JobEventType, raw: Record<string, unknown>): boolean {
    if (eventType === 'TAG_JOB' || eventType === 'TAG_ZPL') {
        return true;
    }
    if (eventType !== 'PRINT_JOB') {
        return false;
    }

    const data = raw as PrintJobData;
    const lane = (data.lane || data.role || data.printer?.lane || data.printer?.role || '').trim().toLowerCase();
    const jobType = (data.jobType || '').trim().toUpperCase();

    if (lane === 'receipt' || jobType === 'RECEIPT' || jobType === 'RECEIPT_JOB' || jobType === 'TEST_PRINT') {
        return false;
    }
    if (data.isTagJob === true) {
        return true;
    }
    if (lane === 'tag' || jobType === 'TAG_ZPL' || jobType === 'TAG_JOB' || jobType === 'GARMENT_TAG') {
        return true;
    }
    // Backwards-compatible legacy garment PRINT_JOB payloads include pieceId alongside tag fields
    return Boolean(
        data.pieceId &&
            (data.tagBarcode || data.zplCommand || data.garmentLabel || data.garmentType || data.pieceNumber !== undefined),
    );
}

function cleanStr(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export async function handlePrintJob(
    eventType: JobEventType,
    raw: Record<string, unknown>,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    const data = raw as PrintJobData;
    const jobId = cleanStr(data.jobId);
    const pieceId = isTagPrintEvent(eventType, raw) ? cleanStr(data.pieceId) : undefined;
    const requestedPrinterId = cleanStr(data.printerId || data.printer?.printerId || data.printer?.id);
    const requestedHardwareDeviceId = cleanStr(
        data.hardwareDeviceId || data.deviceId || data.printer?.hardwareDeviceId || data.printer?.deviceId,
    );
    const requestedTargetDeviceId = cleanStr(data.targetDeviceId || data.printer?.targetDeviceId);
    const requestedDeviceId = cleanStr(data.deviceId || data.printer?.deviceId);
    const label = data.tagBarcode || data.orderNumber || jobId || pieceId || eventType;
    const garmentInfo = data.garmentLabel || data.garmentType ? ` (${data.garmentLabel || data.garmentType})` : '';

    // 1. Resolve target printer dynamically (strict authoritative registry enforcement unless isStandalone: true)
    const defaultLane = inferDefaultLane(eventType);
    const explicitLane = (data.lane || data.role || data.printer?.lane || data.printer?.role || defaultLane || '')
        .trim()
        .toLowerCase();
    const requestedSelector =
        requestedPrinterId ||
        requestedTargetDeviceId ||
        requestedHardwareDeviceId ||
        requestedDeviceId ||
        explicitLane ||
        undefined;

    const target = ctx.registry.resolveTarget(
        {
            printerId: data.printerId,
            hardwareDeviceId: data.hardwareDeviceId,
            targetDeviceId: data.targetDeviceId,
            deviceId: data.deviceId,
            lane: data.lane,
            role: data.role,
            printerIp: data.printerIp,
            host: data.host,
            ip: data.ip,
            printerPort: data.printerPort,
            port: data.port,
            protocol: data.protocol,
            driver: data.driver,
            impactMode: data.impactMode,
            columns: data.columns,
            isStandalone: data.isStandalone,
            stationId: data.stationId,
            printer: data.printer,
        },
        defaultLane,
    );

    if (!target) {
        const errorCode = requestedSelector ? 'PRINTER_NOT_FOUND' : 'NO_PRINTER_TARGET';
        const error = requestedSelector
            ? `Target printer "${requestedSelector}" is not present in the active station registry.`
            : 'No target printer IP could be resolved from job payload, live station config, or CZ_PRINTER_IP fallback.';
        logger.error(`✗ ${eventType} [${label}] failed (${errorCode}): ${error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            printerId: requestedPrinterId,
            hardwareDeviceId: requestedHardwareDeviceId,
            targetDeviceId: requestedTargetDeviceId,
            lane: explicitLane || undefined,
            status: 'FAILED',
            success: false,
            errorCode,
            error,
        };
    }

    const ackDeviceFields = {
        printerId: target.printerId ?? requestedPrinterId,
        hardwareDeviceId: target.hardwareDeviceId ?? requestedHardwareDeviceId,
        targetDeviceId: target.targetDeviceId ?? requestedTargetDeviceId,
        lane: target.lane,
    };

    // 2. Enforce LAN SSRF guardrails and port bounds
    const hostCheck = validateLanHost(target.host, ctx.config.networkPolicy);
    if (!hostCheck.valid) {
        logger.warn(`✗ ${eventType} [${label}] blocked by LAN policy (${target.host}:${target.port}): ${hostCheck.error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            ...ackDeviceFields,
            targetHost: target.host,
            targetPort: target.port,
            protocol: target.protocol,
            status: 'FAILED',
            success: false,
            errorCode: hostCheck.errorCode,
            error: hostCheck.error,
        };
    }

    const portCheck = validatePort(target.port);
    if (!portCheck.valid) {
        logger.warn(`✗ ${eventType} [${label}] invalid port: ${portCheck.error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            ...ackDeviceFields,
            targetHost: hostCheck.normalizedHost,
            protocol: target.protocol,
            status: 'FAILED',
            success: false,
            errorCode: 'INVALID_PORT',
            error: portCheck.error,
        };
    }

    // 3. Decode raw binary bytes or synthesize protocol-specific TEST_PRINT slip
    let decoded = decodePrintPayload(data);
    if (!decoded && eventType === 'TEST_PRINT') {
        decoded = {
            buffer: buildTestPrintBuffer({
                stationId: ctx.config.stationId,
                host: hostCheck.normalizedHost,
                port: portCheck.port,
                protocol: target.protocol,
                printerId: ackDeviceFields.printerId,
                lane: target.lane,
                printerName: target.printerName,
                impactMode: target.impactMode,
                columns: target.columns,
                relayVersion: ctx.config.version,
            }),
            source: 'testSlip',
        };
    }

    if (!decoded || decoded.buffer.length === 0) {
        const error = `Received ${eventType} without print payload (rawBase64, rawCommand, or zplCommand).`;
        logger.error(`✗ ${eventType} [${label}] failed: ${error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            ...ackDeviceFields,
            targetHost: hostCheck.normalizedHost,
            targetPort: portCheck.port,
            protocol: target.protocol,
            status: 'FAILED',
            success: false,
            errorCode: 'EMPTY_PAYLOAD',
            error,
        };
    }

    const targetKey = `${hostCheck.normalizedHost}:${portCheck.port}`;
    const routeTag = [
        target.lane ? `lane=${target.lane}` : '',
        ackDeviceFields.printerId ? `printerId=${ackDeviceFields.printerId}` : '',
        ackDeviceFields.hardwareDeviceId ? `hardwareDeviceId=${ackDeviceFields.hardwareDeviceId}` : '',
        `src=${target.source}`,
    ]
        .filter(Boolean)
        .join(' ');

    logger.info(
        `→ ${eventType} [${label}]${garmentInfo} -> ${targetKey} (protocol=${target.protocol}, bytes=${decoded.buffer.length}, ${routeTag})`,
    );

    const timeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 500 && data.timeoutMs <= 120000
            ? data.timeoutMs
            : ctx.config.printerTimeoutMs;

    // 4. Dispatch via per-target FIFO queue (serializes same host:port; parallelizes across different printers)
    const result = await ctx.printerQueue.enqueue(targetKey, () =>
        spoolRawBytes(hostCheck.normalizedHost, portCheck.port, decoded.buffer, timeoutMs),
    );

    if (result.success) {
        logger.info(
            `✓ Printed ${eventType} [${label}] -> ${targetKey} (${result.bytesSent} bytes in ${result.latencyMs}ms, protocol=${target.protocol})`,
        );
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            ...ackDeviceFields,
            targetHost: result.host,
            targetPort: result.port,
            protocol: target.protocol,
            bytesSent: result.bytesSent,
            latencyMs: result.latencyMs,
            status: 'PRINTED',
            success: true,
        };
    }

    logger.error(
        `✗ Print Failed ${eventType} [${label}] -> ${targetKey} (${result.errorCode || 'SOCKET_ERROR'}, ${result.latencyMs}ms): ${result.error}`,
    );

    return {
        pieceId,
        jobId,
        capability: 'print.raw',
        ...ackDeviceFields,
        targetHost: result.host,
        targetPort: result.port,
        protocol: target.protocol,
        bytesSent: result.bytesSent,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode,
        error: result.error,
        status: 'FAILED',
        success: false,
    };
}
