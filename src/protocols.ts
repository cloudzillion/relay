// src/protocols.ts

export type PrinterProtocol = 'escpos' | 'starprnt' | 'star_line' | 'zpl' | 'ipp' | 'raw';

export type TestPrintContext = {
    stationId: string;
    host: string;
    port: number;
    protocol: PrinterProtocol;
    printerId?: string;
    lane?: string;
    printerName?: string;
    relayVersion: string;
    timestamp?: string;
};

export type DecodedPayload = {
    buffer: Buffer;
    source: 'rawBase64' | 'rawCommand' | 'zplCommand' | 'testSlip';
};

export function normalizeProtocol(raw?: string | null, fallback: PrinterProtocol = 'escpos'): PrinterProtocol {
    if (!raw || typeof raw !== 'string') return fallback;
    const normalized = raw.trim().toLowerCase().replace(/[\s/-]+/g, '_');

    if (
        normalized === 'escpos' ||
        normalized === 'esc_pos' ||
        normalized === 'epson' ||
        normalized === 'tm_u220' ||
        normalized === 'tm_u220b' ||
        normalized === 'tmu220'
    ) {
        return 'escpos';
    }
    if (
        normalized === 'starprnt' ||
        normalized === 'star_prnt' ||
        normalized === 'star' ||
        normalized === 'tsp100' ||
        normalized === 'tsp100iv'
    ) {
        return 'starprnt';
    }
    if (normalized === 'star_line' || normalized === 'starline' || normalized === 'star_line_mode') {
        return 'star_line';
    }
    if (normalized === 'zpl' || normalized === 'zpl2' || normalized === 'zebra') {
        return 'zpl';
    }
    if (normalized === 'ipp') {
        return 'ipp';
    }
    if (normalized === 'raw' || normalized === 'plain' || normalized === 'text') {
        return 'raw';
    }

    return fallback;
}

export function decodePrintPayload(job: {
    rawBase64?: string;
    payloadBase64?: string;
    dataBase64?: string;
    rawCommand?: string;
    zplCommand?: string;
    command?: string;
    payload?: string;
    encoding?: string;
}): DecodedPayload | null {
    const base64Input = job.rawBase64 || job.payloadBase64 || job.dataBase64;
    if (typeof base64Input === 'string' && base64Input.length > 0) {
        return {
            buffer: Buffer.from(base64Input, 'base64'),
            source: 'rawBase64',
        };
    }

    const explicitEncoding = (job.encoding || '').trim().toLowerCase();
    const rawStr = job.rawCommand || job.command || job.payload;
    if (typeof rawStr === 'string' && rawStr.length > 0) {
        if (explicitEncoding === 'base64') {
            return {
                buffer: Buffer.from(rawStr, 'base64'),
                source: 'rawBase64',
            };
        }
        const encoding: BufferEncoding = explicitEncoding === 'utf8' || explicitEncoding === 'utf-8' ? 'utf8' : 'latin1';
        return {
            buffer: Buffer.from(rawStr, encoding),
            source: 'rawCommand',
        };
    }

    if (typeof job.zplCommand === 'string' && job.zplCommand.length > 0) {
        return {
            buffer: Buffer.from(job.zplCommand, 'latin1'),
            source: 'zplCommand',
        };
    }

    return null;
}

/**
 * Generates protocol-compatible raw command bytes for a TEST_PRINT slip when the backend
 * dispatches a TEST_PRINT job without pre-rendered raw command bytes.
 */
export function buildTestPrintBuffer(ctx: TestPrintContext): Buffer {
    const ts = ctx.timestamp || new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const target = `${ctx.host}:${ctx.port}`;
    const divider = '----------------------------------------\n';
    const laneLine = ctx.lane ? `Lane:     ${ctx.lane}\n` : '';
    const nameLine = ctx.printerName ? `Printer:  ${ctx.printerName}\n` : '';
    const idLine = ctx.printerId ? `ID:       ${ctx.printerId}\n` : '';

    if (ctx.protocol === 'starprnt' || ctx.protocol === 'star_line') {
        // StarPRNT / Star Line Mode (e.g. Star TSP100IV)
        // ESC @ (init), ESC GS a 1 (center), ESC E / ESC F (bold on/off), ESC d 2 (feed & partial cut)
        const parts: Buffer[] = [
            Buffer.from([0x1b, 0x40]), // ESC @ Initialize
            Buffer.from([0x1b, 0x1d, 0x61, 0x01]), // ESC GS a 1 Center align
            Buffer.from([0x1b, 0x45]), // ESC E Emphasized ON
            Buffer.from('CLOUDZILLION RELAY TEST\n', 'ascii'),
            Buffer.from([0x1b, 0x46]), // ESC F Emphasized OFF
            Buffer.from([0x1b, 0x1d, 0x61, 0x00]), // ESC GS a 0 Left align
            Buffer.from(divider, 'ascii'),
            Buffer.from(`Relay:    cloudzillion-relay v${ctx.relayVersion}\n`, 'ascii'),
            Buffer.from(`Station:  ${ctx.stationId}\n`, 'ascii'),
            Buffer.from(nameLine, 'ascii'),
            Buffer.from(laneLine, 'ascii'),
            Buffer.from(idLine, 'ascii'),
            Buffer.from(`Target:   ${target}\n`, 'ascii'),
            Buffer.from(`Protocol: ${ctx.protocol.toUpperCase()}\n`, 'ascii'),
            Buffer.from(`Time:     ${ts}\n`, 'ascii'),
            Buffer.from(divider, 'ascii'),
            Buffer.from('Status:   CONNECTION OK\n\n', 'ascii'),
            Buffer.from([0x1b, 0x64, 0x02]), // ESC d 2: Star feed to cutter & partial cut
        ];
        return Buffer.concat(parts);
    }

    if (ctx.protocol === 'zpl') {
        const zpl = [
            '^XA',
            '^CI28',
            '^FO30,30^A0N,34,34^FDCLOUDZILLION RELAY TEST^FS',
            `^FO30,78^A0N,24,24^FDRelay: cloudzillion-relay v${ctx.relayVersion}^FS`,
            `^FO30,112^A0N,24,24^FDTarget: ${target} (ZPL)^FS`,
            ctx.lane ? `^FO30,146^A0N,24,24^FDLane: ${ctx.lane}^FS` : '',
            `^FO30,180^A0N,22,22^FDTime: ${ts}^FS`,
            '^FO30,216^A0N,26,26^FDStatus: CONNECTION OK^FS',
            '^XZ\n',
        ]
            .filter(Boolean)
            .join('\n');
        return Buffer.from(zpl, 'ascii');
    }

    if (ctx.protocol === 'raw' || ctx.protocol === 'ipp') {
        const text = [
            'CLOUDZILLION RELAY TEST',
            '----------------------------------------',
            `Relay:    cloudzillion-relay v${ctx.relayVersion}`,
            `Station:  ${ctx.stationId}`,
            ctx.printerName ? `Printer:  ${ctx.printerName}` : '',
            ctx.lane ? `Lane:     ${ctx.lane}` : '',
            ctx.printerId ? `ID:       ${ctx.printerId}` : '',
            `Target:   ${target}`,
            `Protocol: ${ctx.protocol.toUpperCase()}`,
            `Time:     ${ts}`,
            '----------------------------------------',
            'Status:   CONNECTION OK',
            '',
            '',
        ]
            .filter((line) => line !== undefined)
            .join('\r\n');
        return Buffer.from(text, 'ascii');
    }

    // Default: ESC/POS (e.g. Epson TM-U220B impact & standard thermal printers)
    // ESC @ (init), ESC a 1 (center), ESC E 1/0 (bold), ESC d 4 (feed 4 lines), GS V 66 0 (partial cut)
    const parts: Buffer[] = [
        Buffer.from([0x1b, 0x40]), // ESC @ Initialize
        Buffer.from([0x1b, 0x61, 0x01]), // ESC a 1 Center align
        Buffer.from([0x1b, 0x45, 0x01]), // ESC E 1 Bold ON
        Buffer.from('CLOUDZILLION RELAY TEST\n', 'ascii'),
        Buffer.from([0x1b, 0x45, 0x00]), // ESC E 0 Bold OFF
        Buffer.from([0x1b, 0x61, 0x00]), // ESC a 0 Left align
        Buffer.from(divider, 'ascii'),
        Buffer.from(`Relay:    cloudzillion-relay v${ctx.relayVersion}\n`, 'ascii'),
        Buffer.from(`Station:  ${ctx.stationId}\n`, 'ascii'),
        Buffer.from(nameLine, 'ascii'),
        Buffer.from(laneLine, 'ascii'),
        Buffer.from(idLine, 'ascii'),
        Buffer.from(`Target:   ${target}\n`, 'ascii'),
        Buffer.from('Protocol: ESC/POS\n', 'ascii'),
        Buffer.from(`Time:     ${ts}\n`, 'ascii'),
        Buffer.from(divider, 'ascii'),
        Buffer.from('Status:   CONNECTION OK\n', 'ascii'),
        Buffer.from([0x1b, 0x64, 0x04]), // ESC d 4 Feed 4 lines
        Buffer.from([0x1d, 0x56, 0x42, 0x00]), // GS V 66 0 Feed and partial cut
    ];
    return Buffer.concat(parts);
}
