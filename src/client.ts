import { TOKENS_PAGE, type Config } from "./config.js";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export type QueryValue = string | number | boolean | undefined | null;

export type RequestOptions = {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Overrides the client timeout (whole request, body included). */
  timeoutMs?: number;
  /** Max retries for this request (default 2). */
  retries?: number;
};

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const API_PREFIX = "/api/v5";
export const REFRESH_PATH = "/api/jwt/auth/token/refresh/";

const MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 20_000;
const ERROR_BODY_MAX_CHARS = 500;
/** Refresh the access token this long before it expires. */
const EXPIRY_MARGIN_MS = 60_000;
/** Used when neither access_expires_at nor the JWT `exp` claim can be read. */
const FALLBACK_TTL_MS = 5 * 60_000;

export type ErrorCode =
  | "invalid_argument"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "upstream_error"
  | "network_error";

export class IPaidThatApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "IPaidThatApiError";
  }
}

export function classifyStatus(status: number): { code: ErrorCode; retryable: boolean } {
  if (status === 0) return { code: "network_error", retryable: true };
  if (status === 401) return { code: "unauthorized", retryable: false };
  if (status === 403) return { code: "forbidden", retryable: false };
  if (status === 404) return { code: "not_found", retryable: false };
  if (status === 429) return { code: "rate_limited", retryable: true };
  if (status >= 500) return { code: "upstream_error", retryable: true };
  return { code: "invalid_argument", retryable: false };
}

/** Reads the `exp` claim (seconds) of a JWT without verifying it; null if absent. */
export function jwtExpiryMs(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

type AccessToken = { token: string; expiresAt: number };

/**
 * iPaidThat API v5 client. Authentication: a long-lived refresh token (created in the
 * iPaidThat UI) is exchanged for short-lived access tokens, cached until shortly
 * before they expire and renewed once on a 401.
 */
export class IPaidThatClient {
  private access: AccessToken | null = null;
  private refreshing: Promise<AccessToken> | null = null;
  private refreshToken: string;
  /** Organisation time zone, used by tools for local days and months. */
  readonly timeZone: string;

  constructor(
    private readonly config: Pick<Config, "refreshToken" | "baseUrl" | "timeoutMs"> & { timeZone?: string },
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly now: () => number = () => Date.now(),
  ) {
    this.refreshToken = config.refreshToken;
    this.timeZone = config.timeZone ?? "Europe/Paris";
  }

  get<T = unknown>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>("GET", path, { query });
  }

  post<T = unknown>(path: string, body: unknown = {}): Promise<T> {
    return this.request<T>("POST", path, { body });
  }

  patch<T = unknown>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", path, { body });
  }

  delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>("DELETE", path, {});
  }

  /** Returns a valid access token, refreshing it when missing, expiring or `force`d. */
  async accessToken(force = false): Promise<string> {
    if (!force && this.access && this.access.expiresAt - EXPIRY_MARGIN_MS > this.now()) {
      return this.access.token;
    }
    // Single flight: parallel tool calls share one refresh request.
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null;
      });
    }
    this.access = await this.refreshing;
    return this.access.token;
  }

  private async refresh(): Promise<AccessToken> {
    const url = `${this.config.baseUrl}${REFRESH_PATH}`;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let parsed: unknown;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ refresh: this.refreshToken }),
          signal: AbortSignal.timeout(this.config.timeoutMs),
        });
        if (response.ok) parsed = await parseBody(response);
      } catch (err) {
        // Refreshing has no side effect: safe to replay.
        if (attempt < MAX_RETRIES) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw new IPaidThatApiError(0, "network_error", `Token refresh failed: ${describeFetchError(err)}`, true);
      }

      if (response.ok) {
        const data = (parsed ?? {}) as { access?: unknown; access_expires_at?: unknown; refresh?: unknown };
        if (typeof data.access !== "string" || data.access === "") {
          throw new IPaidThatApiError(502, "upstream_error", "Token refresh returned no access token.", true);
        }
        // If iPaidThat ever rotates refresh tokens, keep the new one for this process.
        if (typeof data.refresh === "string" && data.refresh !== "") this.refreshToken = data.refresh;
        return { token: data.access, expiresAt: this.expiryOf(data.access, data.access_expires_at) };
      }

      if (attempt < MAX_RETRIES && (response.status === 429 || response.status >= 500)) {
        await this.sleep(retryAfterMs(response) ?? backoffMs(attempt));
        continue;
      }
      const detail = await readErrorDetail(response);
      if (response.status === 400 || response.status === 401) {
        throw new IPaidThatApiError(
          401,
          "unauthorized",
          `iPaidThat rejected the refresh token${detail ? ` (${detail})` : ""}. It may be revoked or mistyped: create a new one at ${TOKENS_PAGE} and update IPAIDTHAT_REFRESH_TOKEN.`,
          false,
        );
      }
      const { code, retryable } = classifyStatus(response.status);
      throw new IPaidThatApiError(
        response.status,
        code,
        `Token refresh returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        retryable,
      );
    }
  }

  private expiryOf(token: string, expiresAt: unknown): number {
    if (typeof expiresAt === "string") {
      const t = Date.parse(expiresAt);
      if (Number.isFinite(t)) return t;
    }
    return jwtExpiryMs(token) ?? this.now() + FALLBACK_TTL_MS;
  }

  async request<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    let body: string | undefined;
    const baseHeaders: Record<string, string> = { Accept: "application/json" };
    if (options.body !== undefined) {
      baseHeaders["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const maxRetries = options.retries ?? MAX_RETRIES;
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    let renewedToken = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      let response: Response;
      let parsed: unknown;
      try {
        // The timeout covers the body too: a slow download must not hang forever.
        response = await this.fetchImpl(url, {
          method,
          headers: { ...baseHeaders, Authorization: `Bearer ${token}` },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) parsed = await parseBody(response);
      } catch (err) {
        const error = new IPaidThatApiError(0, "network_error", `${method} ${path} failed: ${describeFetchError(err)}`, true);
        // A write may have reached iPaidThat before the connection dropped: never replay it.
        if (method === "GET" && attempt < maxRetries) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw error;
      }

      if (response.ok) return parsed as T;

      // An expired or revoked access token is rejected before any processing:
      // renew it once and replay, whatever the method.
      if (response.status === 401 && !renewedToken) {
        renewedToken = true;
        await response.body?.cancel().catch(() => {});
        this.access = null;
        attempt--;
        continue;
      }

      const { code, retryable } = classifyStatus(response.status);
      // 429 means the request was rejected before processing, so it is safe to replay
      // for every method; 5xx is only replayed for idempotent reads.
      const canRetry = attempt < maxRetries && (response.status === 429 || (method === "GET" && response.status >= 500));
      if (canRetry) {
        await response.body?.cancel().catch(() => {});
        await this.sleep(retryAfterMs(response) ?? backoffMs(attempt));
        continue;
      }
      const detail = await readErrorDetail(response);
      throw new IPaidThatApiError(
        response.status,
        code,
        `iPaidThat returned HTTP ${response.status} for ${method} ${path}${detail ? `: ${detail}` : ""}`,
        retryable,
      );
    }
  }

  private buildUrl(path: string, query?: Record<string, QueryValue>): string {
    let p = path.startsWith("/") ? path : `/${path}`;
    // Django REST Framework routes end with a slash; without it GETs are redirected and writes fail.
    if (!p.endsWith("/")) p = `${p}/`;
    const url = new URL(`${this.config.baseUrl}${API_PREFIX}${p}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * DRF errors are `{"detail": "...", "code": "..."}` or field errors
 * `{"field": ["message"], "non_field_errors": [...]}`.
 */
export function describeErrorBody(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  let detail = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.detail === "string" && obj.detail.trim() !== "") {
        detail = typeof obj.code === "string" ? `${obj.detail} (${obj.code})` : obj.detail;
      } else {
        const parts = Object.entries(obj)
          .filter(([k]) => k !== "status_code")
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map(String).join(" ") : typeof v === "string" ? v : JSON.stringify(v)}`);
        if (parts.length > 0) detail = parts.join("; ");
      }
    } else if (Array.isArray(parsed)) {
      detail = parsed.map(String).join("; ");
    }
  } catch {
    // HTML error pages are useless to the model: keep only a short head.
    if (/^<!doctype html|^<html/i.test(trimmed)) detail = "HTML error page";
  }
  return detail.length > ERROR_BODY_MAX_CHARS ? `${detail.slice(0, ERROR_BODY_MAX_CHARS)}…` : detail;
}

async function readErrorDetail(response: Response): Promise<string> {
  return describeErrorBody(await response.text().catch(() => ""));
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), MAX_BACKOFF_MS);
  return null;
}

function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
}

function describeFetchError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError" || /aborted due to timeout/i.test(err.message)) {
      return "request timed out";
    }
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    return cause ? `${err.message} (${cause})` : err.message;
  }
  return String(err);
}
