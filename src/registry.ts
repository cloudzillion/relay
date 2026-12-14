// src/registry.ts
import { DEFAULT_RAW_PORT } from './printer.js';
import { normalizeProtocol, type PrinterProtocol } from './protocols.js';

export type PrinterProfile = {
    printerId?: string;
    name?: string;
    lane?: string;
    host: string;
    port: number;
    protocol: PrinterProtocol;
    isDefault?: boolean;
};

export type ResolvedPrinterTarget = {
    host: string;
    port: number;
    protocol: PrinterProtocol;
    printerId?: string;
    lane?: string;
    printerName?: string;
    source: 'job' | 'registry_id' | 'registry_lane' | 'registry_default' | 'env_fallback';
};

export type RawPrinterInput = {
    id?: string;
    printerId?: string;
    name?: string;
    label?: string;
    lane?: string;
    role?: string;
    type?: string;
    host?: string;
    ip?: string;
    printerIp?: string;
    ipAddress?: string;
    port?: number | string;
    printerPort?: number | string;
    protocol?: string;
    driver?: string;
    emulation?: string;
    isDefault?: boolean;
    default?: boolean;
};

export type StationConfigPayload = {
    printers?: RawPrinterInput[] | Record<string, RawPrinterInput>;
    printer?: RawPrinterInput;
    printerIp?: string;
    host?: string;
    ip?: string;
    printerPort?: number | string;
    port?: number | string;
    protocol?: string;
    driver?: string;
    defaultPrinterId?: string;
};

export type JobTargetHints = {
    printerId?: string;
    lane?: string;
    role?: string;
    printerIp?: string;
    host?: string;
    ip?: string;
    printerPort?: number | string;
    port?: number | string;
    protocol?: string;
    driver?: string;
    printer?: RawPrinterInput;
};

function parsePortValue(raw: unknown, fallback = DEFAULT_RAW_PORT): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (Number.isInteger(num) && num >= 1 && num <= 65535) {
        return num;
    }
    return fallback;
}

function normalizeLane(raw?: string): string | undefined {
    if (!raw || typeof raw !== 'string') return undefined;
    const cleaned = raw.trim().toLowerCase();
    return cleaned.length > 0 ? cleaned : undefined;
}

function parsePrinterInput(input: RawPrinterInput, fallbackKey?: string): PrinterProfile | null {
    const rawHost = (input.host || input.printerIp || input.ip || input.ipAddress || '').trim();
    if (!rawHost) return null;

    // Support "host:port" shorthand if provided inside host/printerIp
    let host = rawHost;
    let parsedPortFromHost: number | undefined;
    const colonIdx = rawHost.lastIndexOf(':');
    if (colonIdx > 0 && !rawHost.includes(']') && rawHost.indexOf(':') === colonIdx) {
        const candidateHost = rawHost.slice(0, colonIdx).trim();
        const candidatePort = Number(rawHost.slice(colonIdx + 1).trim());
        if (candidateHost && Number.isInteger(candidatePort) && candidatePort >= 1 && candidatePort <= 65535) {
            host = candidateHost;
            parsedPortFromHost = candidatePort;
        }
    }

    const explicitPort = input.port ?? input.printerPort;
    const port =
        explicitPort !== undefined && explicitPort !== null && explicitPort !== ''
            ? parsePortValue(explicitPort, parsedPortFromHost ?? DEFAULT_RAW_PORT)
            : (parsedPortFromHost ?? DEFAULT_RAW_PORT);

    const printerId = (input.printerId || input.id || '').trim() || undefined;
    const lane = normalizeLane(input.lane || input.role || input.type || fallbackKey);
    const name = (input.name || input.label || '').trim() || undefined;
    const protocol = normalizeProtocol(input.protocol || input.driver || input.emulation, 'escpos');

    return {
        printerId,
        name,
        lane,
        host,
        port,
        protocol,
        isDefault: Boolean(input.isDefault || input.default),
    };
}

/**
 * Live in-memory station printer registry updated dynamically via SSE config events.
 * Resolves printer targets with strict precedence:
 *   1. Explicit per-job host/port/protocol
 *   2. Live station printer registry (by printerId -> lane/role -> default)
 *   3. Optional startup env fallback (PRINTER_IP / PRINTER_PORT)
 */
export class PrinterRegistry {
    private byId = new Map<string, PrinterProfile>();
    private byLane = new Map<string, PrinterProfile>();
    private allPrinters: PrinterProfile[] = [];
    private defaultPrinter?: PrinterProfile;
    private readonly fallbackHost?: string;
    private readonly fallbackPort?: number;

    constructor(fallbackHost?: string, fallbackPort?: number) {
        this.fallbackHost = fallbackHost?.trim() || undefined;
        this.fallbackPort = fallbackPort;
    }

    /**
     * Applies a full or partial station configuration snapshot pushed over the SSE stream.
     * Returns the resulting active printer list for logging.
     */
    applyConfigUpdate(payload: StationConfigPayload): PrinterProfile[] {
        const nextList: PrinterProfile[] = [];
        let hasPrinterList = false;

        if (Array.isArray(payload.printers)) {
            hasPrinterList = true;
            for (const entry of payload.printers) {
                const parsed = parsePrinterInput(entry);
                if (parsed) nextList.push(parsed);
            }
        } else if (payload.printers && typeof payload.printers === 'object') {
            hasPrinterList = true;
            for (const [key, entry] of Object.entries(payload.printers)) {
                if (entry && typeof entry === 'object') {
                    const parsed = parsePrinterInput(entry, key);
                    if (parsed) nextList.push(parsed);
                }
            }
        }

        if (payload.printer && typeof payload.printer === 'object') {
            const single = parsePrinterInput(payload.printer);
            if (single) {
                nextList.push(single);
            }
        }

        const topHost = (payload.printerIp || payload.host || payload.ip || '').trim();
        if (topHost) {
            const topProfile = parsePrinterInput({
                host: topHost,
                port: payload.printerPort ?? payload.port,
                protocol: payload.protocol || payload.driver,
                isDefault: true,
            });
            if (topProfile) {
                // Only add if not already represented with the exact same host:port
                const exists = nextList.some((p) => p.host === topProfile.host && p.port === topProfile.port);
                if (!exists) {
                    nextList.push(topProfile);
                }
            }
        }

        // Only replace registry if this config event actually contained printer definitions
        if (!hasPrinterList && nextList.length === 0) {
            return this.listPrinters();
        }

        this.byId.clear();
        this.byLane.clear();
        this.allPrinters = nextList;
        this.defaultPrinter = undefined;

        for (const p of nextList) {
            if (p.printerId) {
                this.byId.set(p.printerId, p);
            }
            if (p.lane) {
                this.byLane.set(p.lane, p);
            }
            if (p.isDefault && !this.defaultPrinter) {
                this.defaultPrinter = p;
            }
        }

        if (payload.defaultPrinterId && this.byId.has(payload.defaultPrinterId)) {
            this.defaultPrinter = this.byId.get(payload.defaultPrinterId);
        }

        if (!this.defaultPrinter && nextList.length > 0) {
            this.defaultPrinter = nextList[0];
        }

        return this.listPrinters();
    }

    listPrinters(): PrinterProfile[] {
        return [...this.allPrinters];
    }

    /**
     * Resolves the target printer host, port, and protocol for a print job.
     * Returns null if no target IP is provided in the job, live registry, or optional env fallback.
     */
    resolveTarget(hints: JobTargetHints, defaultLane?: string): ResolvedPrinterTarget | null {
        const requestedId = (hints.printerId || hints.printer?.printerId || hints.printer?.id || '').trim() || undefined;
        const requestedLane = normalizeLane(
            hints.lane || hints.role || hints.printer?.lane || hints.printer?.role || defaultLane,
        );
        const requestedProtocolRaw =
            hints.protocol || hints.driver || hints.printer?.protocol || hints.printer?.driver || hints.printer?.emulation;

        // 1. Explicit per-job host/port/protocol (highest priority)
        const jobHostRaw = (
            hints.printerIp ||
            hints.host ||
            hints.ip ||
            hints.printer?.printerIp ||
            hints.printer?.host ||
            hints.printer?.ip ||
            hints.printer?.ipAddress ||
            ''
        ).trim();

        if (jobHostRaw) {
            const parsedJobTarget = parsePrinterInput({
                host: jobHostRaw,
                port: hints.printerPort ?? hints.port ?? hints.printer?.printerPort ?? hints.printer?.port,
                protocol: requestedProtocolRaw,
                printerId: requestedId,
                lane: requestedLane,
                name: hints.printer?.name || hints.printer?.label,
            });

            if (parsedJobTarget) {
                // Enrich missing protocol from registry if printerId/lane matches
                const registryMatch =
                    (requestedId ? this.byId.get(requestedId) : undefined) ||
                    (requestedLane ? this.byLane.get(requestedLane) : undefined);

                return {
                    host: parsedJobTarget.host,
                    port: parsedJobTarget.port,
                    protocol: requestedProtocolRaw
                        ? normalizeProtocol(requestedProtocolRaw, 'escpos')
                        : (registryMatch?.protocol ?? 'escpos'),
                    printerId: parsedJobTarget.printerId ?? registryMatch?.printerId,
                    lane: parsedJobTarget.lane ?? registryMatch?.lane,
                    printerName: parsedJobTarget.name ?? registryMatch?.name,
                    source: 'job',
                };
            }
        }

        // 2a. Live station printer registry lookup by printerId
        if (requestedId && this.byId.has(requestedId)) {
            const p = this.byId.get(requestedId)!;
            return {
                host: p.host,
                port: parsePortValue(hints.printerPort ?? hints.port, p.port),
                protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, p.protocol) : p.protocol,
                printerId: p.printerId,
                lane: requestedLane ?? p.lane,
                printerName: p.name,
                source: 'registry_id',
            };
        }

        // 2b. Live station printer registry lookup by lane/role (e.g. receipt, tag)
        if (requestedLane && this.byLane.has(requestedLane)) {
            const p = this.byLane.get(requestedLane)!;
            return {
                host: p.host,
                port: parsePortValue(hints.printerPort ?? hints.port, p.port),
                protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, p.protocol) : p.protocol,
                printerId: p.printerId,
                lane: p.lane,
                printerName: p.name,
                source: 'registry_lane',
            };
        }

        // 2c. Live station default printer
        if (this.defaultPrinter) {
            const p = this.defaultPrinter;
            return {
                host: p.host,
                port: parsePortValue(hints.printerPort ?? hints.port, p.port),
                protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, p.protocol) : p.protocol,
                printerId: p.printerId,
                lane: requestedLane ?? p.lane,
                printerName: p.name,
                source: 'registry_default',
            };
        }

        // 3. Optional startup env fallback (PRINTER_IP / PRINTER_PORT)
        if (this.fallbackHost) {
            const fallbackParsed = parsePrinterInput({
                host: this.fallbackHost,
                port: hints.printerPort ?? hints.port ?? this.fallbackPort ?? DEFAULT_RAW_PORT,
                protocol: requestedProtocolRaw,
            });
            if (fallbackParsed) {
                return {
                    host: fallbackParsed.host,
                    port: fallbackParsed.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, 'escpos') : 'escpos',
                    printerId: requestedId,
                    lane: requestedLane,
                    source: 'env_fallback',
                };
            }
        }

        return null;
    }
}
