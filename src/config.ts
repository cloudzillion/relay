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

const DEFAULT_SERVER_URL = 'https://cloudzillion.com';
const FALLBACK_VERSION = '1.2.1';

function readPackageVersion(): string {
    // Allow build-time injection or runtime discovery of package.json
    if (process.env.CLOUDZILLION_RELAY_VERSION) {
        return process.env.CLOUDZILLION_RELAY_VERSION;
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
    if (value === undefined || value === '') return defaultValue;
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parsePositiveIntEnv(value: string | undefined, defaultValue: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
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

export function loadConfig(): RelayConfig {
    const version = readPackageVersion();

    const rawServerUrl =
        process.env.CLOUDZILLION_SERVER_URL ||
        process.env.CZ_SERVER_URL ||
        DEFAULT_SERVER_URL;

    const stationId = (
        process.env.CLOUDZILLION_STATION_ID ||
        process.env.CZ_STATION_ID ||
        ''
    ).trim();

    const stationKey = (
        process.env.CLOUDZILLION_STATION_KEY ||
        process.env.CZ_STATION_KEY ||
        ''
    ).trim();

    // Optional fallback printer target (dynamic dashboard routing takes precedence)
    const rawPrinterIp = (
        process.env.CZ_PRINTER_IP || process.env.CLOUDZILLION_PRINTER_IP ||
        ''
    ).trim();
    const fallbackPrinterIp = rawPrinterIp.length > 0 ? rawPrinterIp : undefined;

    const fallbackPrinterPort = parseOptionalPort(
        process.env.CZ_PRINTER_PORT || process.env.CLOUDZILLION_PRINTER_PORT,
    );

    const reconnectIntervalMs = parsePositiveIntEnv(
        process.env.CZ_RECONNECT_INTERVAL_MS || process.env.CLOUDZILLION_RECONNECT_INTERVAL_MS,
        5000,
        500,
        300000,
    );

    const maxReconnectIntervalMs = Math.max(reconnectIntervalMs, 60000);

    // 70s silent watchdog stays safely under server RELAY_HEARTBEAT_STALE_MS (95s)
    const heartbeatWatchdogMs = parsePositiveIntEnv(
        process.env.CZ_HEARTBEAT_WATCHDOG_MS || process.env.CLOUDZILLION_HEARTBEAT_WATCHDOG_MS,
        70000,
        5000,
        90000,
    );

    const heartbeatIntervalMs = parsePositiveIntEnv(
        process.env.CZ_HEARTBEAT_INTERVAL_MS || process.env.CLOUDZILLION_HEARTBEAT_INTERVAL_MS,
        30000,
        5000,
        85000,
    );

    const rawHeartbeatUrl = (
        process.env.CZ_HEARTBEAT_URL ||
        process.env.CLOUDZILLION_HEARTBEAT_URL ||
        ''
    ).trim();
    const heartbeatUrl = rawHeartbeatUrl.length > 0 ? rawHeartbeatUrl : undefined;

    const logLevel = parseLogLevel(process.env.CLOUDZILLION_LOG_LEVEL || process.env.CZ_LOG_LEVEL);
    setLogLevel(logLevel);

    const printerTimeoutMs = parsePositiveIntEnv(process.env.CZ_PRINTER_TIMEOUT_MS || process.env.CLOUDZILLION_PRINTER_TIMEOUT_MS, 8000, 500, 120000);
    const mediaTimeoutMs = parsePositiveIntEnv(process.env.CZ_MEDIA_TIMEOUT_MS || process.env.CLOUDZILLION_MEDIA_TIMEOUT_MS, 60000, 1000, 600000);
    const maxConcurrentMediaJobs = parsePositiveIntEnv(process.env.CZ_MAX_CONCURRENT_MEDIA_JOBS || process.env.CLOUDZILLION_MAX_CONCURRENT_MEDIA_JOBS, 2, 1, 16);

    const allowLoopbackTargets = parseBooleanEnv(
        process.env.CZ_ALLOW_LOOPBACK_TARGETS || process.env.CLOUDZILLION_ALLOW_LOOPBACK_TARGETS,
        false,
    );
    const allowNonLanTargets = parseBooleanEnv(
        process.env.CZ_ALLOW_NON_LAN_TARGETS || process.env.CLOUDZILLION_ALLOW_NON_LAN_TARGETS,
        false,
    );

    if (!rawServerUrl || !stationId || !stationKey) {
        console.error(
            '[Cloudzillion-Relay] FATAL: CZ_SERVER_URL, CZ_STATION_ID, and CZ_STATION_KEY are required.',
        );
        process.exit(1);
    }

    const hasFfmpeg = detectFfmpeg();
    const capabilities = buildCapabilities(hasFfmpeg);

    return {
        version,
        serverUrl: rawServerUrl.trim().replace(/\/+$/, ''),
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
