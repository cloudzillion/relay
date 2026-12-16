// src/handlers/media.ts
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MAX_ACK_RESPONSE_BODY_CHARS, type AckPayload } from '../ack.js';
import { logger } from '../logger.js';
import {
    extractErrorCode,
    redactTextCredentials,
    redactUrlCredentials,
    validateLanUrl,
    validateUploadUrl,
} from '../network.js';
import type { JobEventType, RelayJobContext } from './types.js';

export type MediaContextMetadata = {
    storageKey?: string;
    storage_key?: string;
    mediaAssetId?: string;
    media_asset_id?: string;
    expectedMimeType?: string;
    expected_mime_type?: string;
    maxSizeBytes?: number | string;
    max_size_bytes?: number | string;
    expires_at?: string | number;
    expiresAt?: string | number;
};

export type MediaJobData = {
    jobId?: string;
    url?: string;
    cameraUrl?: string;
    snapshotUrl?: string;
    rtspUrl?: string;
    playbackUrl?: string;
    targetUrl?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    username?: string;
    password?: string;

    // Presigned object storage upload fields
    uploadUrl?: string;
    uploadHeaders?: Record<string, string>;
    storageKey?: string;
    storage_key?: string;
    mediaAssetId?: string;
    media_asset_id?: string;
    expectedMimeType?: string;
    expected_mime_type?: string;
    maxSizeBytes?: number | string;
    max_size_bytes?: number | string;
    contentType?: string;

    // Live-only expiry deadline (ISO string or epoch timestamp)
    expires_at?: string | number;
    expiresAt?: string | number;

    // Optional server context envelope
    context_metadata?: MediaContextMetadata;
    contextMetadata?: MediaContextMetadata;

    // Video clip options
    durationSec?: number;
    startTime?: string | number;
    endTime?: string | number;
    transcodeH264?: boolean;
    timeoutMs?: number;
};

export type ExtractedMediaMetadata = {
    storageKey?: string;
    mediaAssetId?: string;
    expectedMimeType?: string;
    maxSizeBytes?: number;
    expiresAtMs?: number;
};

const MAX_INLINE_RESPONSE_BYTES = MAX_ACK_RESPONSE_BODY_CHARS; // 32 KiB cap matching SaaS StationAckPayloadSchema
const DEFAULT_CLIP_DURATION_SEC = 15;
export const MAX_CLIP_CAPTURE_SEC = 120; // Per SaaS relay-camera.ts clip capture duration ceiling (1..120s)
export const MAX_CLIP_LIFECYCLE_SEC = 180; // Total live-only capture + upload deadline ceiling (180s)

class PayloadTooLargeError extends Error {
    readonly code = 'PAYLOAD_TOO_LARGE';
    readonly bytesRead: number;
    readonly maxSizeBytes: number;

    constructor(bytesRead: number, maxSizeBytes: number) {
        super(`Fetched payload (${bytesRead} bytes) exceeds maxSizeBytes (${maxSizeBytes}).`);
        this.name = 'PayloadTooLargeError';
        this.bytesRead = bytesRead;
        this.maxSizeBytes = maxSizeBytes;
    }
}

async function readResponseBufferWithLimit(
    res: Response,
    maxSizeBytes: number | undefined,
    controller: AbortController,
): Promise<Buffer> {
    if (maxSizeBytes !== undefined) {
        const contentLengthHeader = res.headers.get('content-length');
        if (contentLengthHeader !== null) {
            const declaredLength = Number(contentLengthHeader.trim());
            if (Number.isFinite(declaredLength) && declaredLength > maxSizeBytes) {
                await res.body?.cancel().catch(() => undefined);
                controller.abort();
                throw new PayloadTooLargeError(Math.floor(declaredLength), maxSizeBytes);
            }
        }
    }

    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                totalBytes += value.byteLength;
                if (maxSizeBytes !== undefined && totalBytes > maxSizeBytes) {
                    await reader.cancel().catch(() => undefined);
                    controller.abort();
                    throw new PayloadTooLargeError(totalBytes, maxSizeBytes);
                }
                chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            }
        } finally {
            reader.releaseLock();
        }
        return Buffer.concat(chunks, totalBytes);
    }

    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (maxSizeBytes !== undefined && buf.length > maxSizeBytes) {
        throw new PayloadTooLargeError(buf.length, maxSizeBytes);
    }
    return buf;
}

function cleanStr(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value);
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed) && parsed > 0) {
            return Math.floor(parsed);
        }
    }
    return undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        // Accept both Unix seconds (< 1e11) and Unix milliseconds (>= 1e11)
        return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const trimmed = raw.trim();
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const num = Number(trimmed);
            if (Number.isFinite(num) && num > 0) {
                return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
            }
        }
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return undefined;
}

/**
 * Extracts strict media ownership, expected MIME, size limit, and expiry deadline metadata
 * from both top-level job fields and nested `context_metadata` / `contextMetadata`.
 */
export function extractMediaMetadata(raw: Record<string, unknown>): ExtractedMediaMetadata {
    const data = raw as MediaJobData;
    const nested =
        (data.context_metadata && typeof data.context_metadata === 'object' ? data.context_metadata : undefined) ||
        (data.contextMetadata && typeof data.contextMetadata === 'object' ? data.contextMetadata : undefined);

    const storageKey =
        cleanStr(data.storageKey) ||
        cleanStr(data.storage_key) ||
        cleanStr(nested?.storageKey) ||
        cleanStr(nested?.storage_key);

    const mediaAssetId =
        cleanStr(data.mediaAssetId) ||
        cleanStr(data.media_asset_id) ||
        cleanStr(nested?.mediaAssetId) ||
        cleanStr(nested?.media_asset_id);

    const expectedMimeType =
        cleanStr(data.expectedMimeType) ||
        cleanStr(data.expected_mime_type) ||
        cleanStr(nested?.expectedMimeType) ||
        cleanStr(nested?.expected_mime_type);

    const maxSizeBytes =
        parsePositiveInt(data.maxSizeBytes) ??
        parsePositiveInt(data.max_size_bytes) ??
        parsePositiveInt(nested?.maxSizeBytes) ??
        parsePositiveInt(nested?.max_size_bytes);

    const expiresAtMs =
        parseTimestampMs(data.expires_at) ??
        parseTimestampMs(data.expiresAt) ??
        parseTimestampMs(nested?.expires_at) ??
        parseTimestampMs(nested?.expiresAt);

    return {
        storageKey,
        mediaAssetId,
        expectedMimeType,
        maxSizeBytes,
        expiresAtMs,
    };
}

function isNonImageHtmlBody(responseContentType: string | undefined, payloadBuffer: Buffer): boolean {
    const normalizedType = (responseContentType || '').trim().toLowerCase();
    if (
        normalizedType.startsWith('text/html') ||
        normalizedType.startsWith('application/xhtml') ||
        normalizedType.startsWith('text/xml')
    ) {
        return true;
    }

    const head = payloadBuffer
        .subarray(0, 256)
        .toString('utf8')
        .trimStart()
        .toLowerCase();
    return (
        head.startsWith('<!doctype html') ||
        head.startsWith('<html') ||
        head.startsWith('<head') ||
        head.startsWith('<body') ||
        head.startsWith('<title') ||
        head.startsWith('<?xml')
    );
}

/**
 * Validates leading image magic bytes for JPEG (FF D8 FF), PNG (89 50 4E 47),
 * and WEBP (52 49 46 46 ... 57 45 42 50) so non-image responses fail with INVALID_MEDIA_RESPONSE.
 */
export function hasValidImageMagicBytes(payloadBuffer: Buffer, mimeType: string): boolean {
    if (!payloadBuffer || payloadBuffer.length < 3) return false;
    const isJpeg =
        payloadBuffer.length >= 3 &&
        payloadBuffer[0] === 0xff &&
        payloadBuffer[1] === 0xd8 &&
        payloadBuffer[2] === 0xff;
    const isPng =
        payloadBuffer.length >= 4 &&
        payloadBuffer[0] === 0x89 &&
        payloadBuffer[1] === 0x50 &&
        payloadBuffer[2] === 0x4e &&
        payloadBuffer[3] === 0x47;
    const isWebp =
        payloadBuffer.length >= 4 &&
        payloadBuffer[0] === 0x52 &&
        payloadBuffer[1] === 0x49 &&
        payloadBuffer[2] === 0x46 &&
        payloadBuffer[3] === 0x46 &&
        (payloadBuffer.length < 12 ||
            (payloadBuffer[8] === 0x57 &&
                payloadBuffer[9] === 0x45 &&
                payloadBuffer[10] === 0x42 &&
                payloadBuffer[11] === 0x50));

    const normalized = mimeType.trim().toLowerCase();
    if (normalized === 'image/jpeg' || normalized === 'image/jpg') {
        return isJpeg;
    }
    if (normalized === 'image/png') {
        return isPng;
    }
    if (normalized === 'image/webp') {
        return isWebp;
    }
    return isJpeg || isPng || isWebp;
}

export function resolveClipDurationSec(data: MediaJobData): number {
    if (typeof data.durationSec === 'number' && Number.isFinite(data.durationSec) && data.durationSec > 0) {
        return Math.min(Math.max(1, Math.round(data.durationSec)), MAX_CLIP_CAPTURE_SEC);
    }

    if (typeof data.startTime === 'string' && typeof data.endTime === 'string') {
        const startMs = Date.parse(data.startTime);
        const endMs = Date.parse(data.endTime);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
            const diffSec = Math.ceil((endMs - startMs) / 1000);
            return Math.min(Math.max(1, diffSec), MAX_CLIP_CAPTURE_SEC);
        }
    }

    return DEFAULT_CLIP_DURATION_SEC;
}

async function uploadToPresignedUrl(
    uploadUrl: string,
    payload: Buffer,
    contentType: string,
    uploadHeaders?: Record<string, string>,
    timeoutMs = 30000,
    expiresAtMs?: number,
): Promise<{ ok: true; bytesUploaded: number } | { ok: false; errorCode: string; error: string }> {
    const check = validateUploadUrl(uploadUrl);
    if (!check.valid) {
        return { ok: false, errorCode: 'INVALID_UPLOAD_URL', error: check.error };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers: Record<string, string> = {};
        if (uploadHeaders) {
            for (const [k, v] of Object.entries(uploadHeaders)) {
                // Always enforce exact resolved Content-Type below (avoid case-variant duplicates)
                if (k.toLowerCase() !== 'content-type' && k.toLowerCase() !== 'content-length') {
                    headers[k] = v;
                }
            }
        }
        headers['Content-Type'] = contentType;
        headers['Content-Length'] = String(payload.length);

        const res = await fetch(uploadUrl, {
            method: 'PUT',
            headers,
            body: payload,
            signal: controller.signal,
        });

        if (!res.ok) {
            const bodyText = await res.text().catch(() => '');
            return {
                ok: false,
                errorCode: `UPLOAD_HTTP_${res.status}`,
                error: `Object storage upload failed with HTTP ${res.status}: ${bodyText.slice(0, 200)}`,
            };
        }

        return { ok: true, bytesUploaded: payload.length };
    } catch (err: unknown) {
        if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
            return {
                ok: false,
                errorCode: 'JOB_EXPIRED',
                error: 'Object storage upload aborted because media deadline (expires_at) elapsed.',
            };
        }
        const errorCode = extractErrorCode(err, 'UPLOAD_FAILED');
        return {
            ok: false,
            errorCode,
            error: `Object storage upload error (${errorCode}): ${redactTextCredentials(String(err))}`,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function executeHttpAssetJob(
    eventType: 'CAMERA_SNAPSHOT' | 'LOCAL_FETCH',
    raw: Record<string, unknown>,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    const startMs = Date.now();
    const data = raw as MediaJobData;
    const capability = eventType === 'CAMERA_SNAPSHOT' ? 'camera.snapshot' : 'local.http';
    const jobId = cleanStr(data.jobId);
    const meta = extractMediaMetadata(raw);

    const mediaMeta = {
        storageKey: meta.storageKey,
        mediaAssetId: meta.mediaAssetId,
    };

    // Enforce live-only expires_at deadline before starting work
    if (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs) {
        const error = `${eventType} deadline (expires_at) already elapsed before execution.`;
        logger.warn(`✗ ${eventType} [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: 'JOB_EXPIRED',
            error,
            latencyMs: Date.now() - startMs,
        };
    }

    const rawUrl = (data.snapshotUrl || data.cameraUrl || data.targetUrl || data.url || '').trim();

    if (!rawUrl) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: 'INVALID_URL',
            error: `Missing target URL for ${eventType}.`,
            latencyMs: Date.now() - startMs,
        };
    }

    const urlCheck = validateLanUrl(rawUrl, ['http:', 'https:'], ctx.config.networkPolicy);
    if (!urlCheck.valid) {
        logger.warn(`✗ ${eventType} [${jobId || 'adhoc'}] blocked: ${urlCheck.error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: urlCheck.errorCode,
            error: urlCheck.error,
            latencyMs: Date.now() - startMs,
        };
    }

    const targetHost = urlCheck.url.hostname;
    const targetPort = urlCheck.url.port
        ? Number(urlCheck.url.port)
        : urlCheck.url.protocol === 'https:'
          ? 443
          : 80;

    if (eventType === 'CAMERA_SNAPSHOT' && !data.uploadUrl) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode: 'UPLOAD_URL_REQUIRED',
            error: 'CAMERA_SNAPSHOT requires a presigned uploadUrl for object storage upload.',
            latencyMs: Date.now() - startMs,
        };
    }

    const method = (data.method || 'GET').trim().toUpperCase();
    const baseTimeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 1000 && data.timeoutMs <= 300000
            ? data.timeoutMs
            : ctx.config.mediaTimeoutMs;

    const remainingBeforeFetch = meta.expiresAtMs !== undefined ? meta.expiresAtMs - Date.now() : undefined;
    if (remainingBeforeFetch !== undefined && remainingBeforeFetch <= 0) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode: 'JOB_EXPIRED',
            error: `${eventType} deadline (expires_at) elapsed before fetch.`,
            latencyMs: Date.now() - startMs,
        };
    }
    // Tie fetch + full response body read strictly to expiresAtMs when present
    const fetchTimeoutMs =
        remainingBeforeFetch !== undefined
            ? Math.min(baseTimeoutMs, Math.max(1, remainingBeforeFetch))
            : baseTimeoutMs;

    logger.info(`→ ${eventType} [${jobId || 'adhoc'}] ${method} ${urlCheck.redactedUrl}`);

    const headers: Record<string, string> = { ...(data.headers || {}) };
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
    if (!hasAuth) {
        if (urlCheck.basicAuthHeader) {
            headers['Authorization'] = urlCheck.basicAuthHeader;
        } else if (data.username !== undefined || data.password !== undefined) {
            const cred = Buffer.from(`${data.username || ''}:${data.password || ''}`, 'utf8').toString('base64');
            headers['Authorization'] = `Basic ${cred}`;
        }
    }

    const controller = new AbortController();
    let timedOutByDeadline = false;
    const timer = setTimeout(() => {
        if (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs - 10) {
            timedOutByDeadline = true;
        }
        controller.abort();
    }, fetchTimeoutMs);

    let httpStatus: number | undefined;
    try {
        let res: Response;
        let payloadBuffer: Buffer;
        let responseContentType: string | undefined;

        try {
            res = await fetch(urlCheck.fetchUrl, {
                method,
                headers,
                body: method !== 'GET' && method !== 'HEAD' ? data.body : undefined,
                signal: controller.signal,
            });
            httpStatus = res.status;
            responseContentType = res.headers.get('content-type')?.split(';')[0]?.trim();

            if (!res.ok) {
                await res.body?.cancel().catch(() => undefined);
                const errMsg = `Local LAN endpoint ${urlCheck.redactedUrl} returned HTTP ${res.status}.`;
                logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${errMsg}`);
                return {
                    jobId,
                    capability,
                    ...mediaMeta,
                    targetHost,
                    targetPort,
                    httpStatus: res.status,
                    status: 'FAILED',
                    success: false,
                    errorCode: `HTTP_${res.status}`,
                    error: errMsg,
                    latencyMs: Date.now() - startMs,
                };
            }

            // Keep AbortController active across incremental stream read & abort immediately if > maxSizeBytes (B03 / N04-R2)
            payloadBuffer = await readResponseBufferWithLimit(res, meta.maxSizeBytes, controller);
        } finally {
            clearTimeout(timer);
        }

        const resolvedContentType =
            meta.expectedMimeType ||
            cleanStr(data.contentType) ||
            (eventType === 'CAMERA_SNAPSHOT' ? 'image/jpeg' : responseContentType || 'application/octet-stream');

        // Validate image magic bytes (JPEG/PNG/WEBP) & reject HTML/non-image bodies when expecting image/*
        if (
            resolvedContentType.toLowerCase().startsWith('image/') &&
            (isNonImageHtmlBody(responseContentType, payloadBuffer) ||
                !hasValidImageMagicBytes(payloadBuffer, resolvedContentType))
        ) {
            const errMsg = `Camera endpoint ${urlCheck.redactedUrl} returned invalid/non-image payload instead of ${resolvedContentType}.`;
            logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${errMsg}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                httpStatus: res.status,
                status: 'FAILED',
                success: false,
                errorCode: 'INVALID_MEDIA_RESPONSE',
                error: errMsg,
                latencyMs: Date.now() - startMs,
            };
        }

        if (data.uploadUrl) {
            const remainingBeforeUpload = meta.expiresAtMs !== undefined ? meta.expiresAtMs - Date.now() : undefined;
            if (remainingBeforeUpload !== undefined && remainingBeforeUpload <= 0) {
                const errMsg = `${eventType} deadline (expires_at) elapsed before presigned upload.`;
                logger.warn(`✗ ${eventType} [${jobId || 'adhoc'}] ${errMsg}`);
                return {
                    jobId,
                    capability,
                    ...mediaMeta,
                    targetHost,
                    targetPort,
                    httpStatus: res.status,
                    status: 'FAILED',
                    success: false,
                    errorCode: 'JOB_EXPIRED',
                    error: errMsg,
                    latencyMs: Date.now() - startMs,
                };
            }

            const uploadTimeoutMs =
                remainingBeforeUpload !== undefined
                    ? Math.min(baseTimeoutMs, Math.max(1, remainingBeforeUpload))
                    : baseTimeoutMs;

            const uploadResult = await uploadToPresignedUrl(
                data.uploadUrl,
                payloadBuffer,
                resolvedContentType,
                data.uploadHeaders,
                uploadTimeoutMs,
                meta.expiresAtMs,
            );
            if (!uploadResult.ok) {
                logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${uploadResult.error}`);
                return {
                    jobId,
                    capability,
                    ...mediaMeta,
                    targetHost,
                    targetPort,
                    httpStatus: res.status,
                    status: 'FAILED',
                    success: false,
                    errorCode: uploadResult.errorCode,
                    error: uploadResult.error,
                    latencyMs: Date.now() - startMs,
                };
            }

            if (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs) {
                const errMsg = `${eventType} deadline (expires_at) elapsed before completion.`;
                logger.warn(`✗ ${eventType} [${jobId || 'adhoc'}] ${errMsg}`);
                return {
                    jobId,
                    capability,
                    ...mediaMeta,
                    targetHost,
                    targetPort,
                    httpStatus: res.status,
                    status: 'FAILED',
                    success: false,
                    errorCode: 'JOB_EXPIRED',
                    error: errMsg,
                    latencyMs: Date.now() - startMs,
                };
            }

            const latencyMs = Date.now() - startMs;
            logger.info(
                `✓ ${eventType} [${jobId || 'adhoc'}] uploaded ${uploadResult.bytesUploaded} bytes (${resolvedContentType}) to object storage in ${latencyMs}ms`,
            );
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                httpStatus: res.status,
                contentType: resolvedContentType,
                bytesUploaded: uploadResult.bytesUploaded,
                latencyMs,
                status: 'COMPLETED',
                success: true,
            };
        }

        // Lightweight inline LOCAL_FETCH response (capped to avoid overloading backend API)
        const latencyMs = Date.now() - startMs;
        const truncated = payloadBuffer.length > MAX_INLINE_RESPONSE_BYTES;
        const responseBody = payloadBuffer
            .subarray(0, MAX_INLINE_RESPONSE_BYTES)
            .toString('utf8');

        logger.info(
            `✓ ${eventType} [${jobId || 'adhoc'}] HTTP ${res.status} (${payloadBuffer.length} bytes${truncated ? ', truncated' : ''}) in ${latencyMs}ms`,
        );

        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            httpStatus: res.status,
            contentType: resolvedContentType,
            bytesSent: payloadBuffer.length,
            responseBody,
            latencyMs,
            status: 'COMPLETED',
            success: true,
        };
    } catch (err: unknown) {
        clearTimeout(timer);
        const latencyMs = Date.now() - startMs;
        if (err instanceof PayloadTooLargeError) {
            logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${err.message}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                httpStatus,
                status: 'FAILED',
                success: false,
                errorCode: 'PAYLOAD_TOO_LARGE',
                error: err.message,
                latencyMs,
            };
        }
        if (timedOutByDeadline || (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs)) {
            const error = `${eventType} aborted because deadline (expires_at) elapsed during response read.`;
            logger.warn(`✗ ${eventType} [${jobId || 'adhoc'}] ${error}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'JOB_EXPIRED',
                error,
                latencyMs,
            };
        }
        const errorCode = extractErrorCode(err, 'FETCH_ERROR');
        const error = `Failed fetching ${urlCheck.redactedUrl} (${errorCode}): ${redactTextCredentials(String(err))}`;
        logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode,
            error,
            latencyMs,
        };
    }
}

async function executeCameraClipJob(raw: Record<string, unknown>, ctx: RelayJobContext): Promise<AckPayload> {
    const startMs = Date.now();
    const data = raw as MediaJobData;
    const capability = 'camera.clip';
    const jobId = cleanStr(data.jobId);
    const meta = extractMediaMetadata(raw);

    const mediaMeta = {
        storageKey: meta.storageKey,
        mediaAssetId: meta.mediaAssetId,
    };

    // Enforce live-only expires_at deadline before starting work
    if (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs) {
        const error = 'CAMERA_CLIP deadline (expires_at) already elapsed before execution.';
        logger.warn(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: 'JOB_EXPIRED',
            error,
            latencyMs: Date.now() - startMs,
        };
    }

    if (!ctx.config.hasFfmpeg) {
        const error = 'ffmpeg is not installed on this relay host. Use the official Docker image or install ffmpeg.';
        logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: 'DEPENDENCY_MISSING',
            error,
            latencyMs: Date.now() - startMs,
        };
    }

    const rawUrl = (data.playbackUrl || data.rtspUrl || data.cameraUrl || data.url || '').trim();
    if (!rawUrl) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: 'INVALID_URL',
            error: 'Missing camera stream or playback URL for CAMERA_CLIP.',
            latencyMs: Date.now() - startMs,
        };
    }

    const urlCheck = validateLanUrl(rawUrl, ['rtsp:', 'rtsps:', 'http:', 'https:'], ctx.config.networkPolicy);
    if (!urlCheck.valid) {
        logger.warn(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] blocked: ${urlCheck.error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            status: 'FAILED',
            success: false,
            errorCode: urlCheck.errorCode,
            error: urlCheck.error,
            latencyMs: Date.now() - startMs,
        };
    }

    const targetHost = urlCheck.url.hostname;
    const targetPort = urlCheck.url.port
        ? Number(urlCheck.url.port)
        : urlCheck.url.protocol.startsWith('rtsp')
          ? 554
          : urlCheck.url.protocol === 'https:'
            ? 443
            : 80;

    if (!data.uploadUrl) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode: 'UPLOAD_URL_REQUIRED',
            error: 'CAMERA_CLIP requires a presigned uploadUrl for direct object storage upload.',
            latencyMs: Date.now() - startMs,
        };
    }

    const uploadCheck = validateUploadUrl(data.uploadUrl);
    if (!uploadCheck.valid) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode: 'INVALID_UPLOAD_URL',
            error: uploadCheck.error,
            latencyMs: Date.now() - startMs,
        };
    }

    // Build effective input URL if username/password were passed separately instead of embedded
    let inputUrl = rawUrl;
    if (!urlCheck.url.username && !urlCheck.url.password && (data.username || data.password)) {
        const withCreds = new URL(rawUrl);
        if (data.username) withCreds.username = data.username;
        if (data.password) withCreds.password = data.password;
        inputUrl = withCreds.toString();
    }

    // Separate clip capture bound (MAX_CLIP_CAPTURE_SEC = 120s) from total lifecycle deadline (MAX_CLIP_LIFECYCLE_SEC = 180s)
    const lifecycleDeadlineMs =
        meta.expiresAtMs !== undefined
            ? Math.min(meta.expiresAtMs, startMs + MAX_CLIP_LIFECYCLE_SEC * 1000)
            : startMs + MAX_CLIP_LIFECYCLE_SEC * 1000;

    let durationSec = resolveClipDurationSec(data);
    let captureTimeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 5000 && data.timeoutMs <= MAX_CLIP_LIFECYCLE_SEC * 1000
            ? data.timeoutMs
            : Math.min(Math.max(ctx.config.mediaTimeoutMs, (durationSec + 30) * 1000), MAX_CLIP_LIFECYCLE_SEC * 1000);

    const remainingLifecycleMs = lifecycleDeadlineMs - Date.now();
    if (remainingLifecycleMs <= 1500) {
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode: 'JOB_EXPIRED',
            error: 'Insufficient time remaining before CAMERA_CLIP deadline (expires_at).',
            latencyMs: Date.now() - startMs,
        };
    }

    const uploadHeadroomMs = Math.min(5000, Math.floor(remainingLifecycleMs * 0.2));
    const maxCaptureWindowMs = Math.max(1000, remainingLifecycleMs - uploadHeadroomMs);
    const maxAllowedDurationSec = Math.min(MAX_CLIP_CAPTURE_SEC, Math.max(1, Math.floor(maxCaptureWindowMs / 1000)));
    durationSec = Math.min(durationSec, maxAllowedDurationSec);
    captureTimeoutMs = Math.min(captureTimeoutMs, maxCaptureWindowMs);

    const transcodeH264 = Boolean(data.transcodeH264);
    const tempFilePath = path.join(
        os.tmpdir(),
        `cloudzillion-relay-clip-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.mp4`,
    );

    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (urlCheck.url.protocol === 'rtsp:' || urlCheck.url.protocol === 'rtsps:') {
        args.push('-rtsp_transport', 'tcp');
    }

    // Support numeric seek offset if provided for playback streams
    if (typeof data.startTime === 'number' && Number.isFinite(data.startTime) && data.startTime > 0) {
        args.push('-ss', String(data.startTime));
    }

    args.push('-i', inputUrl);
    args.push('-t', String(durationSec));

    if (transcodeH264) {
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac');
    } else {
        args.push('-c', 'copy');
    }

    args.push('-movflags', '+faststart', '-f', 'mp4', tempFilePath);

    logger.info(
        `→ CAMERA_CLIP [${jobId || 'adhoc'}] capturing ${durationSec}s (${transcodeH264 ? 'transcode=h264' : 'copy'}) from ${urlCheck.redactedUrl}`,
    );

    try {
        const captureStartMs = Date.now();
        const ffmpegRunner = ctx.runFfmpeg ?? runFfmpeg;
        await ffmpegRunner(args, captureTimeoutMs);
        const durationMs = Date.now() - captureStartMs;

        const fileBuffer = await fs.promises.readFile(tempFilePath);
        if (fileBuffer.length === 0) {
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'EMPTY_CLIP',
                error: `ffmpeg produced an empty clip from ${redactUrlCredentials(inputUrl)}.`,
                latencyMs: Date.now() - startMs,
            };
        }

        if (meta.maxSizeBytes !== undefined && fileBuffer.length > meta.maxSizeBytes) {
            const error = `Captured clip (${fileBuffer.length} bytes) exceeds maxSizeBytes (${meta.maxSizeBytes}).`;
            logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'PAYLOAD_TOO_LARGE',
                error,
                latencyMs: Date.now() - startMs,
            };
        }

        // Re-check expiry deadline immediately before presigned PUT upload
        const remainingForUpload = lifecycleDeadlineMs - Date.now();
        if (remainingForUpload <= 0) {
            const error = 'CAMERA_CLIP deadline (expires_at) elapsed before presigned upload.';
            logger.warn(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'JOB_EXPIRED',
                error,
                latencyMs: Date.now() - startMs,
            };
        }

        const resolvedContentType = meta.expectedMimeType || cleanStr(data.contentType) || 'video/mp4';
        // N04-R1: Clamp strictly to remaining milliseconds (>= 1ms) so upload never overruns expiresAt
        const uploadTimeoutMs = Math.min(Math.max(30000, captureTimeoutMs), Math.max(1, remainingForUpload));

        const uploadResult = await uploadToPresignedUrl(
            data.uploadUrl,
            fileBuffer,
            resolvedContentType,
            data.uploadHeaders,
            uploadTimeoutMs,
            lifecycleDeadlineMs,
        );

        if (!uploadResult.ok) {
            logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${uploadResult.error}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: uploadResult.errorCode,
                error: uploadResult.error,
                latencyMs: Date.now() - startMs,
            };
        }

        if (Date.now() >= lifecycleDeadlineMs || (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs)) {
            const error = 'CAMERA_CLIP deadline (expires_at) elapsed before completion.';
            logger.warn(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
            return {
                jobId,
                capability,
                ...mediaMeta,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'JOB_EXPIRED',
                error,
                latencyMs: Date.now() - startMs,
            };
        }

        const latencyMs = Date.now() - startMs;
        logger.info(
            `✓ CAMERA_CLIP [${jobId || 'adhoc'}] captured & uploaded ${uploadResult.bytesUploaded} bytes (${resolvedContentType}) to object storage in ${latencyMs}ms`,
        );
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            contentType: resolvedContentType,
            bytesUploaded: uploadResult.bytesUploaded,
            durationMs,
            latencyMs,
            status: 'COMPLETED',
            success: true,
        };
    } catch (err: unknown) {
        const errorCode =
            Date.now() >= lifecycleDeadlineMs || (meta.expiresAtMs !== undefined && Date.now() >= meta.expiresAtMs)
                ? 'JOB_EXPIRED'
                : extractErrorCode(err, 'FFMPEG_ERROR');
        const error = redactTextCredentials(err instanceof Error ? err.message : String(err));
        logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] failed (${errorCode}): ${error}`);
        return {
            jobId,
            capability,
            ...mediaMeta,
            targetHost,
            targetPort,
            status: 'FAILED',
            success: false,
            errorCode,
            error,
            latencyMs: Date.now() - startMs,
        };
    } finally {
        await fs.promises.rm(tempFilePath, { force: true }).catch(() => undefined);
    }
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn('ffmpeg', args, {
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
        });

        let stderr = '';
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            const forceKill = setTimeout(() => child.kill('SIGKILL'), 3000);
            forceKill.unref();
        }, timeoutMs);

        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < 4096) {
                stderr += chunk.toString('utf8');
            }
        });

        child.on('error', (err: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            const wrapped = new Error(`Failed spawning ffmpeg: ${redactTextCredentials(err.message)}`) as NodeJS.ErrnoException;
            wrapped.code = err.code === 'ENOENT' ? 'DEPENDENCY_MISSING' : err.code || 'FFMPEG_SPAWN_ERROR';
            reject(wrapped);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                const err = new Error(`ffmpeg capture timed out after ${timeoutMs}ms.`) as NodeJS.ErrnoException;
                err.code = 'ETIMEDOUT';
                reject(err);
                return;
            }
            if (code === 0) {
                resolve();
                return;
            }
            const cleanErr = redactTextCredentials(stderr.trim()) || `ffmpeg exited with code ${code}`;
            const err = new Error(`ffmpeg failed (exit ${code}): ${cleanErr}`) as NodeJS.ErrnoException;
            err.code = 'FFMPEG_ERROR';
            reject(err);
        });
    });
}

export async function handleMediaJob(
    eventType: JobEventType,
    raw: Record<string, unknown>,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    return ctx.mediaQueue.enqueue(() => {
        if (eventType === 'CAMERA_CLIP') {
            return executeCameraClipJob(raw, ctx);
        }
        return executeHttpAssetJob(eventType === 'CAMERA_SNAPSHOT' ? 'CAMERA_SNAPSHOT' : 'LOCAL_FETCH', raw, ctx);
    });
}
