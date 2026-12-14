// src/dedupe.ts

/**
 * Bounded LRU cache of recently handled job IDs to prevent duplicate execution
 * if the SSE stream reconnects and replays an already-processed job.
 */
export class JobDeduplicator {
    private readonly maxEntries: number;
    private readonly seen = new Map<string, number>();

    constructor(maxEntries = 500) {
        this.maxEntries = Math.max(1, maxEntries);
    }

    /**
     * Checks whether the jobId has already been accepted/completed.
     * If not seen, records it and returns false. If already present, refreshes LRU order and returns true.
     */
    isDuplicateAndRecord(jobId?: string): boolean {
        if (!jobId || !jobId.trim()) {
            return false;
        }
        const key = jobId.trim();
        if (this.seen.has(key)) {
            const ts = this.seen.get(key)!;
            this.seen.delete(key);
            this.seen.set(key, ts);
            return true;
        }

        this.seen.set(key, Date.now());
        if (this.seen.size > this.maxEntries) {
            const oldestKey = this.seen.keys().next().value;
            if (oldestKey !== undefined) {
                this.seen.delete(oldestKey);
            }
        }
        return false;
    }

    has(jobId?: string): boolean {
        if (!jobId || !jobId.trim()) return false;
        return this.seen.has(jobId.trim());
    }

    size(): number {
        return this.seen.size;
    }

    clear(): void {
        this.seen.clear();
    }
}
