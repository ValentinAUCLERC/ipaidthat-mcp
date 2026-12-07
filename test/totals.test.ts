import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPaidThatClient, type FetchLike } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import { dayBoundary, localDay, zoneOffset } from "../src/dates.js";
import { createServer } from "../src/server.js";
import { aggregate } from "../src/tools/totals.js";

type Route = (url: URL) => unknown;

const clients: Client[] = [];

async function connect(env: Record<string, string>, route: Route) {
  const config = loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "refresh", IPAIDTHAT_BASE_URL: "https://ipt.test", ...env });
  const calls: URL[] = [];
  const fetchImpl = vi.fn<FetchLike>(async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/jwt/auth/token/refresh/") {
      return new Response(JSON.stringify({ access: "acc", access_expires_at: "2099-01-01T00:00:00Z" }), { status: 200 });
    }
    calls.push(url);
    return new Response(JSON.stringify(route(url)), { status: 200 });
  });
  const server = createServer(config, new IPaidThatClient(config, fetchImpl, async () => {}));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  clients.push(client);
  return { client, calls };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: res.isError === true, data: JSON.parse(res.content[0]!.text) };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("dates", () => {
  it("gives whole local days with their offset, DST included", () => {
    expect(zoneOffset("2026-11-30", "Europe/Paris")).toBe("+01:00");
    expect(zoneOffset("2026-07-14", "Europe/Paris")).toBe("+02:00");
    expect(zoneOffset("2026-07-14", "UTC")).toBe("+00:00");
    expect(dayBoundary("2026-11-01", "Europe/Paris", false)).toBe("2026-11-01T00:00:00+01:00");
    expect(dayBoundary("2026-11-30", "Europe/Paris", true)).toBe("2026-11-30T23:59:59+01:00");
    expect(localDay("2026-11-30T23:30:00Z", "Europe/Paris")).toBe("2026-12-01");
    expect(localDay("2026-11-30T23:30:00Z", "UTC")).toBe("2026-11-30");
  });

  it("rejects an unknown time zone", () => {
    expect(() => loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x", IPAIDTHAT_TIMEZONE: "Mars/Olympus" })).toThrow(/IPAIDTHAT_TIMEZONE/);
  });
});

describe("date added filter", () => {
  it("sends created_after/created_before as whole local days and echoes the range", async () => {
    const page = { count: 1, next: null, results: [{ id: 1, date: "2026-10-31", creation_date: "2026-11-03T08:00:00Z" }] };
    const { client, calls } = await connect({}, () => page);
    const { data } = await call(client, "list_entries", { addedFrom: "2026-11-01", addedTo: "2026-11-30" });
    expect(calls[0]!.searchParams.get("created_after")).toBe("2026-11-01T00:00:00+01:00");
    expect(calls[0]!.searchParams.get("created_before")).toBe("2026-11-30T23:59:59+01:00");
    expect(data.addedRange).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(data.note).toBeUndefined();
  });

  it("warns when the API ignored the date-added range", async () => {
    const page = { count: 1, next: null, results: [{ id: 1, date: "2026-12-01", creation_date: "2026-12-02T08:00:00Z" }] };
    const { client } = await connect({}, () => page);
    const { data } = await call(client, "list_entries", { addedTo: "2026-11-30" });
    expect(data.note).toMatch(/date added/);
  });
});

describe("entry_totals", () => {
  const doc = (id: number, provider: [number, string] | null, amount: number, extra: Record<string, unknown> = {}) => ({
    id,
    date: "2026-11-10",
    creation_date: "2026-11-12T09:00:00Z",
    label: `Facture ${id}`,
    provider: provider ? { id: provider[0], name: provider[1], type: "provider" } : null,
    provider_computed_name: provider?.[1],
    converted_total: amount,
    currency: { id: 1, code: "EUR" },
    status_group: "VALIDATED",
    type: "Debit",
    ...extra,
  });

  it("pages through every match with limit/offset and sums by third party", async () => {
    const all = Array.from({ length: 250 }, (_, i) => doc(i + 1, i % 2 ? [7, "Be-Cloud"] : [9, "MAAF"], 10));
    all.push(doc(999, [7, "Be-Cloud"], 1000));
    const { client, calls } = await connect({}, (url) => {
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return { count: all.length, results: all.slice(offset, offset + limit) };
    });
    const { data } = await call(client, "entry_totals", { type: "Debit", addedFrom: "2026-11-01", addedTo: "2026-11-30" });
    expect(calls.map((c) => c.searchParams.get("offset"))).toEqual(["0", "100", "200"]);
    expect(calls.every((c) => c.searchParams.get("limit") === "100" && c.searchParams.get("ordering") === "-id")).toBe(true);
    expect(calls[0]!.searchParams.get("created_after")).toBe("2026-11-01T00:00:00+01:00");
    expect(data).toMatchObject({ matchingDocuments: 251, summedDocuments: 251, complete: true, currency: "EUR", total: 3500 });
    expect(data.groups[0]).toMatchObject({ key: "7", label: "Be-Cloud", count: 126, total: 2250, share: "64.3%", largest: { id: 999, total: 1000 } });
    expect(data.groups[1]).toMatchObject({ key: "9", label: "MAAF", count: 125, total: 1250 });
  });

  it("stops at maxDocuments and says the sum is partial", async () => {
    const all = Array.from({ length: 450 }, (_, i) => doc(i + 1, [7, "Be-Cloud"], 1));
    const { client, calls } = await connect({}, (url) => {
      const offset = Number(url.searchParams.get("offset"));
      return { count: all.length, results: all.slice(offset, offset + 100) };
    });
    const { data } = await call(client, "entry_totals", { maxDocuments: 200 });
    expect(calls).toHaveLength(2);
    expect(data).toMatchObject({ matchingDocuments: 450, summedDocuments: 200, complete: false });
    expect(data.note).toMatch(/200 most recently added of 450/);
  });

  it("leaves trashed documents out unless asked, and caps the groups with an others line", async () => {
    const all = [doc(1, [1, "A"], 50), doc(2, [2, "B"], 30), doc(3, [3, "C"], 20), doc(4, [4, "D"], 999, { is_deleted: true })];
    const { client } = await connect({}, () => ({ count: all.length, results: all }));
    const { data } = await call(client, "entry_totals", { top: 2 });
    expect(data).toMatchObject({ summedDocuments: 3, leftOutDeleted: 1, total: 100, others: { groups: 1, count: 1, total: 20 } });
    expect(data.groups.map((g: { label: string }) => g.label)).toEqual(["A", "B"]);
    const withDeleted = await call(client, "entry_totals", { includeDeleted: true });
    expect(withDeleted.data.total).toBe(1099);
  });

  it("groups by month newest first and by local month added", () => {
    const entries = [
      { id: 1, date: "2026-10-31", creation_date: "2026-11-30T23:30:00Z", converted_total: 5 },
      { id: 2, date: "2026-11-15", creation_date: "2026-11-15T10:00:00Z", converted_total: 7 },
    ];
    expect(aggregate(entries, "month", "Europe/Paris").map((g) => [g.key, g.total])).toEqual([["2026-11", 7], ["2026-10", 5]]);
    expect(aggregate(entries, "added_month", "Europe/Paris").map((g) => [g.key, g.count])).toEqual([["2026-12", 1], ["2026-11", 1]]);
  });
});
