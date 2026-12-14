// src/printer.ts
import net from 'net';
import { extractErrorCode } from './network.js';

export type PrintJobResult = {
    success: boolean;
    host: string;
    port: number;
    bytesSent: number;
    latencyMs: number;
    errorCode?: string;
    error?: string;
};

// Standard RAW JetDirect port used by Epson TM-U220B, Star TSP100IV, and Zebra network cards
export const DEFAULT_RAW_PORT = 9100;

/**
 * Spools raw bytes over TCP to a local network printer.
 * Preserves exact binary bytes (using Buffer or latin1), waits for the write buffer
 * and FIN ('finish') before closing, and reports structured timing and error codes.
 */
export function spoolRawBytes(
    printerHost: string,
    printerPort?: number,
    payload?: string | Buffer,
    timeoutMs = 8000,
): Promise<PrintJobResult> {
    const startMs = Date.now();
    const targetPort =
        printerPort !== undefined && Number.isInteger(printerPort) && printerPort >= 1 && printerPort <= 65535
            ? printerPort
            : DEFAULT_RAW_PORT;

    return new Promise((resolve) => {
        if (!payload || payload.length === 0) {
            resolve({
                success: false,
                host: printerHost,
                port: targetPort,
                bytesSent: 0,
                latencyMs: Date.now() - startMs,
                errorCode: 'EMPTY_PAYLOAD',
                error: 'Empty print payload received.',
            });
            return;
        }

        const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'latin1');
        const socket = new net.Socket();
        let resolved = false;
        let finishedCleanly = false;

        const complete = (result: PrintJobResult) => {
            if (resolved) return;
            resolved = true;
            socket.removeAllListeners('error');
            socket.removeAllListeners('timeout');
            socket.removeAllListeners('close');
            socket.removeAllListeners('finish');

            if (finishedCleanly) {
                // Allow graceful FIN handshake to finish without triggering a premature TCP RST
                const cleanupTimer = setTimeout(() => {
                    if (!socket.destroyed) {
                        socket.destroy();
                    }
                }, 500);
                cleanupTimer.unref();
                socket.once('close', () => clearTimeout(cleanupTimer));
                socket.on('error', () => {
                    // Ignore late teardown errors after payload was already flushed cleanly
                });
            } else if (!socket.destroyed) {
                socket.destroy();
            }

            resolve(result);
        };

        socket.setTimeout(timeoutMs);

        socket.once('finish', () => {
            finishedCleanly = true;
            complete({
                success: true,
                host: printerHost,
                port: targetPort,
                bytesSent: buffer.length,
                latencyMs: Date.now() - startMs,
            });
        });

        socket.connect(targetPort, printerHost, () => {
            socket.write(buffer, (writeErr) => {
                if (writeErr) {
                    const errorCode = extractErrorCode(writeErr, 'WRITE_ERROR');
                    complete({
                        success: false,
                        host: printerHost,
                        port: targetPort,
                        bytesSent: 0,
                        latencyMs: Date.now() - startMs,
                        errorCode,
                        error: `Failed writing ${buffer.length} bytes to ${printerHost}:${targetPort} (${errorCode}): ${writeErr.message}`,
                    });
                    return;
                }
                socket.end();
            });
        });

        socket.on('error', (err: NodeJS.ErrnoException) => {
            const errorCode = extractErrorCode(err, 'SOCKET_ERROR');
            complete({
                success: false,
                host: printerHost,
                port: targetPort,
                bytesSent: 0,
                latencyMs: Date.now() - startMs,
                errorCode,
                error: `Failed to connect to printer at ${printerHost}:${targetPort} (${errorCode}) - ${err.message}`,
            });
        });

        socket.on('timeout', () => {
            complete({
                success: false,
                host: printerHost,
                port: targetPort,
                bytesSent: 0,
                latencyMs: Date.now() - startMs,
                errorCode: 'ETIMEDOUT',
                error: `Connection to printer at ${printerHost}:${targetPort} timed out after ${timeoutMs}ms (ETIMEDOUT).`,
            });
        });

        socket.on('close', (hadError) => {
            if (!resolved && hadError) {
                complete({
                    success: false,
                    host: printerHost,
                    port: targetPort,
                    bytesSent: 0,
                    latencyMs: Date.now() - startMs,
                    errorCode: 'ECONNRESET',
                    error: `Printer connection to ${printerHost}:${targetPort} closed prematurely due to transmission error.`,
                });
            }
        });
    });
}

/**
 * Serializes jobs per `host:port` target using independent FIFO queues so concurrent jobs
 * to the same printer never collide on port 9100, while jobs targeting different printers
 * execute concurrently with zero cross-talk.
 */
export class PrinterQueueManager {
    private readonly chains = new Map<string, Promise<unknown>>();

    enqueue<T>(targetKey: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(targetKey) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(task);

        const tracked = run.finally(() => {
            if (this.chains.get(targetKey) === tracked) {
                this.chains.delete(targetKey);
            }
        });

        this.chains.set(targetKey, tracked);
        return run;
    }

    activeTargetCount(): number {
        return this.chains.size;
    }
}
