// src/network.ts
import net from 'net';

export type ValidationResult =
    | { valid: true; normalizedHost: string }
    | { valid: false; error: string; errorCode: string };

export type UrlValidationResult =
    | {
          valid: true;
          url: URL;
          redactedUrl: string;
          basicAuthHeader?: string;
          fetchUrl: string;
      }
    | { valid: false; error: string; errorCode: string; redactedUrl: string };

export type NetworkPolicy = {
    allowLoopbackTargets: boolean;
    allowNonLanTargets: boolean;
};

/**
 * Redacts embedded credentials from URLs (e.g. rtsp://user:pass@192.168.1.50/stream -> rtsp://***:***@192.168.1.50/stream).
 */
export function redactUrlCredentials(input: string): string {
    if (!input) return input;
    try {
        const parsed = new URL(input);
        if (parsed.username || parsed.password) {
            const protocol = parsed.protocol;
            const host = parsed.host;
            const pathAndQuery = `${parsed.pathname}${parsed.search}${parsed.hash}`;
            return `${protocol}//***:***@${host}${pathAndQuery}`;
        }
        return input;
    } catch {
        // Fallback regex for malformed URLs that still embed user:pass@
        return input.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***:***@');
    }
}

/**
 * Redacts any credentialed URLs embedded inside arbitrary log/error text.
 */
export function redactTextCredentials(text: string): string {
    if (!text) return text;
    return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***:***@');
}

export function isPrivateRfc1918Ipv4(ip: string): boolean {
    const parts = ip.split('.');
    if (parts.length !== 4) return false;
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;

    const [a, b] = nums;
    // 10.0.0.0/8
    if (a === 10) return true;
    // 172.16.0.0/12
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16
    if (a === 192 && b === 168) return true;

    return false;
}

export function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (normalized === 'localhost' || normalized === '::1') return true;
    if (net.isIPv4(normalized)) {
        return normalized.startsWith('127.');
    }
    return false;
}

export function isLinkLocalMetadataIp(host: string): boolean {
    const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (net.isIPv4(normalized)) {
        // 169.254.0.0/16 (link-local / instance metadata range)
        return normalized.startsWith('169.254.');
    }
    return normalized.startsWith('fe80:');
}

export function validatePort(port: unknown, defaultPort = 9100): { valid: true; port: number } | { valid: false; error: string } {
    if (port === undefined || port === null || port === '') {
        return { valid: true, port: defaultPort };
    }
    const parsed = typeof port === 'number' ? port : Number(String(port).trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return { valid: false, error: `Invalid TCP port "${String(port)}". Must be an integer between 1 and 65535.` };
    }
    return { valid: true, port: parsed };
}

/**
 * Validates that a target host conforms to LAN SSRF guardrails:
 * - Always allows private RFC 1918 IPv4 addresses (10/8, 172.16/12, 192.168/16).
 * - Blocks link-local metadata ranges (169.254.0.0/16) unless allowNonLanTargets is explicitly enabled.
 * - Allows loopback (127.0.0.0/8, localhost, ::1) only when allowLoopbackTargets is enabled.
 * - Allows non-LAN / public hosts only when allowNonLanTargets is explicitly enabled.
 */
export function validateLanHost(host: string, policy: NetworkPolicy): ValidationResult {
    const trimmed = host.trim();
    if (!trimmed) {
        return { valid: false, error: 'Target host is empty.', errorCode: 'INVALID_TARGET' };
    }

    const stripped = trimmed.replace(/^\[|\]$/g, '');

    if (isLoopbackHost(stripped)) {
        if (policy.allowLoopbackTargets) {
            return { valid: true, normalizedHost: stripped };
        }
        return {
            valid: false,
            error: `Target host "${stripped}" is a loopback address and is blocked by LAN policy (set CZ_ALLOW_LOOPBACK_TARGETS=true for local testing).`,
            errorCode: 'TARGET_BLOCKED_POLICY',
        };
    }

    if (isLinkLocalMetadataIp(stripped)) {
        if (policy.allowNonLanTargets) {
            return { valid: true, normalizedHost: stripped };
        }
        return {
            valid: false,
            error: `Target host "${stripped}" is in a link-local range and is blocked by LAN policy.`,
            errorCode: 'TARGET_BLOCKED_POLICY',
        };
    }

    if (net.isIPv4(stripped)) {
        if (isPrivateRfc1918Ipv4(stripped) || policy.allowNonLanTargets) {
            return { valid: true, normalizedHost: stripped };
        }
        return {
            valid: false,
            error: `Target IP "${stripped}" is outside private RFC 1918 LAN ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16).`,
            errorCode: 'TARGET_BLOCKED_POLICY',
        };
    }

    // Hostname or IPv6
    if (policy.allowNonLanTargets) {
        return { valid: true, normalizedHost: stripped };
    }

    // Allow mDNS .local hostnames on LAN
    if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.local$/i.test(stripped)) {
        return { valid: true, normalizedHost: stripped };
    }

    return {
        valid: false,
        error: `Target host "${stripped}" is not a private RFC 1918 IPv4 address or .local LAN hostname.`,
        errorCode: 'TARGET_BLOCKED_POLICY',
    };
}

/**
 * Validates a local LAN HTTP/HTTPS/RTSP URL and extracts embedded credentials into an optional Basic auth header
 * so standard fetch clients work without failing on embedded credentials.
 */
export function validateLanUrl(
    rawUrl: string,
    allowedProtocols: string[],
    policy: NetworkPolicy,
): UrlValidationResult {
    const redactedUrl = redactUrlCredentials(rawUrl);
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return {
            valid: false,
            error: `Malformed target URL: ${redactedUrl}`,
            errorCode: 'INVALID_URL',
            redactedUrl,
        };
    }

    const proto = parsed.protocol.toLowerCase();
    if (!allowedProtocols.includes(proto)) {
        return {
            valid: false,
            error: `Unsupported URL protocol "${proto}" for ${redactedUrl}. Allowed: ${allowedProtocols.join(', ')}.`,
            errorCode: 'UNSUPPORTED_PROTOCOL',
            redactedUrl,
        };
    }

    const hostCheck = validateLanHost(parsed.hostname, policy);
    if (!hostCheck.valid) {
        return {
            valid: false,
            error: hostCheck.error,
            errorCode: hostCheck.errorCode,
            redactedUrl,
        };
    }

    let basicAuthHeader: string | undefined;
    let fetchUrl = parsed.toString();
    if (parsed.username || parsed.password) {
        const user = decodeURIComponent(parsed.username);
        const pass = decodeURIComponent(parsed.password);
        basicAuthHeader = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
        const clean = new URL(parsed.toString());
        clean.username = '';
        clean.password = '';
        fetchUrl = clean.toString();
    }

    return {
        valid: true,
        url: parsed,
        redactedUrl,
        basicAuthHeader,
        fetchUrl,
    };
}

/**
 * Validates a backend-supplied presigned upload URL for object storage.
 */
export function validateUploadUrl(rawUrl: string): { valid: true; url: URL; redactedUrl: string } | { valid: false; error: string } {
    const redactedUrl = redactUrlCredentials(rawUrl);
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return { valid: false, error: `Upload URL must use http or https protocol (got ${parsed.protocol}).` };
        }
        return { valid: true, url: parsed, redactedUrl };
    } catch {
        return { valid: false, error: `Malformed presigned upload URL.` };
    }
}

export function extractErrorCode(err: unknown, fallback = 'UNKNOWN_ERROR'): string {
    if (err && typeof err === 'object') {
        const maybeErr = err as { code?: unknown; cause?: { code?: unknown }; name?: unknown };
        if (typeof maybeErr.code === 'string' && maybeErr.code.length > 0) {
            return maybeErr.code;
        }
        if (maybeErr.cause && typeof maybeErr.cause.code === 'string' && maybeErr.cause.code.length > 0) {
            return maybeErr.cause.code;
        }
        if (maybeErr.name === 'AbortError' || maybeErr.name === 'TimeoutError') {
            return 'ETIMEDOUT';
        }
    }
    return fallback;
}
