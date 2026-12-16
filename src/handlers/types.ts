// src/handlers/types.ts
import type { AckPayload } from '../ack.js';
import type { RelayConfig } from '../config.js';
import type { PrinterQueueManager } from '../printer.js';
import type { PrinterRegistry } from '../registry.js';

export type RelayJobContext = {
    config: RelayConfig;
    registry: PrinterRegistry;
    printerQueue: PrinterQueueManager;
    mediaQueue: BoundedAsyncQueue;
    runFfmpeg?: (args: string[], timeoutMs: number) => Promise<void>;
};

export type JobEventType =
    | 'PRINT_JOB'
    | 'TEST_PRINT'
    | 'RECEIPT_JOB'
    | 'TAG_JOB'
    | 'TAG_ZPL'
    | 'CAMERA_SNAPSHOT'
    | 'CAMERA_CLIP'
    | 'LOCAL_FETCH'
    | 'LAN_PROBE';

export type CapabilityHandler = (
    eventType: JobEventType,
    data: Record<string, unknown>,
    ctx: RelayJobContext,
) => Promise<AckPayload>;

/**
 * Bounded concurrency worker queue used to isolate heavy media/camera jobs
 * from latency-sensitive printing.
 */
export class BoundedAsyncQueue {
    private readonly maxConcurrency: number;
    private running = 0;
    private readonly pending: Array<() => void> = [];

    constructor(maxConcurrency = 2) {
        this.maxConcurrency = Math.max(1, maxConcurrency);
    }

    enqueue<T>(task: () => Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const run = () => {
                this.running++;
                task()
                    .then(resolve, reject)
                    .finally(() => {
                        this.running--;
                        const next = this.pending.shift();
                        if (next) next();
                    });
            };

            if (this.running < this.maxConcurrency) {
                run();
            } else {
                this.pending.push(run);
            }
        });
    }

    stats(): { running: number; queued: number; maxConcurrency: number } {
        return {
            running: this.running,
            queued: this.pending.length,
            maxConcurrency: this.maxConcurrency,
        };
    }
}
