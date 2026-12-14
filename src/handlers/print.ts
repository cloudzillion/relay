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

    // Additive optional routing, protocol, and binary encoding fields
    jobId?: string;
    printerId?: string;
    lane?: string;
    role?: string;
    printerIp?: string;
    host?: string;
    ip?: string;
    printerPort?: number | string;
    port?: number | string;
    protocol?: string;
    driver?: string;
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
    if (eventType === 'TAG_JOB') return 'tag';
    return undefined;
}

export async function handlePrintJob(
    eventType: JobEventType,
    raw: Record<string, unknown>,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    const data = raw as PrintJobData;
    const jobId = typeof data.jobId === 'string' && data.jobId.trim() ? data.jobId.trim() : undefined;
    const pieceId = typeof data.pieceId === 'string' && data.pieceId.trim() ? data.pieceId.trim() : undefined;
    const label = data.tagBarcode || data.orderNumber || jobId || pieceId || eventType;
    const garmentInfo = data.garmentLabel || data.garmentType ? ` (${data.garmentLabel || data.garmentType})` : '';

    // 1. Resolve target printer dynamically (job payload -> live station registry -> optional env fallback)
    const defaultLane = inferDefaultLane(eventType);
    const target = ctx.registry.resolveTarget(
        {
            printerId: data.printerId,
            lane: data.lane,
            role: data.role,
            printerIp: data.printerIp,
            host: data.host,
            ip: data.ip,
            printerPort: data.printerPort,
            port: data.port,
            protocol: data.protocol,
            driver: data.driver,
            printer: data.printer,
        },
        defaultLane,
    );

    if (!target) {
        const error =
            'No target printer IP could be resolved from job payload, live station config, or PRINTER_IP fallback.';
        logger.error(`✗ ${eventType} [${label}] failed: ${error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            status: 'FAILED',
            success: false,
            errorCode: 'NO_PRINTER_TARGET',
            error,
        };
    }

    // 2. Enforce LAN SSRF guardrails and port bounds
    const hostCheck = validateLanHost(target.host, ctx.config.networkPolicy);
    if (!hostCheck.valid) {
        logger.warn(`✗ ${eventType} [${label}] blocked by LAN policy (${target.host}:${target.port}): ${hostCheck.error}`);
        return {
            pieceId,
            jobId,
            capability: 'print.raw',
            printerId: target.printerId,
            lane: target.lane,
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
            printerId: target.printerId,
            lane: target.lane,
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
                printerId: target.printerId,
                lane: target.lane,
                printerName: target.printerName,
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
            printerId: target.printerId,
            lane: target.lane,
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
        target.printerId ? `printerId=${target.printerId}` : '',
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
            printerId: target.printerId,
            lane: target.lane,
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
        printerId: target.printerId,
        lane: target.lane,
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
