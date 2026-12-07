import { IPaidThatApiError, type IPaidThatClient, type QueryValue } from "./client.js";

/** Django REST Framework paginated envelope. */
export type DrfPage<T = Record<string, unknown>> = {
  count?: number;
  next?: string | null;
  previous?: string | null;
  results?: T[];
};

/** Metadata first: if a client cuts a long result, the paging info survives. */
export type ListResult = {
  page: number;
  pageSize: number;
  totalItems: number | null;
  totalPages: number | null;
  hasMore: boolean;
  items: unknown[];
  note?: string;
};

export const MAX_PAGE_SIZE = 50;
export const DEFAULT_PAGE_SIZE = 20;
const SUMMARY_STRING_MAX = 300;

/**
 * How an endpoint paginates: `offset` = limit/offset (entries, organisations),
 * `page` = page/page_size (providers, categories, exports), `none` = plain array.
 */
export type PagingStyle = "offset" | "page" | "none";

/** Drops null/undefined, empty strings, empty arrays and empty objects (recursively). */
export function compact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(compact).filter((v) => v !== undefined);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value)) {
      const v = compact(raw);
      if (v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      if (v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) {
        continue;
      }
      out[key] = v;
    }
    return out;
  }
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return value;
}

/** Keeps only `fields` and shortens long strings: list results must stay small for the model. */
export function summarize(item: unknown, fields: readonly string[]): unknown {
  if (item === null || typeof item !== "object") return item;
  const source = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const v = source[field];
    out[field] = typeof v === "string" && v.length > SUMMARY_STRING_MAX ? `${v.slice(0, SUMMARY_STRING_MAX)}…` : v;
  }
  return compact(out);
}

export function clampPageSize(n: number | undefined): number {
  if (n === undefined) return DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(n)));
}

export function toListResult(
  data: unknown,
  page: number,
  pageSize: number,
  fields: readonly string[] | null,
): ListResult {
  const shape = (item: unknown) => (fields ? summarize(item, fields) : compact(item));
  if (Array.isArray(data)) {
    return { page: 1, pageSize: data.length, totalItems: data.length, totalPages: 1, hasMore: false, items: data.map(shape) };
  }
  const envelope = (data ?? {}) as DrfPage;
  const items = Array.isArray(envelope.results) ? envelope.results : [];
  const totalItems = typeof envelope.count === "number" ? envelope.count : null;
  return {
    page,
    pageSize,
    totalItems,
    totalPages: totalItems !== null ? Math.max(1, Math.ceil(totalItems / pageSize)) : null,
    hasMore: envelope.next !== undefined ? Boolean(envelope.next) : totalItems !== null && page * pageSize < totalItems,
    items: items.map(shape),
  };
}

export type PagingArgs = { page?: number; pageSize?: number; full?: boolean };

/**
 * Fetches one page and normalises the result, whatever the endpoint's paging style.
 * The model always uses page/pageSize; offset-based endpoints get limit/offset.
 */
export async function listPage(
  client: IPaidThatClient,
  path: string,
  args: PagingArgs,
  fields: readonly string[],
  extraQuery: Record<string, QueryValue> = {},
  style: PagingStyle = "page",
): Promise<ListResult> {
  const { result } = await listPageWithRaw(client, path, args, fields, extraQuery, style);
  return result;
}

/** Same as listPage, plus the raw (unsummarised) items of the page. */
export async function listPageWithRaw(
  client: IPaidThatClient,
  path: string,
  args: PagingArgs,
  fields: readonly string[],
  extraQuery: Record<string, QueryValue> = {},
  style: PagingStyle = "page",
): Promise<{ result: ListResult; raw: unknown[] }> {
  const page = Math.max(1, Math.trunc(args.page ?? 1));
  const pageSize = clampPageSize(args.pageSize);
  const paging: Record<string, QueryValue> =
    style === "offset"
      ? { limit: pageSize, offset: (page - 1) * pageSize }
      : style === "page"
        ? { page, page_size: pageSize }
        : {};
  let data: unknown;
  try {
    data = await client.get(path, { ...extraQuery, ...paging });
  } catch (err) {
    // DRF answers 404 "Invalid page" past the last page of a page-numbered list.
    if (style === "page" && page > 1 && err instanceof IPaidThatApiError && err.status === 404) {
      return {
        result: { page, pageSize, totalItems: null, totalPages: null, hasMore: false, items: [], note: "Page out of range: there are fewer pages." },
        raw: [],
      };
    }
    throw err;
  }
  const raw = Array.isArray(data) ? data : Array.isArray((data as DrfPage | null)?.results) ? (data as DrfPage).results! : [];
  return { result: toListResult(data, page, pageSize, args.full ? null : fields), raw };
}

/** Removes undefined keys so iPaidThat does not overwrite fields the caller did not mention. */
export function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Boolean query filters as Django expects them. */
export function boolQuery(v: boolean | undefined): string | undefined {
  return v === undefined ? undefined : v ? "true" : "false";
}

/**
 * Serialises a tool result within `maxChars`. When too long, items are dropped from the end
 * of the `items` array and the result says so, instead of letting the client cut the JSON.
 */
export function serializeResult(data: unknown, maxChars: number): string {
  const text = JSON.stringify(data ?? { ok: true });
  if (text.length <= maxChars) return text;
  if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
    const obj = { ...(data as Record<string, unknown>) };
    const items = [...(obj.items as unknown[])];
    const total = items.length;
    const noteFor = (shown: number) =>
      `Result too large: only the first ${shown} of ${total} items are shown. Ask for a smaller pageSize, narrower filters or full=false.`;
    // Never overwrite a note the tool already set (e.g. an ignored-filter warning).
    const noteKey = "note" in obj ? "truncationNote" : "note";
    const render = (shown: number) =>
      JSON.stringify({ ...obj, itemsOmitted: total - shown, [noteKey]: noteFor(shown), items: items.slice(0, shown) });
    let lo = 0;
    let hi = total;
    // Binary search for the largest prefix that fits, note included.
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (render(mid).length <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    return render(lo);
  }
  return JSON.stringify({
    truncated: true,
    note: "Result too large and cut. Narrow the request (filters, fewer items, full=false).",
    partial: text.slice(0, Math.max(0, maxChars - 200)),
  });
}
