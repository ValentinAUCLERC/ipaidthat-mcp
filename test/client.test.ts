import { describe, expect, it, vi } from "vitest";
import { describeErrorBody, IPaidThatApiError, IPaidThatClient, jwtExpiryMs, type FetchLike } from "../src/client.js";

const BASE = "https://ipt.test";
const REFRESH_URL = `${BASE}/api/jwt/auth/token/refresh/`;

function jwt(expSeconds: number): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ exp: expSeconds })}.sig`;
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function setup(handler: Handler, now = () => Date.parse("2026-12-07T10:00:00Z")) {
  const calls: { url: string; method: string; auth?: string; body?: unknown }[] = [];
  const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      method: init.method ?? "GET",
      auth: headers.Authorization,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return handler(url, init);
  });
  const sleep = vi.fn(async () => {});
  const client = new IPaidThatClient({ refreshToken: "refresh-1", baseUrl: BASE, timeoutMs: 1000 }, fetchImpl, sleep, now);
  return { client, calls, sleep };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("authentication", () => {
  it("exchanges the refresh token once and reuses the access token", async () => {
    const { client, calls } = setup((url) =>
      url === REFRESH_URL ? json({ access: "acc-1", access_expires_at: "2026-12-07T11:00:00Z" }) : json({ ok: 1 }),
    );
    await client.get("/entries/");
    await client.get("/providers/");
    expect(calls.filter((c) => c.url === REFRESH_URL)).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ refresh: "refresh-1" });
    expect(calls.filter((c) => c.url !== REFRESH_URL).every((c) => c.auth === "Bearer acc-1")).toBe(true);
  });

  it("shares one refresh between parallel calls", async () => {
    const { client, calls } = setup((url) =>
      url === REFRESH_URL ? json({ access: "acc-1", access_expires_at: "2026-12-07T11:00:00Z" }) : json([]),
    );
    await Promise.all([client.get("/a/"), client.get("/b/"), client.get("/c/")]);
    expect(calls.filter((c) => c.url === REFRESH_URL)).toHaveLength(1);
  });

  it("refreshes again when the access token is about to expire", async () => {
    let t = Date.parse("2026-12-07T10:00:00Z");
    let n = 0;
    const { client, calls } = setup(
      (url) => (url === REFRESH_URL ? json({ access: `acc-${++n}`, access_expires_at: "2026-12-07T10:05:00Z" }) : json({})),
      () => t,
    );
    await client.get("/entries/");
    t = Date.parse("2026-12-07T10:04:30Z"); // inside the 60 s margin
    await client.get("/entries/");
    expect(calls.filter((c) => c.url === REFRESH_URL)).toHaveLength(2);
    expect(calls.at(-1)!.auth).toBe("Bearer acc-2");
  });

  it("falls back to the JWT exp claim when access_expires_at is missing", () => {
    expect(jwtExpiryMs(jwt(1_800_000_000))).toBe(1_800_000_000_000);
    expect(jwtExpiryMs("not-a-jwt")).toBeNull();
  });

  it("renews the token once on a 401 and replays the request, even a POST", async () => {
    let n = 0;
    let rejected = false;
    const { client, calls } = setup((url) => {
      if (url === REFRESH_URL) return json({ access: `acc-${++n}`, access_expires_at: "2026-12-07T11:00:00Z" });
      if (!rejected) {
        rejected = true;
        return json({ detail: "Token is invalid or expired", code: "token_not_valid" }, 401);
      }
      return json({ id: 1 }, 201);
    });
    await expect(client.post("/tags/", { name: "x" })).resolves.toEqual({ id: 1 });
    const posts = calls.filter((c) => c.method === "POST" && c.url !== REFRESH_URL);
    expect(posts.map((c) => c.auth)).toEqual(["Bearer acc-1", "Bearer acc-2"]);
  });

  it("gives up after a second 401", async () => {
    const { client } = setup((url) =>
      url === REFRESH_URL
        ? json({ access: "acc", access_expires_at: "2026-12-07T11:00:00Z" })
        : json({ detail: "Vous n'avez pas la permission", code: "permission_denied" }, 401),
    );
    await expect(client.get("/entries/")).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("explains how to fix a rejected refresh token", async () => {
    const { client } = setup(() => json({ detail: "Token is invalid or expired", code: "token_not_valid", status_code: 401 }, 401));
    const err = await client.get("/entries/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IPaidThatApiError);
    expect((err as Error).message).toContain("IPAIDTHAT_REFRESH_TOKEN");
    expect((err as Error).message).toContain("organisation/jwt_tokens");
  });
});

describe("requests", () => {
  const authed = (handler: Handler): Handler => (url, init) =>
    url === REFRESH_URL ? json({ access: "acc", access_expires_at: "2026-12-07T11:00:00Z" }) : handler(url, init);

  it("builds /api/v5 URLs with a trailing slash and skips empty query values", async () => {
    const { client, calls } = setup(authed(() => json({ count: 0, results: [] })));
    await client.get("/entries", { search: "edf", type: undefined, provider: null, status: "", limit: 20 });
    expect(calls.at(-1)!.url).toBe(`${BASE}/api/v5/entries/?search=edf&limit=20`);
  });

  it("retries a GET on 5xx and a POST on 429, but never a POST on 5xx", async () => {
    let getFails = 1;
    let postLimited = 1;
    const { client, calls } = setup(
      authed((url, init) => {
        if (init.method === "GET" && getFails-- > 0) return new Response("oops", { status: 502 });
        if (url.includes("/tags/") && postLimited-- > 0) return new Response("", { status: 429, headers: { "Retry-After": "1" } });
        if (url.includes("/fail/")) return new Response("boom", { status: 500 });
        return json({ ok: true });
      }),
    );
    await expect(client.get("/entries/")).resolves.toEqual({ ok: true });
    await expect(client.post("/tags/", { name: "a" })).resolves.toEqual({ ok: true });
    await expect(client.post("/fail/", {})).rejects.toMatchObject({ status: 500, code: "upstream_error" });
    expect(calls.filter((c) => c.url.includes("/fail/"))).toHaveLength(1);
  });

  it("returns DRF error details", async () => {
    const { client } = setup(authed(() => json({ name: ["Ce champ est obligatoire."], status_code: 400 }, 400)));
    await expect(client.post("/providers/", {})).rejects.toThrow(/HTTP 400 for POST \/providers\/: name: Ce champ est obligatoire\./);
  });
});

describe("describeErrorBody", () => {
  it("reads detail, field errors and hides HTML pages", () => {
    expect(describeErrorBody('{"detail":"Pas trouvé.","code":"not_found"}')).toBe("Pas trouvé. (not_found)");
    expect(describeErrorBody('{"date":["Format invalide."],"total":["Requis."]}')).toBe("date: Format invalide.; total: Requis.");
    expect(describeErrorBody("<!DOCTYPE html><html>…</html>")).toBe("HTML error page");
    expect(describeErrorBody("")).toBe("");
  });
});
