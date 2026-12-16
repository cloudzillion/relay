// src/config.ts
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { parseLogLevel, setLogLevel, type LogLevel } from './logger.js';
import type { NetworkPolicy } from './network.js';

export const RELAY_CAPABILITIES = [
    'print.raw',
    'camera.snapshot',
    'camera.clip',
    'local.http',
    'lan.probe',
] as const;

export type RelayCapability = (typeof RELAY_CAPABILITIES)[number];

export function buildCapabilities(hasFfmpeg: boolean): RelayCapability[] {
    return RELAY_CAPABILITIES.filter((cap) => cap !== 'camera.clip' || hasFfmpeg);
}

export type RelayConfig = {
    version: string;
    serverUrl: string;
    stationId: string;
    stationKey: string;
    fallbackPrinterIp?: string;
    fallbackPrinterPort?: number;
    reconnectIntervalMs: number;
    maxReconnectIntervalMs: number;
    heartbeatWatchdogMs: number;
    heartbeatIntervalMs: number;
    heartbeatUrl?: string;
    logLevel: LogLevel;
    printerTimeoutMs: number;
    mediaTimeoutMs: number;
    maxConcurrentMediaJobs: number;
    networkPolicy: NetworkPolicy;
    hasFfmpeg: boolean;
    platform: NodeJS.Platform;
    arch: string;
    capabilities: readonly RelayCapability[];
};

export type LoadConfigOptions = {
    env?: NodeJS.ProcessEnv;
    detectFfmpegFn?: () => boolean;
};

const DEFAULT_SERVER_URL = 'https://cloudzillion.com';
const FALLBACK_VERSION = '1.2.1';

/**
 * Reads a canonical `CZ_*` environment variable with an optional single `CLOUDZILLION_*` alias.
 * `CZ_*` always takes precedence over `CLOUDZILLION_*`; empty or whitespace-only values are treated as unset.
 */
export function readEnv(
    primaryKey: string,
    aliasKey?: string,
    env: NodeJS.ProcessEnv = process.env,
): string | undefined {
    const primary = env[primaryKey]?.trim();
    if (primary && primary.length > 0) {
        return primary;
    }
    if (aliasKey) {
        const alias = env[aliasKey]?.trim();
        if (alias && alias.length > 0) {
            return alias;
        }
    }
    return undefined;
}

function readPackageVersion(env: NodeJS.ProcessEnv = process.env): string {
    // Runtime override via CZ_RELAY_VERSION (or CLOUDZILLION_RELAY_VERSION alias)
    const runtimeOverride = readEnv('CZ_RELAY_VERSION', 'CLOUDZILLION_RELAY_VERSION', env);
    if (runtimeOverride) {
        return runtimeOverride;
    }

    // Build-time SEA injection (--define:process.env.CZ_RELAY_VERSION="...")
    if (env === process.env) {
        const buildInjected = process.env.CZ_RELAY_VERSION?.trim();
        if (buildInjected && buildInjected.length > 0) {
            return buildInjected;
        }
    }

    const candidates = [
        path.resolve(process.cwd(), 'package.json'),
        path.resolve(path.dirname(process.argv[1] || process.cwd()), '..', 'package.json'),
        path.resolve(path.dirname(process.argv[1] || process.cwd()), 'package.json'),
    ];

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) {
                const raw = fs.readFileSync(candidate, 'utf8');
                const parsed = JSON.parse(raw) as { name?: string; version?: string };
                if (parsed.version && (!parsed.name || parsed.name.includes('relay'))) {
                    return parsed.version;
                }
            }
        } catch {
            // Ignore unreadable candidate paths
        }
    }

    return FALLBACK_VERSION;
}

export function detectFfmpeg(): boolean {
    try {
        const result = spawnSync('ffmpeg', ['-version'], {
            stdio: 'ignore',
            timeout: 3000,
            windowsHide: true,
        });
        return !result.error && result.status === 0;
    } catch {
        return false;
    }
}

function parseBooleanEnv(value?: string, defaultValue = false): boolean {
    if (value === undefined) return defaultValue;
    const normalized = value.trim().toLowerCase();
    if (normalized === '') return defaultValue;
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parsePositiveIntEnv(
    value: string | undefined,
    defaultValue: number,
    min = 1,
    max = Number.MAX_SAFE_INTEGER,
): number {
    if (!value || !value.trim()) return defaultValue;
    const parsed = Number(value.trim());
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
        return defaultValue;
    }
    return parsed;
}

function parseOptionalPort(raw?: string): number | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = Number(raw.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return undefined;
    }
    return parsed;
}

export function loadConfig(options?: LoadConfigOptions): RelayConfig {
    const env = options?.env ?? process.env;
    const version = readPackageVersion(env);

    const rawServerUrl = readEnv('CZ_SERVER_URL', 'CLOUDZILLION_SERVER_URL', env) ?? DEFAULT_SERVER_URL;
    const stationId = readEnv('CZ_STATION_ID', 'CLOUDZILLION_STATION_ID', env) ?? '';
    const stationKey = readEnv('CZ_STATION_KEY', 'CLOUDZILLION_STATION_KEY', env) ?? '';

    // Optional fallback printer target (dynamic dashboard routing takes precedence)
    const fallbackPrinterIp = readEnv('CZ_PRINTER_IP', 'CLOUDZILLION_PRINTER_IP', env);
    const fallbackPrinterPort = parseOptionalPort(
        readEnv('CZ_PRINTER_PORT', 'CLOUDZILLION_PRINTER_PORT', env),
    );

    const reconnectIntervalMs = parsePositiveIntEnv(
        readEnv('CZ_RECONNECT_INTERVAL_MS', 'CLOUDZILLION_RECONNECT_INTERVAL_MS', env),
        5000,
        500,
        300000,
    );

    const maxReconnectIntervalMs = Math.max(reconnectIntervalMs, 60000);

    // 70s silent watchdog stays safely under server RELAY_HEARTBEAT_STALE_MS (95s)
    const heartbeatWatchdogMs = parsePositiveIntEnv(
        readEnv('CZ_HEARTBEAT_WATCHDOG_MS', 'CLOUDZILLION_HEARTBEAT_WATCHDOG_MS', env),
        70000,
        5000,
        90000,
    );

    const heartbeatIntervalMs = parsePositiveIntEnv(
        readEnv('CZ_HEARTBEAT_INTERVAL_MS', 'CLOUDZILLION_HEARTBEAT_INTERVAL_MS', env),
        30000,
        5000,
        85000,
    );

    const heartbeatUrl = readEnv('CZ_HEARTBEAT_URL', 'CLOUDZILLION_HEARTBEAT_URL', env);

    const logLevel = parseLogLevel(readEnv('CZ_LOG_LEVEL', 'CLOUDZILLION_LOG_LEVEL', env));
    setLogLevel(logLevel);

    const printerTimeoutMs = parsePositiveIntEnv(
        readEnv('CZ_PRINTER_TIMEOUT_MS', 'CLOUDZILLION_PRINTER_TIMEOUT_MS', env),
        8000,
        500,
        120000,
    );
    const mediaTimeoutMs = parsePositiveIntEnv(
        readEnv('CZ_MEDIA_TIMEOUT_MS', 'CLOUDZILLION_MEDIA_TIMEOUT_MS', env),
        60000,
        1000,
        600000,
    );
    const maxConcurrentMediaJobs = parsePositiveIntEnv(
        readEnv('CZ_MAX_CONCURRENT_MEDIA_JOBS', 'CLOUDZILLION_MAX_CONCURRENT_MEDIA_JOBS', env),
        2,
        1,
        16,
    );

    const allowLoopbackTargets = parseBooleanEnv(
        readEnv('CZ_ALLOW_LOOPBACK_TARGETS', 'CLOUDZILLION_ALLOW_LOOPBACK_TARGETS', env),
        false,
    );
    const allowNonLanTargets = parseBooleanEnv(
        readEnv('CZ_ALLOW_NON_LAN_TARGETS', 'CLOUDZILLION_ALLOW_NON_LAN_TARGETS', env),
        false,
    );

    if (!rawServerUrl || !stationId || !stationKey) {
        console.error(
            '[Cloudzillion-Relay] FATAL: CZ_SERVER_URL, CZ_STATION_ID, and CZ_STATION_KEY are required.',
        );
        process.exit(1);
    }

    const hasFfmpeg = (options?.detectFfmpegFn ?? detectFfmpeg)();
    const capabilities = buildCapabilities(hasFfmpeg);

    return {
        version,
        serverUrl: rawServerUrl.replace(/\/+$/, ''),
        stationId,
        stationKey,
        fallbackPrinterIp,
        fallbackPrinterPort,
        reconnectIntervalMs,
        maxReconnectIntervalMs,
        heartbeatWatchdogMs,
        heartbeatIntervalMs,
        heartbeatUrl,
        logLevel,
        printerTimeoutMs,
        mediaTimeoutMs,
        maxConcurrentMediaJobs,
        networkPolicy: {
            allowLoopbackTargets,
            allowNonLanTargets,
        },
        hasFfmpeg,
        platform: process.platform,
        arch: process.arch,
        capabilities,
    };
}
