// src/dedupe.ts
import type { AckPayload } from './ack.js';

export const DEFAULT_DEDUPE_MAX_ENTRIES = 500;
export const DEFAULT_DEDUPE_TTL_MS = 15 * 60 * 1000; // 15 minutes

export type DedupeLookupResult<T = AckPayload> =
    | { status: 'new' }
    | { status: 'in_flight' }
    | { status: 'completed'; ack?: T };

type DedupeEntry<T> = {
    status: 'in_flight' | 'completed';
    updatedAt: number;
    ack?: T;
};

function cleanToken(value: unknown): string | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
    }
    return undefined;
}

/**
 * Builds an attempt-scoped deduplication key:
 *   `${jobId}:${attemptKey}` (falling back to `${jobId}:${dispatchedAt ?? retryCount ?? 'initial'}`).
 * Returns undefined when no `jobId` is present on the job payload.
 */
export function buildAttemptDedupeKey(data: Record<string, unknown>): string | undefined {
    const jobId = cleanToken(data.jobId);
    if (!jobId) return undefined;

    const attempt =
        cleanToken(data.attemptKey) ??
        cleanToken(data.attempt_key) ??
        cleanToken(data.dispatchedAt) ??
        cleanToken(data.dispatched_at) ??
        cleanToken(data.retryCount) ??
        cleanToken(data.retry_count) ??
        'initial';

    return `${jobId}:${attempt}`;
}

/**
 * Bounded LRU + TTL cache keyed by `${jobId}:${attemptKey}` that prevents duplicate physical
 * execution on lost-ACK redeliveries while allowing manual retries with a new `attemptKey`,
 * and caches terminal ACK payloads for immediate lost-ACK replay.
 */
export class JobDeduplicator<T = AckPayload> {
    private readonly maxEntries: number;
    private readonly ttlMs: number;
    private readonly entries = new Map<string, DedupeEntry<T>>();

    constructor(maxEntries = DEFAULT_DEDUPE_MAX_ENTRIES, ttlMs = DEFAULT_DEDUPE_TTL_MS) {
        this.maxEntries = Math.max(1, maxEntries);
        this.ttlMs = Math.max(1, ttlMs);
    }

    private pruneExpired(now: number): void {
        for (const [key, entry] of this.entries) {
            if (now - entry.updatedAt > this.ttlMs) {
                this.entries.delete(key);
            }
        }
    }

    private touch(key: string, entry: DedupeEntry<T>): void {
        this.entries.delete(key);
        this.entries.set(key, entry);
        while (this.entries.size > this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) break;
            this.entries.delete(oldestKey);
        }
    }

    check(key?: string, now = Date.now()): DedupeLookupResult<T> {
        if (!key || !key.trim()) {
            return { status: 'new' };
        }
        const normalized = key.trim();
        const entry = this.entries.get(normalized);
        if (!entry) {
            return { status: 'new' };
        }
        if (now - entry.updatedAt > this.ttlMs) {
            this.entries.delete(normalized);
            return { status: 'new' };
        }
        // Refresh LRU recency without extending TTL window artificially
        this.entries.delete(normalized);
        this.entries.set(normalized, entry);
        if (entry.status === 'completed') {
            return { status: 'completed', ack: entry.ack };
        }
        return { status: 'in_flight' };
    }

    markInFlight(key?: string, now = Date.now()): void {
        if (!key || !key.trim()) return;
        this.pruneExpired(now);
        this.touch(key.trim(), { status: 'in_flight', updatedAt: now });
    }

    recordCompletedAck(key: string | undefined, ack: T, now = Date.now()): void {
        if (!key || !key.trim()) return;
        this.pruneExpired(now);
        this.touch(key.trim(), { status: 'completed', updatedAt: now, ack });
    }

    release(key?: string): void {
        if (!key || !key.trim()) return;
        this.entries.delete(key.trim());
    }

    /**
     * Backwards-compatible boolean helper.
     */
    isDuplicateAndRecord(key?: string, now = Date.now()): boolean {
        if (!key || !key.trim()) return false;
        const found = this.check(key, now);
        if (found.status !== 'new') {
            return true;
        }
        this.markInFlight(key, now);
        return false;
    }

    has(key?: string, now = Date.now()): boolean {
        return this.check(key, now).status !== 'new';
    }

    size(now = Date.now()): number {
        this.pruneExpired(now);
        return this.entries.size;
    }

    clear(): void {
        this.entries.clear();
    }
}
