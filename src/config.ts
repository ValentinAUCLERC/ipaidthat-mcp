export const TOOLSETS = ["account", "entries", "providers", "reference", "exports"] as const;

export type Toolset = (typeof TOOLSETS)[number];

/**
 * read  = read tools only (default)
 * write = read + create/update/workflow actions (validate, mark as paid…)
 * full  = write + moving documents to the trash
 */
export const ACCESS_LEVELS = ["read", "write", "full"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export type Config = {
  refreshToken: string;
  /** Site root, e.g. https://app.ipaidthat.io (the API lives under /api/v5). */
  baseUrl: string;
  timeoutMs: number;
  access: AccessLevel;
  toolsets: ReadonlySet<Toolset>;
  /** Max characters of one tool result (lists are trimmed to fit). */
  maxResultChars: number;
  /** Time zone of the organisation, for "date added" days and months (IANA name). */
  timeZone: string;
};

export const DEFAULT_BASE_URL = "https://app.ipaidthat.io";
export const TOKENS_PAGE = "https://app.ipaidthat.io/organisation/jwt_tokens";

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const refreshToken = (env.IPAIDTHAT_REFRESH_TOKEN ?? "").trim();
  if (refreshToken === "") {
    throw new ConfigError(
      `IPAIDTHAT_REFRESH_TOKEN is not set. Create a refresh token at ${TOKENS_PAGE} (it is shown only once) and pass it as an environment variable.`,
    );
  }

  const access = (env.IPAIDTHAT_ACCESS ?? "read").trim().toLowerCase();
  if (!(ACCESS_LEVELS as readonly string[]).includes(access)) {
    throw new ConfigError(`IPAIDTHAT_ACCESS must be one of ${ACCESS_LEVELS.join(", ")} (got "${access}").`);
  }

  const baseUrl = (env.IPAIDTHAT_BASE_URL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("bad protocol");
  } catch {
    throw new ConfigError(`IPAIDTHAT_BASE_URL is not a valid URL (got "${baseUrl}").`);
  }

  const timeZone = (env.IPAIDTHAT_TIMEZONE ?? "Europe/Paris").trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConfigError(`IPAIDTHAT_TIMEZONE "${timeZone}" is not a valid IANA time zone (e.g. Europe/Paris).`);
  }

  return {
    refreshToken,
    baseUrl,
    timeoutMs: positive(env, "IPAIDTHAT_TIMEOUT_MS", 30_000),
    access: access as AccessLevel,
    toolsets: parseToolsets(env.IPAIDTHAT_TOOLSETS),
    maxResultChars: positive(env, "IPAIDTHAT_MAX_RESULT_CHARS", 25_000),
    timeZone,
  };
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} must be a positive number (got "${raw}").`);
  return n;
}

function parseToolsets(raw: string | undefined): ReadonlySet<Toolset> {
  if (raw === undefined || raw.trim() === "" || raw.trim().toLowerCase() === "all") {
    return new Set(TOOLSETS);
  }
  const wanted = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = wanted.filter((s) => !(TOOLSETS as readonly string[]).includes(s));
  if (unknown.length > 0) {
    throw new ConfigError(
      `Unknown toolset(s) in IPAIDTHAT_TOOLSETS: ${unknown.join(", ")}. Valid values: ${TOOLSETS.join(", ")}.`,
    );
  }
  return new Set(wanted as Toolset[]);
}
