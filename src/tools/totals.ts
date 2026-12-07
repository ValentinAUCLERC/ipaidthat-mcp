import { z } from "zod";
import type { IPaidThatClient } from "../client.js";
import { localDay } from "../dates.js";
import { defineTool } from "./common.js";
import { entryFilterQuery, entryFilters, resolveDateRange } from "./entries.js";

/** The API caps list pages at 100 documents (checked on a live account). */
export const TOTALS_PAGE_SIZE = 100;
const TOTALS_PARALLEL = 4;
/**
 * Offset paging needs a unique sort key: with "-creation_date" alone, documents imported in
 * the same second came back twice or not at all across pages (checked on a live account).
 * IDs grow with the date added, so "-id" also keeps "most recently added first" for the cap.
 */
const TOTALS_ORDERING = "-id";
const DEFAULT_MAX_DOCUMENTS = 2000;
const LABEL_MAX = 80;

export const GROUP_BY = ["provider", "month", "added_month", "status", "type"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

type Entry = {
  id?: number;
  date?: string;
  creation_date?: string;
  label?: string;
  provider?: { id?: number; name?: string } | number | null;
  provider_computed_name?: string;
  converted_total?: number | null;
  total?: number | null;
  currency?: { code?: string } | string | null;
  status_group?: string;
  type?: string;
  is_deleted?: boolean;
};

type Group = {
  key: string;
  label: string;
  count: number;
  total: number;
  largest: { id?: number; date?: string; total: number; label?: string } | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Amount in the organisation currency (converted_total), falling back to total. */
export function entryAmount(e: Entry): number {
  const v = e.converted_total ?? e.total;
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function groupKey(e: Entry, by: GroupBy, timeZone: string): { key: string; label: string } {
  switch (by) {
    case "provider": {
      const id = e.provider && typeof e.provider === "object" ? e.provider.id : e.provider;
      const name = e.provider_computed_name || (e.provider && typeof e.provider === "object" ? e.provider.name : undefined);
      return { key: id != null ? String(id) : "none", label: name || "(no third party)" };
    }
    case "month": {
      const m = (e.date ?? "").slice(0, 7) || "unknown";
      return { key: m, label: m };
    }
    case "added_month": {
      const m = e.creation_date ? localDay(e.creation_date, timeZone).slice(0, 7) : "unknown";
      return { key: m, label: m };
    }
    case "status":
      return { key: e.status_group ?? "unknown", label: e.status_group ?? "unknown" };
    case "type":
      return { key: e.type ?? "unknown", label: e.type === "Debit" ? "Debit (expense)" : e.type === "Credit" ? "Credit (revenue)" : (e.type ?? "unknown") };
  }
}

export function aggregate(entries: Entry[], by: GroupBy, timeZone: string): Group[] {
  const groups = new Map<string, Group>();
  for (const e of entries) {
    const { key, label } = groupKey(e, by, timeZone);
    const g = groups.get(key) ?? { key, label, count: 0, total: 0, largest: null };
    const amount = entryAmount(e);
    g.count++;
    g.total += amount;
    if (!g.largest || amount > g.largest.total) {
      g.largest = { id: e.id, date: e.date, total: round2(amount), label: e.label ? e.label.slice(0, LABEL_MAX) : undefined };
    }
    groups.set(key, g);
  }
  const list = [...groups.values()].map((g) => ({ ...g, total: round2(g.total) }));
  // Months read best newest first; other groupings by amount.
  return by === "month" || by === "added_month"
    ? list.sort((a, b) => b.key.localeCompare(a.key))
    : list.sort((a, b) => b.total - a.total);
}

/** Fetches up to `max` matching documents, newest added first, a few pages at a time. */
async function fetchAll(
  client: IPaidThatClient,
  query: Record<string, string | number | boolean | undefined | null>,
  max: number,
): Promise<{ count: number; entries: Entry[] }> {
  const first = await client.get<{ count?: number; results?: Entry[] }>("/entries/", {
    ...query,
    ordering: TOTALS_ORDERING,
    limit: TOTALS_PAGE_SIZE,
    offset: 0,
  });
  const count = typeof first?.count === "number" ? first.count : (first?.results?.length ?? 0);
  const entries = [...(first?.results ?? [])];
  const target = Math.min(count, max);
  const offsets: number[] = [];
  for (let o = TOTALS_PAGE_SIZE; o < target; o += TOTALS_PAGE_SIZE) offsets.push(o);
  for (let i = 0; i < offsets.length; i += TOTALS_PARALLEL) {
    const pages = await Promise.all(
      offsets.slice(i, i + TOTALS_PARALLEL).map((offset) =>
        client.get<{ results?: Entry[] }>("/entries/", { ...query, ordering: TOTALS_ORDERING, limit: TOTALS_PAGE_SIZE, offset }),
      ),
    );
    for (const p of pages) entries.push(...(p?.results ?? []));
  }
  // Offset paging can repeat a document if one is added meanwhile.
  const seen = new Set<number | undefined>();
  const unique = entries.filter((e) => (e.id === undefined || !seen.has(e.id)) && (seen.add(e.id), true));
  return { count, entries: unique.slice(0, max) };
}

function mainCurrency(entries: Entry[]): string | undefined {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const code = typeof e.currency === "object" && e.currency ? e.currency.code : typeof e.currency === "string" ? e.currency : undefined;
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export const totalsTools = [
  defineTool({
    name: "entry_totals",
    title: "Document amounts by third party, month, status or type",
    description:
      "Sum the amounts of every document matching the filters (same filters as list_entries) and group them: by third party (default, e.g. top suppliers), document month, month added, status group or type. One call replaces paging through list_entries. Amounts are converted_total: total including VAT in the organisation currency. Each group gives count, total, share and its largest document (to spot outliers such as misdated or misread invoices). Documents in the trash are left out unless includeDeleted=true.",
    toolset: "entries",
    access: "read",
    input: {
      ...entryFilters,
      groupBy: z.enum(GROUP_BY).optional().describe("provider (default), month (document date), added_month, status, type"),
      top: z.number().int().min(1).max(100).optional().describe("Number of groups to return (default 15)"),
      maxDocuments: z
        .number()
        .int()
        .min(100)
        .max(5000)
        .optional()
        .describe(`Most recently added documents to sum at most (default ${DEFAULT_MAX_DOCUMENTS}, max 5000)`),
      includeDeleted: z.boolean().optional().describe("Also count documents in the trash"),
    },
    handler: async (args, client) => {
      const dates = await resolveDateRange(client, args);
      const query = entryFilterQuery(args, dates, client.timeZone);
      const max = args.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
      const { count, entries } = await fetchAll(client, query, max);
      const kept = args.includeDeleted ? entries : entries.filter((e) => !e.is_deleted);
      const by = args.groupBy ?? "provider";
      const groups = aggregate(kept, by, client.timeZone);
      const total = round2(kept.reduce((s, e) => s + entryAmount(e), 0));
      const top = args.top ?? 15;
      const shown = groups.slice(0, top).map((g) => ({ ...g, share: total !== 0 ? `${((g.total / total) * 100).toFixed(1)}%` : undefined }));
      const rest = groups.slice(top);
      const complete = entries.length >= count;
      return {
        ...(dates.from || dates.to ? { dateRange: dates } : {}),
        ...(args.addedFrom || args.addedTo ? { addedRange: { from: args.addedFrom, to: args.addedTo } } : {}),
        groupBy: by,
        matchingDocuments: count,
        summedDocuments: kept.length,
        ...(entries.length !== kept.length ? { leftOutDeleted: entries.length - kept.length } : {}),
        complete,
        amount: "converted_total (incl. VAT, organisation currency)",
        currency: mainCurrency(kept),
        total,
        groups: shown,
        ...(rest.length > 0
          ? { others: { groups: rest.length, count: rest.reduce((s, g) => s + g.count, 0), total: round2(rest.reduce((s, g) => s + g.total, 0)) } }
          : {}),
        ...(complete
          ? {}
          : { note: `Only the ${entries.length} most recently added of ${count} matching documents were summed: narrow the filters (dates) or raise maxDocuments (max 5000).` }),
      };
    },
  }),
];
