#!/usr/bin/env node
// src/index.ts
import { loadConfig } from './config.js';
import { logger } from './logger.js';
import { startRelayStream } from './sse.js';

const config = loadConfig();

const printerMode = config.fallbackPrinterIp
    ? `Dynamic (fallback: ${config.fallbackPrinterIp}${config.fallbackPrinterPort ? `:${config.fallbackPrinterPort}` : ':9100'})`
    : 'Dynamic (managed by Cloudzillion dashboard)';

console.log('==========================================================');
console.log('     Cloudzillion Hardware Relay (cloudzillion-relay)     ');
console.log('==========================================================');
console.log(`[Cloudzillion-Relay] Version:      v${config.version}`);
console.log(`[Cloudzillion-Relay] Platform:     ${config.platform}/${config.arch}`);
console.log(`[Cloudzillion-Relay] Backend API:  ${config.serverUrl}`);
console.log(`[Cloudzillion-Relay] Station ID:   ${config.stationId}`);
console.log(`[Cloudzillion-Relay] Printers:     ${printerMode}`);
console.log(`[Cloudzillion-Relay] Capabilities: ${config.capabilities.join(', ')}`);
console.log(`[Cloudzillion-Relay] ffmpeg:       ${config.hasFfmpeg ? 'available' : 'not found (camera.clip disabled)'}`);
console.log(`[Cloudzillion-Relay] Log Level:    ${config.logLevel}`);
console.log('==========================================================');

const stopStream = startRelayStream(config);

function handleShutdown(signal: string): void {
    logger.info(`Received ${signal}. Shutting down cleanly...`);
    stopStream();
    process.exit(0);
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled rejection: ${String(reason)}`);
});
