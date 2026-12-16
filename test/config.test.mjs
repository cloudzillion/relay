import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, readEnv } from '../dist/config.js';
import { validateLanHost } from '../dist/network.js';

const PACKAGE_VERSION = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
).version;

const BASE_REQUIRED_CZ = {
    CZ_STATION_ID: '11111111-2222-4333-8444-555555555555',
    CZ_STATION_KEY: 'cz_live_primary_secret',
};

const ALL_CZ_OVERRIDES = {
    CZ_SERVER_URL: 'https://cz-primary.cloudzillion.com///',
    CZ_STATION_ID: 'aaaaaaaa-1111-4111-8111-111111111111',
    CZ_STATION_KEY: 'cz_live_cz_wins_key',
    CZ_PRINTER_IP: '192.168.10.10',
    CZ_PRINTER_PORT: '9101',
    CZ_RECONNECT_INTERVAL_MS: '7500',
    CZ_HEARTBEAT_WATCHDOG_MS: '65000',
    CZ_HEARTBEAT_INTERVAL_MS: '25000',
    CZ_HEARTBEAT_URL: '/api/v2/stations/heartbeat-cz',
    CZ_LOG_LEVEL: 'debug',
    CZ_PRINTER_TIMEOUT_MS: '12000',
    CZ_MEDIA_TIMEOUT_MS: '90000',
    CZ_MAX_CONCURRENT_MEDIA_JOBS: '4',
    CZ_ALLOW_LOOPBACK_TARGETS: 'true',
    CZ_ALLOW_NON_LAN_TARGETS: 'true',
    CZ_RELAY_VERSION: '9.1.0-cz',
};

const ALL_CLOUDZILLION_ALIASES = {
    CLOUDZILLION_SERVER_URL: 'https://alias.cloudzillion.com/',
    CLOUDZILLION_STATION_ID: 'bbbbbbbb-2222-4222-8222-222222222222',
    CLOUDZILLION_STATION_KEY: 'cz_live_alias_key',
    CLOUDZILLION_PRINTER_IP: '192.168.20.20',
    CLOUDZILLION_PRINTER_PORT: '9102',
    CLOUDZILLION_RECONNECT_INTERVAL_MS: '9000',
    CLOUDZILLION_HEARTBEAT_WATCHDOG_MS: '55000',
    CLOUDZILLION_HEARTBEAT_INTERVAL_MS: '20000',
    CLOUDZILLION_HEARTBEAT_URL: '/api/v2/stations/heartbeat-alias',
    CLOUDZILLION_LOG_LEVEL: 'warn',
    CLOUDZILLION_PRINTER_TIMEOUT_MS: '15000',
    CLOUDZILLION_MEDIA_TIMEOUT_MS: '120000',
    CLOUDZILLION_MAX_CONCURRENT_MEDIA_JOBS: '6',
    CLOUDZILLION_ALLOW_LOOPBACK_TARGETS: 'yes',
    CLOUDZILLION_ALLOW_NON_LAN_TARGETS: '1',
    CLOUDZILLION_RELAY_VERSION: '8.2.0-alias',
};

test('loadConfig applies defaults when only required CZ_STATION_ID and CZ_STATION_KEY are set', () => {
    const cfg = loadConfig({
        env: { ...BASE_REQUIRED_CZ },
        detectFfmpegFn: () => false,
    });

    assert.equal(cfg.version, PACKAGE_VERSION);
    assert.equal(cfg.serverUrl, 'https://cloudzillion.com');
    assert.equal(cfg.stationId, BASE_REQUIRED_CZ.CZ_STATION_ID);
    assert.equal(cfg.stationKey, BASE_REQUIRED_CZ.CZ_STATION_KEY);
    assert.equal(cfg.fallbackPrinterIp, undefined);
    assert.equal(cfg.fallbackPrinterPort, undefined);
    assert.equal(cfg.reconnectIntervalMs, 5000);
    assert.equal(cfg.maxReconnectIntervalMs, 60000);
    assert.equal(cfg.heartbeatWatchdogMs, 70000);
    assert.equal(cfg.heartbeatIntervalMs, 30000);
    assert.equal(cfg.heartbeatUrl, undefined);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.printerTimeoutMs, 8000);
    assert.equal(cfg.mediaTimeoutMs, 60000);
    assert.equal(cfg.maxConcurrentMediaJobs, 2);
    assert.equal(cfg.networkPolicy.allowLoopbackTargets, false);
    assert.equal(cfg.networkPolicy.allowNonLanTargets, false);
    assert.equal(cfg.hasFfmpeg, false);
    assert.equal(cfg.capabilities.includes('camera.clip'), false);
});

test('every canonical CZ_* variable parses and overrides defaults properly', () => {
    const cfg = loadConfig({
        env: { ...ALL_CZ_OVERRIDES },
        detectFfmpegFn: () => true,
    });

    assert.equal(cfg.serverUrl, 'https://cz-primary.cloudzillion.com');
    assert.equal(cfg.stationId, 'aaaaaaaa-1111-4111-8111-111111111111');
    assert.equal(cfg.stationKey, 'cz_live_cz_wins_key');
    assert.equal(cfg.fallbackPrinterIp, '192.168.10.10');
    assert.equal(cfg.fallbackPrinterPort, 9101);
    assert.equal(cfg.reconnectIntervalMs, 7500);
    assert.equal(cfg.maxReconnectIntervalMs, 60000);
    assert.equal(cfg.heartbeatWatchdogMs, 65000);
    assert.equal(cfg.heartbeatIntervalMs, 25000);
    assert.equal(cfg.heartbeatUrl, '/api/v2/stations/heartbeat-cz');
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.printerTimeoutMs, 12000);
    assert.equal(cfg.mediaTimeoutMs, 90000);
    assert.equal(cfg.maxConcurrentMediaJobs, 4);
    assert.equal(cfg.networkPolicy.allowLoopbackTargets, true);
    assert.equal(cfg.networkPolicy.allowNonLanTargets, true);
    assert.equal(cfg.version, '9.1.0-cz');
    assert.equal(cfg.hasFfmpeg, true);
    assert.equal(cfg.capabilities.includes('camera.clip'), true);
});

test('every CLOUDZILLION_* alias works when its CZ_* counterpart is unset', () => {
    const cfg = loadConfig({
        env: { ...ALL_CLOUDZILLION_ALIASES },
        detectFfmpegFn: () => false,
    });

    assert.equal(cfg.serverUrl, 'https://alias.cloudzillion.com');
    assert.equal(cfg.stationId, 'bbbbbbbb-2222-4222-8222-222222222222');
    assert.equal(cfg.stationKey, 'cz_live_alias_key');
    assert.equal(cfg.fallbackPrinterIp, '192.168.20.20');
    assert.equal(cfg.fallbackPrinterPort, 9102);
    assert.equal(cfg.reconnectIntervalMs, 9000);
    assert.equal(cfg.heartbeatWatchdogMs, 55000);
    assert.equal(cfg.heartbeatIntervalMs, 20000);
    assert.equal(cfg.heartbeatUrl, '/api/v2/stations/heartbeat-alias');
    assert.equal(cfg.logLevel, 'warn');
    assert.equal(cfg.printerTimeoutMs, 15000);
    assert.equal(cfg.mediaTimeoutMs, 120000);
    assert.equal(cfg.maxConcurrentMediaJobs, 6);
    assert.equal(cfg.networkPolicy.allowLoopbackTargets, true);
    assert.equal(cfg.networkPolicy.allowNonLanTargets, true);
    assert.equal(cfg.version, '8.2.0-alias');
});

test('when both CZ_* and CLOUDZILLION_* are set simultaneously, CZ_* always wins', () => {
    const cfg = loadConfig({
        env: {
            ...ALL_CLOUDZILLION_ALIASES,
            ...ALL_CZ_OVERRIDES,
            // Explicitly verify false on CZ_* overrides true on CLOUDZILLION_*
            CZ_ALLOW_LOOPBACK_TARGETS: 'false',
            CLOUDZILLION_ALLOW_LOOPBACK_TARGETS: 'true',
            CZ_ALLOW_NON_LAN_TARGETS: '0',
            CLOUDZILLION_ALLOW_NON_LAN_TARGETS: 'true',
        },
        detectFfmpegFn: () => false,
    });

    assert.equal(cfg.serverUrl, 'https://cz-primary.cloudzillion.com');
    assert.equal(cfg.stationId, 'aaaaaaaa-1111-4111-8111-111111111111');
    assert.equal(cfg.stationKey, 'cz_live_cz_wins_key');
    assert.equal(cfg.fallbackPrinterIp, '192.168.10.10');
    assert.equal(cfg.fallbackPrinterPort, 9101);
    assert.equal(cfg.reconnectIntervalMs, 7500);
    assert.equal(cfg.heartbeatWatchdogMs, 65000);
    assert.equal(cfg.heartbeatIntervalMs, 25000);
    assert.equal(cfg.heartbeatUrl, '/api/v2/stations/heartbeat-cz');
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.printerTimeoutMs, 12000);
    assert.equal(cfg.mediaTimeoutMs, 90000);
    assert.equal(cfg.maxConcurrentMediaJobs, 4);
    assert.equal(cfg.networkPolicy.allowLoopbackTargets, false);
    assert.equal(cfg.networkPolicy.allowNonLanTargets, false);
    assert.equal(cfg.version, '9.1.0-cz');
});

test('empty or whitespace-only CZ_* values fall back cleanly to CLOUDZILLION_* aliases and defaults', () => {
    // 1. Whitespace-only CZ_* falls back to populated CLOUDZILLION_* alias
    const whitespacePrimary = {};
    for (const key of Object.keys(ALL_CZ_OVERRIDES)) {
        whitespacePrimary[key] = '   \t  ';
    }

    const fromAlias = loadConfig({
        env: {
            ...ALL_CLOUDZILLION_ALIASES,
            ...whitespacePrimary,
        },
        detectFfmpegFn: () => false,
    });

    assert.equal(fromAlias.serverUrl, 'https://alias.cloudzillion.com');
    assert.equal(fromAlias.stationId, 'bbbbbbbb-2222-4222-8222-222222222222');
    assert.equal(fromAlias.stationKey, 'cz_live_alias_key');
    assert.equal(fromAlias.fallbackPrinterIp, '192.168.20.20');
    assert.equal(fromAlias.fallbackPrinterPort, 9102);
    assert.equal(fromAlias.reconnectIntervalMs, 9000);
    assert.equal(fromAlias.heartbeatWatchdogMs, 55000);
    assert.equal(fromAlias.heartbeatIntervalMs, 20000);
    assert.equal(fromAlias.heartbeatUrl, '/api/v2/stations/heartbeat-alias');
    assert.equal(fromAlias.logLevel, 'warn');
    assert.equal(fromAlias.printerTimeoutMs, 15000);
    assert.equal(fromAlias.mediaTimeoutMs, 120000);
    assert.equal(fromAlias.maxConcurrentMediaJobs, 6);
    assert.equal(fromAlias.networkPolicy.allowLoopbackTargets, true);
    assert.equal(fromAlias.networkPolicy.allowNonLanTargets, true);
    assert.equal(fromAlias.version, '8.2.0-alias');

    // 2. Empty and whitespace-only on BOTH primary and alias fall back cleanly to defaults
    const bothBlank = {
        ...BASE_REQUIRED_CZ,
        CZ_SERVER_URL: '   ',
        CLOUDZILLION_SERVER_URL: '',
        CZ_PRINTER_IP: '',
        CLOUDZILLION_PRINTER_IP: '   ',
        CZ_PRINTER_PORT: '  ',
        CLOUDZILLION_PRINTER_PORT: '',
        CZ_RECONNECT_INTERVAL_MS: '   ',
        CLOUDZILLION_RECONNECT_INTERVAL_MS: '',
        CZ_HEARTBEAT_WATCHDOG_MS: '',
        CLOUDZILLION_HEARTBEAT_WATCHDOG_MS: '   ',
        CZ_HEARTBEAT_INTERVAL_MS: ' ',
        CLOUDZILLION_HEARTBEAT_INTERVAL_MS: '',
        CZ_HEARTBEAT_URL: '   ',
        CLOUDZILLION_HEARTBEAT_URL: '',
        CZ_LOG_LEVEL: '   ',
        CLOUDZILLION_LOG_LEVEL: '',
        CZ_PRINTER_TIMEOUT_MS: '',
        CLOUDZILLION_PRINTER_TIMEOUT_MS: '   ',
        CZ_MEDIA_TIMEOUT_MS: '   ',
        CLOUDZILLION_MEDIA_TIMEOUT_MS: '',
        CZ_MAX_CONCURRENT_MEDIA_JOBS: '',
        CLOUDZILLION_MAX_CONCURRENT_MEDIA_JOBS: '  ',
        CZ_ALLOW_LOOPBACK_TARGETS: '   ',
        CLOUDZILLION_ALLOW_LOOPBACK_TARGETS: '',
        CZ_ALLOW_NON_LAN_TARGETS: '',
        CLOUDZILLION_ALLOW_NON_LAN_TARGETS: '   ',
        CZ_RELAY_VERSION: '  ',
        CLOUDZILLION_RELAY_VERSION: '',
    };

    const fromDefaults = loadConfig({
        env: bothBlank,
        detectFfmpegFn: () => false,
    });

    assert.equal(fromDefaults.serverUrl, 'https://cloudzillion.com');
    assert.equal(fromDefaults.fallbackPrinterIp, undefined);
    assert.equal(fromDefaults.fallbackPrinterPort, undefined);
    assert.equal(fromDefaults.reconnectIntervalMs, 5000);
    assert.equal(fromDefaults.heartbeatWatchdogMs, 70000);
    assert.equal(fromDefaults.heartbeatIntervalMs, 30000);
    assert.equal(fromDefaults.heartbeatUrl, undefined);
    assert.equal(fromDefaults.logLevel, 'info');
    assert.equal(fromDefaults.printerTimeoutMs, 8000);
    assert.equal(fromDefaults.mediaTimeoutMs, 60000);
    assert.equal(fromDefaults.maxConcurrentMediaJobs, 2);
    assert.equal(fromDefaults.networkPolicy.allowLoopbackTargets, false);
    assert.equal(fromDefaults.networkPolicy.allowNonLanTargets, false);
    assert.equal(fromDefaults.version, PACKAGE_VERSION);
});

test('removed legacy unprefixed env names are ignored and loopback error references CZ_ALLOW_LOOPBACK_TARGETS', () => {
    // Exercise every removed spelling without maintaining a second list of config names.
    const unprefixed = Object.fromEntries(
        Object.entries(ALL_CZ_OVERRIDES).map(([key, value]) => [key.slice('CZ_'.length), value]),
    );
    const cfg = loadConfig({
        env: { ...unprefixed, ...BASE_REQUIRED_CZ },
        detectFfmpegFn: () => false,
    });

    assert.equal(cfg.stationId, BASE_REQUIRED_CZ.CZ_STATION_ID);
    assert.equal(cfg.stationKey, BASE_REQUIRED_CZ.CZ_STATION_KEY);
    assert.equal(cfg.version, PACKAGE_VERSION);
    assert.equal(cfg.reconnectIntervalMs, 5000);
    assert.equal(cfg.heartbeatWatchdogMs, 70000);
    assert.equal(cfg.heartbeatIntervalMs, 30000);
    assert.equal(cfg.heartbeatUrl, undefined);
    assert.equal(cfg.serverUrl, 'https://cloudzillion.com');
    assert.equal(cfg.fallbackPrinterIp, undefined);
    assert.equal(cfg.fallbackPrinterPort, undefined);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.printerTimeoutMs, 8000);
    assert.equal(cfg.mediaTimeoutMs, 60000);
    assert.equal(cfg.maxConcurrentMediaJobs, 2);
    assert.equal(cfg.networkPolicy.allowLoopbackTargets, false);
    assert.equal(cfg.networkPolicy.allowNonLanTargets, false);

    assert.equal(readEnv('CZ_SERVER_URL', 'CLOUDZILLION_SERVER_URL', { CZ_SERVER_URL: '  https://a.test  ' }), 'https://a.test');

    const loopbackCheck = validateLanHost('127.0.0.1', { allowLoopbackTargets: false, allowNonLanTargets: false });
    assert.equal(loopbackCheck.valid, false);
    assert.ok(loopbackCheck.error.includes('CZ_ALLOW_LOOPBACK_TARGETS=true'));
});
