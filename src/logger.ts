// src/logger.ts
import { redactTextCredentials } from './network.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
};

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
    currentLevel = level;
}

export function getLogLevel(): LogLevel {
    return currentLevel;
}

export function parseLogLevel(raw?: string): LogLevel {
    const normalized = (raw || 'info').trim().toLowerCase();
    if (normalized === 'debug' || normalized === 'info' || normalized === 'warn' || normalized === 'error') {
        return normalized;
    }
    return 'info';
}

export function getTimestamp(): string {
    const now = new Date();
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export function clearLiveStatus(): void {
    if (process.stdout.isTTY) {
        process.stdout.write('\r\x1b[K');
    }
}

function emit(level: LogLevel, message: string): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[currentLevel]) {
        return;
    }
    clearLiveStatus();
    const safeMessage = redactTextCredentials(message);
    const prefix = level === 'info' ? '' : `[${level.toUpperCase()}] `;
    const line = `[${getTimestamp()}] [Cloudzillion-Relay] ${prefix}${safeMessage}`;
    if (level === 'error') {
        console.error(line);
    } else if (level === 'warn') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

export const logger = {
    debug: (message: string) => emit('debug', message),
    info: (message: string) => emit('info', message),
    warn: (message: string) => emit('warn', message),
    error: (message: string) => emit('error', message),
};
