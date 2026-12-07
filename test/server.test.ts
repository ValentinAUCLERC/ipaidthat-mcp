import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPaidThatClient, type FetchLike } from "../src/client.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { ALL_TOOLS, createServer, selectTools, SERVER_VERSION } from "../src/server.js";

const BASE = "https://ipt.test";

type Route = (url: URL, method: string, body: unknown) => unknown;

function fakeApi(route: Route) {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  const fetchImpl = vi.fn<FetchLike>(async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.pathname === "/api/jwt/auth/token/refresh/") {
      return new Response(JSON.stringify({ access: "acc", access_expires_at: "2099-01-01T00:00:00Z" }), { status: 200 });
    }
    calls.push({ method, url, body });
    const result = route(url, method, body);
    if (result instanceof Response) return result;
    return new Response(result === undefined ? "" : JSON.stringify(result), { status: 200 });
  });
  return { fetchImpl, calls };
}

const clients: Client[] = [];

async function connect(env: Record<string, string>, route: Route) {
  const config = loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "refresh", IPAIDTHAT_BASE_URL: BASE, ...env });
  const fake = fakeApi(route);
  const server = createServer(config, new IPaidThatClient(config, fake.fetchImpl, async () => {}));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  clients.push(client);
  return { client, ...fake };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  return { isError: res.isError === true, data: JSON.parse(res.content[0]!.text) };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("config", () => {
  it("requires a refresh token and validates the options", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x", IPAIDTHAT_ACCESS: "admin" })).toThrow(/IPAIDTHAT_ACCESS/);
    expect(() => loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x", IPAIDTHAT_TOOLSETS: "entries,bank" })).toThrow(/bank/);
    expect(() => loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x", IPAIDTHAT_TIMEOUT_MS: "-1" })).toThrow(/TIMEOUT/);
    const config = loadConfig({ IPAIDTHAT_REFRESH_TOKEN: " x ", IPAIDTHAT_BASE_URL: "https://app.ipaidthat.io/" });
    expect(config).toMatchObject({ refreshToken: "x", baseUrl: "https://app.ipaidthat.io", access: "read" });
  });
});

describe("tool catalogue", () => {
  it("reports the package.json version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it("has unique snake_case names and a description for every tool", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of ALL_TOOLS) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(t.description.length).toBeGreaterThan(20);
    }
  });

  it("only exposes read tools by default", async () => {
    const { client } = await connect({}, () => ({}));
    const { tools } = await client.listTools();
    expect(tools.length).toBe(ALL_TOOLS.filter((t) => t.access === "read").length);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tools.map((t) => t.name)).not.toContain("update_entry");
  });

  it("adds write tools with IPAIDTHAT_ACCESS=write and trash with full", () => {
    const base = loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x" });
    const write = selectTools({ ...base, access: "write" }).map((t) => t.name);
    const full = selectTools({ ...base, access: "full" }).map((t) => t.name);
    expect(write).toContain("entry_action");
    expect(write).toContain("create_export");
    expect(write).not.toContain("trash_entry");
    expect(full).toContain("trash_entry");
  });

  it("filters by toolset", () => {
    const config = loadConfig({ IPAIDTHAT_REFRESH_TOKEN: "x", IPAIDTHAT_TOOLSETS: "providers" });
    expect(selectTools(config).every((t) => t.toolset === "providers")).toBe(true);
  });

  it("marks trash as destructive", async () => {
    const { client } = await connect({ IPAIDTHAT_ACCESS: "full" }, () => ({}));
    const { tools } = await client.listTools();
    const trash = tools.find((t) => t.name === "trash_entry")!;
    expect(trash.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("entries", () => {
  const page = {
    count: 45,
    next: "https://ipt.test/api/v5/entries/?limit=20&offset=40",
    previous: null,
    results: [
      {
        id: 7,
        date: "2026-11-03",
        label: "Facture EDF",
        provider: { id: 12, name: "EDF", type: "provider" },
        provider_computed_name: "EDF",
        currency: { id: 1, code: "EUR", name: "Euro", symbol: "€" },
        total: 120.5,
        type: "Debit",
        status: "PAID",
        status_group: "VALIDATED",
        source_display: "Via tableau de bord",
        can_validate: false,
      },
    ],
  };

  it("maps filters, sorts by date added by default and uses limit/offset paging", async () => {
    const { client, calls } = await connect({}, () => page);
    const { data } = await call(client, "list_entries", {
      search: "edf",
      type: "Debit",
      statusGroup: "VALIDATED",
      provider: 12,
      toPay: false,
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      page: 3,
      pageSize: 20,
    });
    const q = calls[0]!.url.searchParams;
    expect(calls[0]!.url.pathname).toBe("/api/v5/entries/");
    expect(Object.fromEntries(q)).toEqual({
      search: "edf",
      type: "Debit",
      status_group: "VALIDATED",
      provider: "12",
      to_pay: "false",
      date_after: "2026-11-01",
      date_before: "2026-11-30",
      ordering: "-creation_date,-id",
      limit: "20",
      offset: "40",
    });
    expect(data).toMatchObject({
      page: 3,
      pageSize: 20,
      totalItems: 45,
      totalPages: 3,
      hasMore: true,
      dateRange: { from: "2026-11-01", to: "2026-11-30" },
    });
    expect(data.items[0]).toEqual({
      id: 7,
      date: "2026-11-03",
      label: "Facture EDF",
      provider: 12,
      provider_computed_name: "EDF",
      currency: "EUR",
      total: 120.5,
      type: "Debit",
      status: "PAID",
      status_group: "VALIDATED",
    });
    expect(data.note).toBeUndefined();
  });

  it("rejects sort fields the API ignores", async () => {
    const { client, calls } = await connect({}, () => page);
    const res = await client.callTool({ name: "list_entries", arguments: { ordering: "-date" } });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("turns datePeriod into explicit start and end dates", async () => {
    const periods = { last_month: { text: "Le mois dernier", dates: ["2026-11-01", "2026-11-30"] } };
    const { client, calls } = await connect({}, (url) =>
      url.pathname.endsWith("/filter_choices_date_period/") ? periods : { ...page, results: [] },
    );
    const { data } = await call(client, "list_entries", { datePeriod: "last_month" });
    const q = calls[1]!.url.searchParams;
    expect(q.get("date_after")).toBe("2026-11-01");
    expect(q.get("date_before")).toBe("2026-11-30");
    expect(q.has("date_period")).toBe(false);
    expect(data.dateRange).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    const bad = await call(client, "list_entries", { datePeriod: "next_week" });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.message).toMatch(/last_month/);
  });

  it("warns when the API ignored a date range", async () => {
    const { client } = await connect({}, () => page);
    const { data } = await call(client, "list_entries", { dateFrom: "2026-12-01" });
    expect(data.note).toMatch(/document date/);
  });

  it("entry_stats reshapes the monthly counts and forwards the filters", async () => {
    const stats = {
      TO_TREAT: { "2026-10": 2, "2026-11": 0, "1949-06": 1, total: 3 },
      VALIDATED: { "2026-11": 5, "2026-10": 4, total: 9 },
      TOTAL: { "2026-11": 5, "2026-10": 6, "1949-06": 1, total: 12 },
    };
    const { client, calls } = await connect({}, (url) =>
      url.pathname.endsWith("/stats/") ? stats : { amount_to_pay_total: null, amount_to_pay_count: 0 },
    );
    const summary = await call(client, "entry_stats", { type: "Debit" });
    expect(summary.data).toEqual({
      unit: "number of documents",
      totals: { TO_TREAT: 3, VALIDATED: 9, TOTAL: 12 },
      byMonth: [
        { month: "2026-11", VALIDATED: 5, TOTAL: 5 },
        { month: "2026-10", TO_TREAT: 2, VALIDATED: 4, TOTAL: 6 },
        { month: "1949-06", TO_TREAT: 1, TOTAL: 1 },
      ],
    });
    await call(client, "entry_stats", { view: "payments", toPay: true });
    expect(calls.map((c) => c.url.pathname)).toEqual(["/api/v5/entries/stats/", "/api/v5/entries/payment_dashboard_metrics/"]);
    expect(calls[0]!.url.searchParams.get("type")).toBe("Debit");
    expect(calls[1]!.url.searchParams.get("to_pay")).toBe("true");
    expect(calls[1]!.url.searchParams.has("view")).toBe(false);
  });

  it("entry_stats lists only the last 24 months without a date filter", async () => {
    const months: Record<string, number> = { total: 30 };
    for (let i = 0; i < 30; i++) months[`20${String(24 + Math.floor(i / 12)).padStart(2, "0")}-${String((i % 12) + 1).padStart(2, "0")}`] = 1;
    const { client } = await connect({}, () => ({ TOTAL: months }));
    const { data } = await call(client, "entry_stats");
    expect(data.byMonth).toHaveLength(24);
    expect(data.byMonth[0].month).toBe("2026-06");
    expect(data.note).toMatch(/24 most recent of 30/);
  });

  it("fetches filter choices from the right endpoint", async () => {
    const { client, calls } = await connect({}, () => ({ count: 1, results: [{ value: "this_month", label: "Ce mois-ci" }] }));
    const { data } = await call(client, "list_entry_filter_choices", { filter: "date_period" });
    expect(calls[0]!.url.pathname).toBe("/api/v5/entries/filter_choices_date_period/");
    expect(data).toEqual({ filter: "date_period", choices: [{ value: "this_month", label: "Ce mois-ci" }] });
  });

  it("patches only the given fields", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, (_u, _m, body) => ({ id: 7, ...(body as object) }));
    await call(client, "update_entry", { entryId: 7, label: "EDF novembre", category: 3, tags: ["5"], paidByMe: false });
    expect(calls[0]).toMatchObject({ method: "PATCH", body: { label: "EDF novembre", category: 3, tags: ["5"], paid_by_me: false } });
    expect(calls[0]!.url.pathname).toBe("/api/v5/entries/7/");
  });

  it("runs workflow actions on the action endpoint", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, () => ({}));
    const { data } = await call(client, "entry_action", { entryId: 7, action: "mark_as_paid" });
    expect(calls[0]).toMatchObject({ method: "POST", body: {} });
    expect(calls[0]!.url.pathname).toBe("/api/v5/entries/7/mark_as_paid/");
    expect(data).toMatchObject({ ok: true, action: "mark_as_paid" });
  });

  it("links and unlinks bank transactions", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, () => ({}));
    await call(client, "link_entry_transaction", { entryId: 7, transactionId: 99 });
    await call(client, "link_entry_transaction", { entryId: 7, transactionId: 99, unlink: true });
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/api/v5/entries/7/associate_transaction/",
      "/api/v5/entries/7/remove_associated_transaction/",
    ]);
    expect(calls[0]!.body).toEqual({ transaction_id: 99 });
  });

  it("returns API errors as a structured tool error", async () => {
    const { client } = await connect({}, () => new Response(JSON.stringify({ detail: "Pas trouvé." }), { status: 404 }));
    const res = await call(client, "get_entry", { entryId: 404 });
    expect(res.isError).toBe(true);
    expect(res.data.error).toMatchObject({ code: "not_found", status: 404, retryable: false });
  });
});

describe("account, providers and reference", () => {
  it("get_account combines the current user and the loaded organisation", async () => {
    const { client } = await connect({}, (url) =>
      url.pathname.endsWith("/users/current/")
        ? [{ id: 1, username: "val", email: "v@x.fr", full_name: "Val A", is_staff: false }]
        : { id: 9, name: "Intrapole", siren: "123456789", vat_regime: "RN", monthly_volume_available: 10 },
    );
    const { data } = await call(client, "get_account");
    expect(data).toEqual({
      user: { id: 1, username: "val", email: "v@x.fr", full_name: "Val A" },
      organisation: { id: 9, name: "Intrapole", siren: "123456789", vat_regime: "RN" },
    });
  });

  it("list_providers uses page/page_size and boolean filters", async () => {
    const { client, calls } = await connect({}, () => ({ count: 1, next: null, results: [{ id: 3, name: "EDF", type: "provider", iban: "FR76…" }] }));
    const { data } = await call(client, "list_providers", { search: "edf", archived: false, page: 2, pageSize: 10 });
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ search: "edf", is_archived: "false", page: "2", page_size: "10" });
    expect(data.items).toEqual([{ id: 3, name: "EDF", type: "provider" }]);
    expect(data.hasMore).toBe(false);
  });

  it("treats a 404 past the last page as an empty page", async () => {
    const { client } = await connect({}, () => new Response(JSON.stringify({ detail: "Page non valide." }), { status: 404 }));
    const { isError, data } = await call(client, "list_providers", { page: 9 });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ items: [], hasMore: false });
  });

  it("create_provider sends a null code when none is given", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, () => ({ id: 1 }));
    await call(client, "create_provider", { name: "Acme", type: "provider", defaultDuedateDelta: 30 });
    expect(calls[0]!.body).toEqual({ code: null, name: "Acme", type: "provider", default_duedate_delta: 30, use_default_duedate_delta: true });
  });

  it("list_tags accepts a plain array", async () => {
    const { client } = await connect({}, () => [{ id: 1, name: "Projet A" }, { id: 2, name: "Projet B" }]);
    const { data } = await call(client, "list_tags");
    expect(data).toMatchObject({ totalItems: 2, hasMore: false, items: [{ id: 1, name: "Projet A" }, { id: 2, name: "Projet B" }] });
  });
});

describe("exports", () => {
  const lines = {
    data: [
      { seq: 1, journal: "HA", date: "2026-11-03", general: "606100", label: "EDF", sens: "D", converted_amount: 100, conversion_currency: "EUR" },
      { seq: 2, journal: "HA", date: "2026-11-03", general: "445660", label: "EDF", sens: "D", converted_amount: 20, conversion_currency: "EUR" },
      { seq: 3, journal: "HA", date: "2026-11-03", general: "401000", aux: "401EDF", label: "EDF", sens: "C", converted_amount: 120, conversion_currency: "EUR" },
      { seq: 4, journal: "BQ", date: "2026-11-10", general: "512000", label: "Paiement", sens: "C", converted_amount: 120, conversion_currency: "EUR" },
    ],
  };

  it("create_export always asks for a snapshot", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, () => ({ id: 5, status: "PE" }));
    await call(client, "create_export", { startDate: "2026-11-01", endDate: "2026-11-30", includeDocuments: true });
    expect(calls[0]).toMatchObject({
      method: "POST",
      body: { start_date: "2026-11-01", end_date: "2026-11-30", is_snapshot: true, include_documents: true },
    });
  });

  it("create_export rejects an inverted period before calling the API", async () => {
    const { client, calls } = await connect({ IPAIDTHAT_ACCESS: "write" }, () => ({}));
    const res = await call(client, "create_export", { startDate: "2026-12-01", endDate: "2026-11-01" });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("get_export_lines filters, totals and pages the lines", async () => {
    const { client } = await connect({}, () => lines);
    const all = await call(client, "get_export_lines", { exportId: 5 });
    expect(all.data).toMatchObject({ totalLines: 4, totals: { debit: 120, credit: 240, balance: -120 }, currency: "EUR", hasMore: false });
    const journal = await call(client, "get_export_lines", { exportId: 5, journal: "HA" });
    expect(journal.data.totals).toEqual({ debit: 120, credit: 120, balance: 0 });
    const suppliers = await call(client, "get_export_lines", { exportId: 5, account: "401" });
    expect(suppliers.data.items.map((l: { seq: number }) => l.seq)).toEqual([3]);
    const paged = await call(client, "get_export_lines", { exportId: 5, page: 2, pageSize: 3 });
    expect(paged.data.items.map((l: { seq: number }) => l.seq)).toEqual([4]);
  });

  it("get_export_lines says when the export has no JSON lines", async () => {
    const { client } = await connect({}, () => ({ data: {} }));
    const { data } = await call(client, "get_export_lines", { exportId: 5 });
    expect(data).toMatchObject({ exportId: 5, totalLines: 0 });
    expect(data.note).toMatch(/accounting_file/);
  });

  it("get_export hides the long ID lists unless full=true", async () => {
    const exp = { id: 5, status: "DO", start_date: "2026-11-01", json_entry_ids: "1,2,3", accounting_file: "https://f" };
    const { client } = await connect({}, () => exp);
    expect((await call(client, "get_export", { exportId: 5 })).data).toEqual({ id: 5, status: "DO", start_date: "2026-11-01" });
    expect((await call(client, "get_export", { exportId: 5, full: true })).data).toEqual(exp);
  });
});
