// src/registry.ts
import { DEFAULT_RAW_PORT } from './printer.js';
import { normalizeProtocol, type PrinterProtocol } from './protocols.js';

export type PrinterProfile = {
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    deviceId?: string;
    name?: string;
    lane?: string;
    lanes: string[];
    host: string;
    port: number;
    protocol: PrinterProtocol;
    impactMode?: boolean;
    columns?: number;
    isDefault?: boolean;
};

export type ResolvedPrinterTarget = {
    host: string;
    port: number;
    protocol: PrinterProtocol;
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    lane?: string;
    printerName?: string;
    impactMode?: boolean;
    columns?: number;
    source: 'job' | 'registry_id' | 'registry_lane' | 'registry_default' | 'env_fallback';
};

export type RawPrinterInput = {
    id?: string;
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    deviceId?: string;
    name?: string;
    label?: string;
    lane?: string;
    lanes?: string[];
    role?: string;
    roles?: string[];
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
    impactMode?: boolean;
    columns?: number | string;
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
    heartbeatUrl?: string;
    heartbeatIntervalMs?: number;
};

export type JobTargetHints = {
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    deviceId?: string;
    lane?: string;
    role?: string;
    printerIp?: string;
    host?: string;
    ip?: string;
    printerPort?: number | string;
    port?: number | string;
    protocol?: string;
    driver?: string;
    impactMode?: boolean;
    columns?: number | string;
    isStandalone?: boolean;
    stationId?: string | null;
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

function parseOptionalColumns(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (Number.isInteger(num) && num >= 16 && num <= 132) {
        return num;
    }
    return undefined;
}

function normalizeLane(raw?: string): string | undefined {
    if (!raw || typeof raw !== 'string') return undefined;
    const cleaned = raw.trim().toLowerCase();
    return cleaned.length > 0 ? cleaned : undefined;
}

function cleanId(raw?: string): string | undefined {
    if (!raw || typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function collectLanes(input: RawPrinterInput, fallbackKey?: string): string[] {
    const set = new Set<string>();
    const add = (val?: string) => {
        const normalized = normalizeLane(val);
        if (normalized) set.add(normalized);
    };

    if (Array.isArray(input.lanes)) {
        for (const l of input.lanes) add(l);
    }
    if (Array.isArray(input.roles)) {
        for (const r of input.roles) add(r);
    }
    add(input.lane);
    add(input.role);
    add(input.type);
    if (set.size === 0 && fallbackKey) {
        add(fallbackKey);
    }

    return [...set];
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

    const hardwareDeviceId = cleanId(input.hardwareDeviceId);
    const targetDeviceId = cleanId(input.targetDeviceId);
    const deviceId = cleanId(input.deviceId);
    const printerId = cleanId(input.printerId || input.id || hardwareDeviceId || targetDeviceId || deviceId);
    const lanes = collectLanes(input, fallbackKey);
    const lane = lanes[0];
    const name = cleanId(input.name || input.label);
    const protocol = normalizeProtocol(input.protocol || input.driver || input.emulation, 'escpos');
    const impactMode = typeof input.impactMode === 'boolean' ? input.impactMode : undefined;
    const columns = parseOptionalColumns(input.columns);

    return {
        printerId,
        hardwareDeviceId: hardwareDeviceId ?? deviceId,
        targetDeviceId,
        deviceId,
        name,
        lane,
        lanes,
        host,
        port,
        protocol,
        impactMode,
        columns,
        isDefault: Boolean(input.isDefault || input.default),
    };
}

function getProfileIds(profile: PrinterProfile): string[] {
    const ids = new Set<string>();
    if (profile.printerId) ids.add(profile.printerId);
    if (profile.hardwareDeviceId) ids.add(profile.hardwareDeviceId);
    if (profile.targetDeviceId) ids.add(profile.targetDeviceId);
    if (profile.deviceId) ids.add(profile.deviceId);
    return [...ids];
}

/**
 * Live in-memory station printer registry updated dynamically via SSE config events.
 *
 * Resolution rules (B02-R1):
 * - Once an authoritative `STATION_CONFIG` / `CONFIG_UPDATE` snapshot has been loaded
 *   (`hasAuthoritativeConfig === true`) and the job is NOT explicitly standalone (`isStandalone !== true`):
 *   - Every explicitly supplied identifier (`printerId`, `hardwareDeviceId`, `targetDeviceId`, `deviceId`)
 *     MUST exist in the registry AND resolve to the same registered device; otherwise fail closed (`null`).
 *   - If a `lane` is requested, the resolved device MUST actually map to that lane in the registry;
 *     otherwise fail closed (`null`) — even when a stale `printerIp` / `host` is present on the job.
 *   - Always dispatch to the authoritative registry `host` and `port` (never the job's stale `printerIp` / `port`).
 * - Direct job-supplied `printerIp` / `host` routing is permitted ONLY when `isStandalone === true`
 *   or before any authoritative station config snapshot has been received (`hasAuthoritativeConfig === false`).
 */
export class PrinterRegistry {
    private byId = new Map<string, PrinterProfile[]>();
    private byLane = new Map<string, PrinterProfile>();
    private allPrinters: PrinterProfile[] = [];
    private defaultPrinter?: PrinterProfile;
    private hasAuthoritativeConfig = false;
    private readonly fallbackHost?: string;
    private readonly fallbackPort?: number;

    constructor(fallbackHost?: string, fallbackPort?: number) {
        this.fallbackHost = fallbackHost?.trim() || undefined;
        this.fallbackPort = fallbackPort;
    }

    hasAuthoritativeSnapshot(): boolean {
        return this.hasAuthoritativeConfig;
    }

    /**
     * Applies a full or partial station configuration snapshot pushed over the SSE stream.
     * Reconciles both added and removed printers atomically and supports multi-lane devices.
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

        this.hasAuthoritativeConfig = true;
        this.byId.clear();
        this.byLane.clear();
        this.allPrinters = nextList;
        this.defaultPrinter = undefined;

        for (const p of nextList) {
            for (const id of getProfileIds(p)) {
                const existing = this.byId.get(id);
                if (existing) {
                    if (!existing.includes(p)) {
                        existing.push(p);
                    }
                } else {
                    this.byId.set(id, [p]);
                }
            }
            for (const lane of p.lanes) {
                this.byLane.set(lane, p);
            }
            if (p.isDefault && !this.defaultPrinter) {
                this.defaultPrinter = p;
            }
        }

        if (payload.defaultPrinterId) {
            const defaultMatches = this.byId.get(payload.defaultPrinterId);
            if (defaultMatches && defaultMatches.length > 0) {
                this.defaultPrinter = defaultMatches[0];
            }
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
     * Resolves every explicitly supplied identifier and ensures ALL supplied IDs exist
     * and intersect on at least one common registered device profile.
     */
    private resolveCommonProfilesByIds(suppliedIds: string[]): PrinterProfile[] | null {
        if (suppliedIds.length === 0) return [];

        let intersection: PrinterProfile[] | null = null;
        for (const id of suppliedIds) {
            const matches = this.byId.get(id);
            if (!matches || matches.length === 0) {
                return null;
            }
            if (intersection === null) {
                intersection = [...matches];
            } else {
                const matchSet = new Set(matches);
                intersection = intersection.filter((profile) => matchSet.has(profile));
                if (intersection.length === 0) {
                    return null;
                }
            }
        }

        return intersection;
    }

    /**
     * Resolves the target printer host, port, and protocol for a print job.
     */
    resolveTarget(hints: JobTargetHints, defaultLane?: string): ResolvedPrinterTarget | null {
        const requestedPrinterId = cleanId(hints.printerId || hints.printer?.printerId || hints.printer?.id);
        const requestedHardwareDeviceId = cleanId(hints.hardwareDeviceId || hints.printer?.hardwareDeviceId);
        const requestedTargetDeviceId = cleanId(hints.targetDeviceId || hints.printer?.targetDeviceId);
        const requestedDeviceId = cleanId(hints.deviceId || hints.printer?.deviceId);

        // Collect every top-level and nested legacy selector independently so contradictory
        // or removed IDs always fail closed (PRINTER_NOT_FOUND).
        const lookupIds = Array.from(
            new Set(
                [
                    cleanId(hints.printerId),
                    cleanId(hints.hardwareDeviceId),
                    cleanId(hints.targetDeviceId),
                    cleanId(hints.deviceId),
                    cleanId(hints.printer?.printerId),
                    cleanId(hints.printer?.id),
                    cleanId(hints.printer?.hardwareDeviceId),
                    cleanId(hints.printer?.targetDeviceId),
                    cleanId(hints.printer?.deviceId),
                ].filter((v): v is string => Boolean(v)),
            ),
        );

        const requestedLane = normalizeLane(
            hints.lane || hints.role || hints.printer?.lane || hints.printer?.role || defaultLane,
        );
        const requestedProtocolRaw =
            hints.protocol || hints.driver || hints.printer?.protocol || hints.printer?.driver || hints.printer?.emulation;
        const requestedImpactMode =
            typeof hints.impactMode === 'boolean'
                ? hints.impactMode
                : typeof hints.printer?.impactMode === 'boolean'
                  ? hints.printer.impactMode
                  : undefined;
        const requestedColumns = parseOptionalColumns(hints.columns ?? hints.printer?.columns);

        // Authoritative station mode (B02-R1):
        // Active whenever a STATION_CONFIG / CONFIG_UPDATE snapshot has been received AND the job
        // is NOT explicitly flagged standalone (`isStandalone: true`).
        if (this.hasAuthoritativeConfig && hints.isStandalone !== true) {
            if (lookupIds.length > 0) {
                const commonProfiles = this.resolveCommonProfilesByIds(lookupIds);
                if (!commonProfiles || commonProfiles.length === 0) {
                    return null;
                }

                let matched: PrinterProfile | undefined;
                if (requestedLane) {
                    matched = commonProfiles.find((p) => p.lanes.includes(requestedLane));
                    if (!matched) {
                        return null;
                    }
                } else {
                    matched = commonProfiles[0];
                }

                return {
                    host: matched.host,
                    port: matched.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, matched.protocol) : matched.protocol,
                    printerId: matched.printerId ?? requestedPrinterId,
                    hardwareDeviceId: matched.hardwareDeviceId ?? requestedHardwareDeviceId ?? requestedDeviceId,
                    targetDeviceId: requestedTargetDeviceId ?? matched.targetDeviceId,
                    lane: requestedLane ?? matched.lane,
                    printerName: matched.name,
                    impactMode: requestedImpactMode ?? matched.impactMode,
                    columns: requestedColumns ?? matched.columns,
                    source: 'registry_id',
                };
            }

            if (requestedLane) {
                const matched = this.byLane.get(requestedLane);
                if (!matched) {
                    return null;
                }
                return {
                    host: matched.host,
                    port: matched.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, matched.protocol) : matched.protocol,
                    printerId: matched.printerId,
                    hardwareDeviceId: matched.hardwareDeviceId,
                    targetDeviceId: matched.targetDeviceId,
                    lane: requestedLane,
                    printerName: matched.name,
                    impactMode: requestedImpactMode ?? matched.impactMode,
                    columns: requestedColumns ?? matched.columns,
                    source: 'registry_lane',
                };
            }

            if (this.defaultPrinter) {
                const p = this.defaultPrinter;
                return {
                    host: p.host,
                    port: p.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, p.protocol) : p.protocol,
                    printerId: p.printerId,
                    hardwareDeviceId: p.hardwareDeviceId,
                    targetDeviceId: p.targetDeviceId,
                    lane: p.lane,
                    printerName: p.name,
                    impactMode: requestedImpactMode ?? p.impactMode,
                    columns: requestedColumns ?? p.columns,
                    source: 'registry_default',
                };
            }

            // Authoritative snapshot explicitly has 0 registered printers -> fail closed
            return null;
        }

        // Standalone (`isStandalone: true`) or pre-config (`hasAuthoritativeConfig === false`) mode:
        // Direct job-supplied printerIp / host is allowed.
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
                printerId: requestedPrinterId,
                hardwareDeviceId: requestedHardwareDeviceId ?? requestedDeviceId,
                targetDeviceId: requestedTargetDeviceId,
                lane: requestedLane,
                name: hints.printer?.name || hints.printer?.label,
                impactMode: requestedImpactMode,
                columns: requestedColumns,
            });

            if (parsedJobTarget) {
                return {
                    host: parsedJobTarget.host,
                    port: parsedJobTarget.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, 'escpos') : 'escpos',
                    printerId: requestedPrinterId,
                    hardwareDeviceId: requestedHardwareDeviceId ?? requestedDeviceId,
                    targetDeviceId: requestedTargetDeviceId,
                    lane: requestedLane,
                    printerName: parsedJobTarget.name,
                    impactMode: requestedImpactMode,
                    columns: requestedColumns,
                    source: 'job',
                };
            }
        }

        // Pre-config fallback when no explicit job IP/host was supplied
        if (lookupIds.length > 0 || requestedLane) {
            return null;
        }

        if (this.fallbackHost) {
            const fallbackParsed = parsePrinterInput({
                host: this.fallbackHost,
                port: hints.printerPort ?? hints.port ?? this.fallbackPort ?? DEFAULT_RAW_PORT,
                protocol: requestedProtocolRaw,
                impactMode: requestedImpactMode,
                columns: requestedColumns,
            });
            if (fallbackParsed) {
                return {
                    host: fallbackParsed.host,
                    port: fallbackParsed.port,
                    protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, 'escpos') : 'escpos',
                    impactMode: requestedImpactMode,
                    columns: requestedColumns,
                    source: 'env_fallback',
                };
            }
        }

        return null;
    }
}
