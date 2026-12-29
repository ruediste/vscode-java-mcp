import * as crypto from 'node:crypto';

/** Generates a cryptographically random bearer token (64 hex chars). */
export function generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
}

/**
 * Verifies an `Authorization: Bearer <token>` header in constant time.
 * Both values are hashed first so that `timingSafeEqual` always compares
 * equal-length buffers and the token length is not leaked.
 */
export function verifyBearer(header: string | string[] | undefined, expectedToken: string): boolean {
    if (typeof header !== 'string') {
        return false;
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
        return false;
    }
    const a = crypto.createHash('sha256').update(match[1].trim()).digest();
    const b = crypto.createHash('sha256').update(expectedToken).digest();
    return crypto.timingSafeEqual(a, b);
}

/** Accepts only `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding protection). */
export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
    if (!hostHeader) {
        return false;
    }
    const host = hostHeader.toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/**
 * Browsers always send an Origin header on cross-origin requests. Non-browser
 * clients (Claude Code, curl) usually send none. Reject any non-loopback origin.
 */
export function isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) {
        return true;
    }
    try {
        const url = new URL(origin);
        return url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    } catch {
        return false;
    }
}
