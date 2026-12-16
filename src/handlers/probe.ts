// src/handlers/probe.ts
import net from 'net';
import type { AckPayload, ProbeTargetResult } from '../ack.js';
import { logger } from '../logger.js';
import {
    extractErrorCode,
    redactTextCredentials,
    validateLanHost,
    validateLanUrl,
    validatePort,
} from '../network.js';
import { DEFAULT_RAW_PORT } from '../printer.js';
import type { JobEventType, RelayJobContext } from './types.js';

type ProbeTargetInput = {
    host?: string;
    ip?: string;
    printerIp?: string;
    port?: number | string;
    url?: string;
    path?: string;
    protocol?: string;
    timeoutMs?: number;
};

type LanProbeJobData = {
    jobId?: string;
    host?: string;
    ip?: string;
    printerIp?: string;
    port?: number | string;
    url?: string;
    path?: string;
    protocol?: string;
    timeoutMs?: number;
    targets?: ProbeTargetInput[];
};

function probeTcp(host: string, port: number, timeoutMs: number): Promise<ProbeTargetResult> {
    const startMs = Date.now();
    const target = `${host}:${port}`;

    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;

        const finish = (result: ProbeTargetResult) => {
            if (settled) return;
            settled = true;
            socket.removeAllListeners();
            if (!socket.destroyed) {
                socket.destroy();
            }
            resolve(result);
        };

        socket.setTimeout(timeoutMs);

        socket.connect(port, host, () => {
            finish({
                target,
                host,
                port,
                protocol: 'tcp',
                reachable: true,
                latencyMs: Date.now() - startMs,
            });
        });

        socket.on('error', (err: NodeJS.ErrnoException) => {
            const errorCode = extractErrorCode(err, 'SOCKET_ERROR');
            finish({
                target,
                host,
                port,
                protocol: 'tcp',
                reachable: false,
                latencyMs: Date.now() - startMs,
                errorCode,
                error: err.message,
            });
        });

        socket.on('timeout', () => {
            finish({
                target,
                host,
                port,
                protocol: 'tcp',
                reachable: false,
                latencyMs: Date.now() - startMs,
                errorCode: 'ETIMEDOUT',
                error: `TCP probe to ${target} timed out after ${timeoutMs}ms.`,
            });
        });
    });
}

async function probeHttp(
    rawUrl: string,
    timeoutMs: number,
    ctx: RelayJobContext,
): Promise<ProbeTargetResult> {
    const startMs = Date.now();
    const check = validateLanUrl(rawUrl, ['http:', 'https:'], ctx.config.networkPolicy);
    if (!check.valid) {
        return {
            target: check.redactedUrl,
            host: '',
            protocol: 'http',
            reachable: false,
            latencyMs: Date.now() - startMs,
            errorCode: check.errorCode,
            error: check.error,
        };
    }

    const proto = check.url.protocol === 'https:' ? 'https' : 'http';
    const port = check.url.port ? Number(check.url.port) : proto === 'https' ? 443 : 80;
    const headers: Record<string, string> = {};
    if (check.basicAuthHeader) {
        headers['Authorization'] = check.basicAuthHeader;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        let res = await fetch(check.fetchUrl, {
            method: 'HEAD',
            headers,
            signal: controller.signal,
        });
        if (res.status === 405) {
            res = await fetch(check.fetchUrl, {
                method: 'GET',
                headers,
                signal: controller.signal,
            });
        }
        clearTimeout(timer);

        return {
            target: check.redactedUrl,
            host: check.url.hostname,
            port,
            protocol: proto,
            reachable: res.status < 500,
            statusCode: res.status,
            latencyMs: Date.now() - startMs,
            errorCode: res.status >= 500 ? `HTTP_${res.status}` : undefined,
            error: res.status >= 500 ? `HTTP ${res.status}` : undefined,
        };
    } catch (err: unknown) {
        clearTimeout(timer);
        const errorCode = extractErrorCode(err, 'FETCH_ERROR');
        return {
            target: check.redactedUrl,
            host: check.url.hostname,
            port,
            protocol: proto,
            reachable: false,
            latencyMs: Date.now() - startMs,
            errorCode,
            error: redactTextCredentials(String(err)),
        };
    }
}

export async function handleLanProbeJob(
    _eventType: JobEventType,
    raw: Record<string, unknown>,
    ctx: RelayJobContext,
): Promise<AckPayload> {
    const startMs = Date.now();
    const data = raw as LanProbeJobData;
    const jobId = typeof data.jobId === 'string' && data.jobId.trim() ? data.jobId.trim() : undefined;
    const defaultTimeoutMs =
        typeof data.timeoutMs === 'number' && data.timeoutMs >= 300 && data.timeoutMs <= 30000
            ? data.timeoutMs
            : 4000;

    const inputs: ProbeTargetInput[] = [];
    if (Array.isArray(data.targets) && data.targets.length > 0) {
        inputs.push(...data.targets);
    } else if (data.url || data.host || data.ip || data.printerIp) {
        inputs.push({
            host: data.host || data.ip || data.printerIp,
            port: data.port,
            url: data.url,
            path: data.path,
            protocol: data.protocol,
            timeoutMs: data.timeoutMs,
        });
    } else {
        // Fallback: probe all currently registered station printers
        for (const p of ctx.registry.listPrinters()) {
            inputs.push({ host: p.host, port: p.port });
        }
        if (inputs.length === 0 && ctx.config.fallbackPrinterIp) {
            inputs.push({
                host: ctx.config.fallbackPrinterIp,
                port: ctx.config.fallbackPrinterPort ?? DEFAULT_RAW_PORT,
            });
        }
    }

    if (inputs.length === 0) {
        return {
            jobId,
            capability: 'lan.probe',
            status: 'FAILED',
            success: false,
            errorCode: 'NO_PROBE_TARGETS',
            error: 'No LAN probe targets provided and no printers are currently registered.',
            latencyMs: Date.now() - startMs,
        };
    }

    logger.info(`→ LAN_PROBE [${jobId || 'adhoc'}] testing ${inputs.length} LAN target(s)...`);

    const probeResults = await Promise.all(
        inputs.map(async (item): Promise<ProbeTargetResult> => {
            const timeoutMs =
                typeof item.timeoutMs === 'number' && item.timeoutMs >= 300 && item.timeoutMs <= 30000
                    ? item.timeoutMs
                    : defaultTimeoutMs;

            if (item.url) {
                return probeHttp(item.url, timeoutMs, ctx);
            }

            const rawHost = (item.host || item.ip || item.printerIp || '').trim();
            const proto = (item.protocol || '').trim().toLowerCase();

            // N01: Synthesize HTTP/HTTPS URL when protocol is http/https + host without pre-built url
            if ((proto === 'http' || proto === 'https') && rawHost) {
                const defaultHttpPort = proto === 'https' ? 443 : 80;
                const hasExplicitPort = item.port !== undefined && item.port !== null && String(item.port).trim() !== '';
                if (hasExplicitPort) {
                    const portCheck = validatePort(item.port, defaultHttpPort);
                    if (!portCheck.valid) {
                        return {
                            target: `${proto}://${rawHost}:${String(item.port)}`,
                            host: rawHost,
                            protocol: proto,
                            reachable: false,
                            latencyMs: 0,
                            errorCode: 'INVALID_PORT',
                            error: portCheck.error,
                        };
                    }
                    const rawPath =
                        typeof item.path === 'string' && item.path.trim().length > 0
                            ? item.path.trim().startsWith('/')
                                ? item.path.trim()
                                : `/${item.path.trim()}`
                            : '/';
                    const synthesizedUrl = `${proto}://${rawHost}:${portCheck.port}${rawPath}`;
                    return probeHttp(synthesizedUrl, timeoutMs, ctx);
                }
                const rawPath =
                    typeof item.path === 'string' && item.path.trim().length > 0
                        ? item.path.trim().startsWith('/')
                            ? item.path.trim()
                            : `/${item.path.trim()}`
                        : '/';
                const synthesizedUrl = `${proto}://${rawHost}${rawPath}`;
                return probeHttp(synthesizedUrl, timeoutMs, ctx);
            }

            const hostCheck = validateLanHost(rawHost, ctx.config.networkPolicy);
            if (!hostCheck.valid) {
                return {
                    target: rawHost || '(empty)',
                    host: rawHost,
                    protocol: 'tcp',
                    reachable: false,
                    latencyMs: 0,
                    errorCode: hostCheck.errorCode,
                    error: hostCheck.error,
                };
            }

            const portCheck = validatePort(item.port, DEFAULT_RAW_PORT);
            if (!portCheck.valid) {
                return {
                    target: `${hostCheck.normalizedHost}:${String(item.port)}`,
                    host: hostCheck.normalizedHost,
                    protocol: 'tcp',
                    reachable: false,
                    latencyMs: 0,
                    errorCode: 'INVALID_PORT',
                    error: portCheck.error,
                };
            }

            return probeTcp(hostCheck.normalizedHost, portCheck.port, timeoutMs);
        }),
    );

    const reachableCount = probeResults.filter((r) => r.reachable).length;
    const firstFailed = probeResults.find((r) => !r.reachable);
    const totalLatencyMs = Date.now() - startMs;

    for (const r of probeResults) {
        if (r.reachable) {
            logger.info(`  ✓ LAN_PROBE reachable: ${r.target} (${r.protocol}, ${r.latencyMs}ms)`);
        } else {
            logger.warn(
                `  ✗ LAN_PROBE unreachable: ${r.target} (${r.errorCode || 'UNREACHABLE'}, ${r.latencyMs}ms) - ${r.error}`,
            );
        }
    }

    const single = probeResults.length === 1 ? probeResults[0] : undefined;

    return {
        jobId,
        capability: 'lan.probe',
        targetHost: single?.host || undefined,
        targetPort: single?.port,
        probeResults,
        latencyMs: totalLatencyMs,
        status: 'COMPLETED',
        success: reachableCount === probeResults.length,
        errorCode: firstFailed?.errorCode,
        error: firstFailed
            ? `${probeResults.length - reachableCount}/${probeResults.length} LAN target(s) unreachable (first: ${firstFailed.target} - ${firstFailed.errorCode || firstFailed.error})`
            : undefined,
    };
}
