// src/registry.ts
import { DEFAULT_RAW_PORT } from './printer.js';
import { normalizeProtocol, type PrinterProtocol } from './protocols.js';

export type PrinterProfile = {
    printerId?: string;
    hardwareDeviceId?: string;
    targetDeviceId?: string;
    name?: string;
    lane?: string;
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

    const hardwareDeviceId = cleanId(input.hardwareDeviceId || input.deviceId);
    const targetDeviceId = cleanId(input.targetDeviceId);
    const printerId = cleanId(input.printerId || input.id || hardwareDeviceId || targetDeviceId);
    const lane = normalizeLane(input.lane || input.role || input.type || fallbackKey);
    const name = cleanId(input.name || input.label);
    const protocol = normalizeProtocol(input.protocol || input.driver || input.emulation, 'escpos');
    const impactMode = typeof input.impactMode === 'boolean' ? input.impactMode : undefined;
    const columns = parseOptionalColumns(input.columns);

    return {
        printerId,
        hardwareDeviceId,
        targetDeviceId,
        name,
        lane,
        host,
        port,
        protocol,
        impactMode,
        columns,
        isDefault: Boolean(input.isDefault || input.default),
    };
}

/**
 * Live in-memory station printer registry updated dynamically via SSE config events.
 * Resolves printer targets with strict fail-closed precedence:
 *   1. Explicit per-job host/port/protocol (works for standalone devices too)
 *   2. Explicit printer/device ID lookup (printerId / hardwareDeviceId / targetDeviceId) -> FAIL CLOSED (null) if absent
 *   3. Explicit/typed lane lookup (lane / role / RECEIPT_JOB / TAG_JOB / TAG_ZPL) -> FAIL CLOSED (null) if absent
 *   4. Only when neither explicit ID nor lane was requested: live default printer -> optional startup env fallback
 */
export class PrinterRegistry {
    private byId = new Map<string, PrinterProfile>();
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
     * Reconciles both added and removed printers atomically.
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
            if (p.printerId) {
                this.byId.set(p.printerId, p);
            }
            if (p.hardwareDeviceId) {
                this.byId.set(p.hardwareDeviceId, p);
            }
            if (p.targetDeviceId) {
                this.byId.set(p.targetDeviceId, p);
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
     * Fails closed (returns null) when an explicit printer/device ID or lane is requested
     * without an explicit job host/IP and is absent from the active registry.
     */
    resolveTarget(hints: JobTargetHints, defaultLane?: string): ResolvedPrinterTarget | null {
        const requestedPrinterId = cleanId(hints.printerId || hints.printer?.printerId || hints.printer?.id);
        const requestedHardwareDeviceId = cleanId(
            hints.hardwareDeviceId || hints.deviceId || hints.printer?.hardwareDeviceId || hints.printer?.deviceId,
        );
        const requestedTargetDeviceId = cleanId(hints.targetDeviceId || hints.printer?.targetDeviceId);

        const lookupIds = [requestedPrinterId, requestedTargetDeviceId, requestedHardwareDeviceId].filter(
            (v): v is string => Boolean(v),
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
        const isStandaloneBypass = hints.isStandalone === true || hints.stationId === null;

        // B02: Once an authoritative STATION_CONFIG / CONFIG_UPDATE snapshot has been received,
        // reject jobs targeting a removed/unknown explicit printer ID or lane EVEN IF the job
        // carries a stale printerIp/host — unless explicitly flagged standalone (isStandalone: true
        // or stationId: null).
        if (this.hasAuthoritativeConfig && !isStandaloneBypass) {
            if (lookupIds.length > 0) {
                const knownById = lookupIds.some((id) => this.byId.has(id));
                if (!knownById) {
                    return null;
                }
            } else if (requestedLane) {
                if (!this.byLane.has(requestedLane)) {
                    return null;
                }
            }
        }

        // 1. Explicit per-job host/port/protocol (permitted for standalone devices, pre-config, or verified routes)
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
                hardwareDeviceId: requestedHardwareDeviceId,
                targetDeviceId: requestedTargetDeviceId,
                lane: requestedLane,
                name: hints.printer?.name || hints.printer?.label,
                impactMode: requestedImpactMode,
                columns: requestedColumns,
            });

            if (parsedJobTarget) {
                const registryMatch =
                    lookupIds.map((id) => this.byId.get(id)).find(Boolean) ||
                    (requestedLane ? this.byLane.get(requestedLane) : undefined);

                return {
                    host: parsedJobTarget.host,
                    port: parsedJobTarget.port,
                    protocol: requestedProtocolRaw
                        ? normalizeProtocol(requestedProtocolRaw, 'escpos')
                        : (registryMatch?.protocol ?? 'escpos'),
                    printerId: requestedPrinterId ?? registryMatch?.printerId,
                    hardwareDeviceId: requestedHardwareDeviceId ?? registryMatch?.hardwareDeviceId,
                    targetDeviceId: requestedTargetDeviceId ?? registryMatch?.targetDeviceId,
                    lane: parsedJobTarget.lane ?? registryMatch?.lane,
                    printerName: parsedJobTarget.name ?? registryMatch?.name,
                    impactMode: requestedImpactMode ?? registryMatch?.impactMode,
                    columns: requestedColumns ?? registryMatch?.columns,
                    source: 'job',
                };
            }
        }

        // 2a. Explicit printer/device ID lookup — FAIL CLOSED if not found in registry
        if (lookupIds.length > 0) {
            const matched = lookupIds.map((id) => this.byId.get(id)).find(Boolean);
            if (!matched) {
                return null;
            }
            return {
                host: matched.host,
                port: parsePortValue(hints.printerPort ?? hints.port, matched.port),
                protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, matched.protocol) : matched.protocol,
                printerId: matched.printerId ?? requestedPrinterId,
                hardwareDeviceId: matched.hardwareDeviceId ?? requestedHardwareDeviceId,
                targetDeviceId: requestedTargetDeviceId ?? matched.targetDeviceId,
                lane: requestedLane ?? matched.lane,
                printerName: matched.name,
                impactMode: requestedImpactMode ?? matched.impactMode,
                columns: requestedColumns ?? matched.columns,
                source: 'registry_id',
            };
        }

        // 2b. Explicit/typed lane lookup — FAIL CLOSED if lane not present in registry
        if (requestedLane) {
            const matched = this.byLane.get(requestedLane);
            if (!matched) {
                return null;
            }
            return {
                host: matched.host,
                port: parsePortValue(hints.printerPort ?? hints.port, matched.port),
                protocol: requestedProtocolRaw ? normalizeProtocol(requestedProtocolRaw, matched.protocol) : matched.protocol,
                printerId: matched.printerId,
                hardwareDeviceId: matched.hardwareDeviceId,
                targetDeviceId: matched.targetDeviceId,
                lane: matched.lane,
                printerName: matched.name,
                impactMode: requestedImpactMode ?? matched.impactMode,
                columns: requestedColumns ?? matched.columns,
                source: 'registry_lane',
            };
        }

        // 2c. Live station default printer (only when no explicit ID or lane was requested)
        if (this.defaultPrinter) {
            const p = this.defaultPrinter;
            return {
                host: p.host,
                port: parsePortValue(hints.printerPort ?? hints.port, p.port),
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

        // 3. Optional startup env fallback (PRINTER_IP / PRINTER_PORT)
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
