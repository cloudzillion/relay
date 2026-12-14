// src/handlers/media.ts
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AckPayload } from '../ack.js';
import { logger } from '../logger.js';
import {
    extractErrorCode,
    redactTextCredentials,
    redactUrlCredentials,
    validateLanUrl,
    validateUploadUrl,
} from '../network.js';
import type { JobEventType, RelayJobContext } from './types.js';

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
    contentType?: string;

    // Video clip options
    durationSec?: number;
    startTime?: string | number;
    endTime?: string | number;
    transcodeH264?: boolean;
    timeoutMs?: number;
};

const MAX_INLINE_RESPONSE_BYTES = 64 * 1024; // 64 KiB cap when no presigned upload URL is used
const DEFAULT_CLIP_DURATION_SEC = 15;
const MAX_CLIP_DURATION_SEC = 300;

function resolveClipDurationSec(data: MediaJobData): number {
    if (typeof data.durationSec === 'number' && Number.isFinite(data.durationSec) && data.durationSec > 0) {
        return Math.min(Math.max(1, Math.round(data.durationSec)), MAX_CLIP_DURATION_SEC);
    }

    if (typeof data.startTime === 'string' && typeof data.endTime === 'string') {
        const startMs = Date.parse(data.startTime);
        const endMs = Date.parse(data.endTime);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
            const diffSec = Math.ceil((endMs - startMs) / 1000);
            return Math.min(Math.max(1, diffSec), MAX_CLIP_DURATION_SEC);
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
): Promise<{ ok: true; bytesUploaded: number } | { ok: false; errorCode: string; error: string }> {
    const check = validateUploadUrl(uploadUrl);
    if (!check.valid) {
        return { ok: false, errorCode: 'INVALID_UPLOAD_URL', error: check.error };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers: Record<string, string> = {
            ...(uploadHeaders || {}),
        };
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = contentType;
        }
        headers['Content-Length'] = String(payload.length);

        const res = await fetch(uploadUrl, {
            method: 'PUT',
            headers,
            body: payload,
            signal: controller.signal,
        });
        clearTimeout(timer);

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
        clearTimeout(timer);
        const errorCode = extractErrorCode(err, 'UPLOAD_FAILED');
        return {
            ok: false,
            errorCode,
            error: `Object storage upload error (${errorCode}): ${redactTextCredentials(String(err))}`,
        };
    }
}

async function executeHttpAssetJob(
    eventType: 'CAMERA_SNAPSHOT' | 'LOCAL_FETCH',
    data: MediaJobData,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    const startMs = Date.now();
    const capability = eventType === 'CAMERA_SNAPSHOT' ? 'camera.snapshot' : 'local.http';
    const jobId = typeof data.jobId === 'string' && data.jobId.trim() ? data.jobId.trim() : undefined;
    const rawUrl = (data.snapshotUrl || data.cameraUrl || data.targetUrl || data.url || '').trim();

    if (!rawUrl) {
        return {
            jobId,
            capability,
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
    const timeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 1000 && data.timeoutMs <= 300000
            ? data.timeoutMs
            : ctx.config.mediaTimeoutMs;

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
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(urlCheck.fetchUrl, {
            method,
            headers,
            body: method !== 'GET' && method !== 'HEAD' ? data.body : undefined,
            signal: controller.signal,
        });
        clearTimeout(timer);

        const contentType =
            data.contentType ||
            res.headers.get('content-type')?.split(';')[0]?.trim() ||
            (eventType === 'CAMERA_SNAPSHOT' ? 'image/jpeg' : 'application/octet-stream');

        const arrayBuf = await res.arrayBuffer();
        const payloadBuffer = Buffer.from(arrayBuf);

        if (!res.ok) {
            const errMsg = `Local LAN endpoint ${urlCheck.redactedUrl} returned HTTP ${res.status}.`;
            logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${errMsg}`);
            return {
                jobId,
                capability,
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

        if (data.uploadUrl) {
            const uploadResult = await uploadToPresignedUrl(
                data.uploadUrl,
                payloadBuffer,
                contentType,
                data.uploadHeaders,
                timeoutMs,
            );
            if (!uploadResult.ok) {
                logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${uploadResult.error}`);
                return {
                    jobId,
                    capability,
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

            const latencyMs = Date.now() - startMs;
            logger.info(
                `✓ ${eventType} [${jobId || 'adhoc'}] uploaded ${uploadResult.bytesUploaded} bytes (${contentType}) to object storage in ${latencyMs}ms`,
            );
            return {
                jobId,
                capability,
                targetHost,
                targetPort,
                httpStatus: res.status,
                storageKey: data.storageKey,
                contentType,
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
            targetHost,
            targetPort,
            httpStatus: res.status,
            contentType,
            bytesSent: payloadBuffer.length,
            responseBody,
            latencyMs,
            status: 'COMPLETED',
            success: true,
        };
    } catch (err: unknown) {
        clearTimeout(timer);
        const errorCode = extractErrorCode(err, 'FETCH_ERROR');
        const latencyMs = Date.now() - startMs;
        const error = `Failed fetching ${urlCheck.redactedUrl} (${errorCode}): ${redactTextCredentials(String(err))}`;
        logger.error(`✗ ${eventType} [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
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

async function executeCameraClipJob(data: MediaJobData, ctx: RelayJobContext): Promise<AckPayload> {
    const startMs = Date.now();
    const capability = 'camera.clip';
    const jobId = typeof data.jobId === 'string' && data.jobId.trim() ? data.jobId.trim() : undefined;

    if (!ctx.config.hasFfmpeg) {
        const error = 'ffmpeg is not installed on this relay host. Use the official Docker image or install ffmpeg.';
        logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${error}`);
        return {
            jobId,
            capability,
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

    const durationSec = resolveClipDurationSec(data);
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

    const timeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 5000 && data.timeoutMs <= 600000
            ? data.timeoutMs
            : Math.max(ctx.config.mediaTimeoutMs, (durationSec + 30) * 1000);

    logger.info(
        `→ CAMERA_CLIP [${jobId || 'adhoc'}] capturing ${durationSec}s (${transcodeH264 ? 'transcode=h264' : 'copy'}) from ${urlCheck.redactedUrl}`,
    );

    try {
        const captureStartMs = Date.now();
        await runFfmpeg(args, timeoutMs);
        const durationMs = Date.now() - captureStartMs;

        const fileBuffer = await fs.promises.readFile(tempFilePath);
        if (fileBuffer.length === 0) {
            return {
                jobId,
                capability,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: 'EMPTY_CLIP',
                error: `ffmpeg produced an empty clip from ${redactUrlCredentials(inputUrl)}.`,
                latencyMs: Date.now() - startMs,
            };
        }

        const contentType = data.contentType || 'video/mp4';
        const uploadResult = await uploadToPresignedUrl(
            data.uploadUrl,
            fileBuffer,
            contentType,
            data.uploadHeaders,
            Math.max(30000, timeoutMs),
        );

        if (!uploadResult.ok) {
            logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] ${uploadResult.error}`);
            return {
                jobId,
                capability,
                targetHost,
                targetPort,
                status: 'FAILED',
                success: false,
                errorCode: uploadResult.errorCode,
                error: uploadResult.error,
                latencyMs: Date.now() - startMs,
            };
        }

        const latencyMs = Date.now() - startMs;
        logger.info(
            `✓ CAMERA_CLIP [${jobId || 'adhoc'}] captured & uploaded ${uploadResult.bytesUploaded} bytes to object storage in ${latencyMs}ms`,
        );
        return {
            jobId,
            capability,
            targetHost,
            targetPort,
            storageKey: data.storageKey,
            contentType,
            bytesUploaded: uploadResult.bytesUploaded,
            durationMs,
            latencyMs,
            status: 'COMPLETED',
            success: true,
        };
    } catch (err: unknown) {
        const errorCode = extractErrorCode(err, 'FFMPEG_ERROR');
        const error = redactTextCredentials(err instanceof Error ? err.message : String(err));
        logger.error(`✗ CAMERA_CLIP [${jobId || 'adhoc'}] failed (${errorCode}): ${error}`);
        return {
            jobId,
            capability,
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
    const data = raw as MediaJobData;
    return ctx.mediaQueue.enqueue(() => {
        if (eventType === 'CAMERA_CLIP') {
            return executeCameraClipJob(data, ctx);
        }
        return executeHttpAssetJob(eventType === 'CAMERA_SNAPSHOT' ? 'CAMERA_SNAPSHOT' : 'LOCAL_FETCH', data, ctx);
    });
}
