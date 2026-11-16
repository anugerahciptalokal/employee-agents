import type http from 'http';
import path from 'path';

export class PayloadTooLargeError extends Error {
  public readonly statusCode = 413;

  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes.`);
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Reads and parses a JSON request body while enforcing a hard byte limit
 * to prevent memory exhaustion (OOM/DoS) from oversized payloads.
 */
export async function readJsonWithLimit<T = Record<string, unknown>>(
  req: http.IncomingMessage,
  maxBytes = 1024 * 1024
): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxEntries?: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window in-memory rate limiter for auth endpoints.
 */
export class FixedWindowRateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, RateBucket>();

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  public consume(key: string): RateLimitResult {
    const ts = this.now();
    const existing = this.buckets.get(key);

    if (!existing || ts >= existing.resetAt) {
      if (this.buckets.size >= this.maxEntries) {
        this.pruneExpired(ts);
      }
      this.buckets.set(key, { count: 1, resetAt: ts + this.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, this.maxRequests - 1),
        retryAfterSec: 0
      };
    }

    existing.count += 1;
    if (existing.count > this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - ts) / 1000))
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - existing.count),
      retryAfterSec: 0
    };
  }

  private pruneExpired(ts: number): void {
    for (const [k, bucket] of this.buckets) {
      if (ts >= bucket.resetAt) {
        this.buckets.delete(k);
      }
    }
    if (this.buckets.size >= this.maxEntries) {
      this.buckets.clear();
    }
  }
}

/**
 * Detects whether the incoming request is served over HTTPS (directly or via reverse proxy).
 */
export function isHttpsRequest(req: http.IncomingMessage): boolean {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    const firstProto = forwardedProto.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return true;
  }
  const socket = req.socket as { encrypted?: boolean } | undefined;
  if (socket?.encrypted) return true;

  const publicUrl = (process.env.PUBLIC_URL || process.env.APP_URL || '').trim().toLowerCase();
  return publicUrl.startsWith('https://');
}

export function extractClientIp(req: http.IncomingMessage): string {
  const normalize = (raw: string): string => raw.trim().replace(/^::ffff:/i, '');
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return normalize(cfIp);
  }
  if (Array.isArray(cfIp) && cfIp[0]?.trim()) {
    return normalize(cfIp[0]);
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return normalize(forwarded.split(',')[0]);
  }
  if (Array.isArray(forwarded) && forwarded[0]?.trim()) {
    return normalize(forwarded[0].split(',')[0]);
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return normalize(realIp);
  }
  if (Array.isArray(realIp) && realIp[0]?.trim()) {
    return normalize(realIp[0]);
  }
  return normalize(req.socket?.remoteAddress || '127.0.0.1');
}

export function extractClientTimezone(req: http.IncomingMessage): string {
  const candidates = [req.headers['x-timezone'], req.headers['cf-timezone']];
  for (const raw of candidates) {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === 'string' && val.trim()) {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: val.trim() });
        return val.trim();
      } catch {
        // ignore invalid timezone header
      }
    }
  }
  return 'UTC';
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const val = part.slice(idx + 1).trim();
      return val ? decodeURIComponent(val) : null;
    }
  }
  return null;
}

/**
 * Ensures targetPath resolves inside baseDir (blocking sibling prefix bypasses such as /app/dist-secret vs /app/dist).
 */
export function isPathWithinDirectory(targetPath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

/**
 * Applies baseline HTTP security headers to protect against MIME-sniffing, clickjacking, and referrer leaks.
 */
export function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * Returns true for active document MIME types (HTML/SVG) that must be sandboxed
 * when served from user/agent workspaces to prevent same-origin script execution.
 */
export function isSandboxedWorkspaceMime(mimeType: string): boolean {
  const normalized = mimeType.split(';')[0].trim().toLowerCase();
  return normalized === 'text/html' || normalized === 'image/svg+xml';
}

/**
 * Validates that a URL uses an explicit http: or https: scheme.
 */
export function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
