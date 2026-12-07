import { z } from "zod";
import type { IPaidThatClient, QueryValue } from "../client.js";
import { dayBoundary, localDay } from "../dates.js";
import { boolQuery, compact, definedOnly, listPageWithRaw, type ListResult } from "../format.js";
import { defineTool, id, isoDate, pagination, paymentMethod, providerType, relationId, search } from "./common.js";

export const ENTRY_SUMMARY = [
  "id",
  "date",
  "label",
  "provider",
  "provider_computed_name",
  "invoice_number",
  "type",
  "total",
  "converted_total",
  "currency",
  "amount_to_pay",
  "duedate",
  "status",
  "status_group",
  "status_description",
  "is_verified",
  "marked_as_to_pay",
  "paid_by_me",
  "expense_user",
  "source",
  "is_duplicate",
  "is_deleted",
  "alerts",
] as const;

/** Status groups returned by /entries/filter_choices_status/ (checked on a live account). */
export const STATUS_GROUPS = ["TO_TREAT", "TO_APPROVE", "TO_ASSOCIATE", "TO_PAY", "VALIDATED", "DELETED", "CANCELLED", "REJECTED"] as const;

/**
 * Sort fields the API really applies (checked on a live account). Unknown fields such as
 * "date" are silently ignored by the API, which then returns the oldest documents first.
 */
export const ENTRY_ORDERINGS = [
  "-creation_date",
  "creation_date",
  "-duedate",
  "duedate",
  "-total",
  "total",
  "-amount_to_pay",
  "amount_to_pay",
  "label",
  "-label",
] as const;

/** Filters shared by list_entries and entry_stats. */
export const entryFilters = {
  search,
  type: z.enum(["Debit", "Credit"]).optional().describe("Debit = expense / purchase, Credit = revenue / sale"),
  statusGroup: z.enum(STATUS_GROUPS).optional().describe("Status group"),
  status: z
    .string()
    .min(1)
    .optional()
    .describe('Exact stored status, finer than statusGroup (e.g. "PAID", "VALIDATED", "TO_TREAT")'),
  datePeriod: z
    .string()
    .min(1)
    .optional()
    .describe("Named document-date period: this_month, last_month, current_year, last_year, last_two_fiscal_years"),
  dateFrom: isoDate.optional().describe("Document date on or after (YYYY-MM-DD)"),
  dateTo: isoDate.optional().describe("Document date on or before (YYYY-MM-DD)"),
  dueFrom: isoDate.optional().describe("Due date on or after (YYYY-MM-DD)"),
  dueTo: isoDate.optional().describe("Due date on or before (YYYY-MM-DD)"),
  addedFrom: isoDate.optional().describe("Added to iPaidThat on or after this day (YYYY-MM-DD, organisation time zone)"),
  addedTo: isoDate.optional().describe("Added to iPaidThat on or before this day (YYYY-MM-DD, organisation time zone)"),
  provider: relationId("Third party (list_providers)").optional(),
  providerType: providerType.optional(),
  expenseUser: relationId("Expense-report user (list_expense_users)").optional(),
  includedTag: relationId("With this tag (list_tags)").optional(),
  excludedTag: relationId("Without this tag (list_tags)").optional(),
  paymentMethod: paymentMethod.optional(),
  toPay: z.boolean().optional().describe("Still to be paid (true) or not (false)"),
  markedAsToPay: z.boolean().optional().describe("Marked as to pay (true) or not (false)"),
  fFilter: z
    .string()
    .min(1)
    .optional()
    .describe(
      "UI quick filter, e.g. f_purchase_invoice, f_sale_invoice, f_expense_note, f_past_due, f_not_fully_paid, f_no_cat, f_duplicate (all values: list_entry_filter_choices f_filter)",
    ),
  associatedUser: relationId("Associated user (list_entry_filter_choices associated_user)").optional(),
  mentionedUser: relationId("Mentioned user (list_entry_filter_choices mentioned_user)").optional(),
};

type EntryFilterArgs = { [K in keyof typeof entryFilters]?: z.infer<(typeof entryFilters)[K]> };

export type DateRange = { from?: string; to?: string };

/**
 * iPaidThat's own `date_period` filter only applies the START of the period (last_month also
 * returns this month's documents), so named periods are turned into explicit bounds read from
 * the period choices endpoint. Explicit dateFrom/dateTo win over the period's bounds.
 */
export async function resolveDateRange(client: IPaidThatClient, args: EntryFilterArgs): Promise<DateRange> {
  let from = args.dateFrom;
  let to = args.dateTo;
  if (args.datePeriod) {
    const periods = (await client.get(FILTER_CHOICES.date_period)) as Record<string, { dates?: unknown }> | null;
    const dates = periods?.[args.datePeriod]?.dates;
    if (!Array.isArray(dates) || typeof dates[0] !== "string") {
      throw new Error(`Unknown datePeriod "${args.datePeriod}". Valid values: ${Object.keys(periods ?? {}).join(", ")}.`);
    }
    from ??= dates[0];
    to ??= typeof dates[1] === "string" ? dates[1] : undefined;
  }
  return { from, to };
}

export function entryFilterQuery(
  args: EntryFilterArgs,
  dates: DateRange = { from: args.dateFrom, to: args.dateTo },
  timeZone = "Europe/Paris",
): Record<string, QueryValue> {
  return {
    search: args.search,
    type: args.type,
    status_group: args.statusGroup,
    stored_status: args.status,
    // django-filter range filters take <name>_after / <name>_before (checked on a live account).
    date_after: dates.from,
    date_before: dates.to,
    duedate_after: args.dueFrom,
    duedate_before: args.dueTo,
    // Date added (a date-time field): send whole local days with their offset.
    created_after: args.addedFrom ? dayBoundary(args.addedFrom, timeZone, false) : undefined,
    created_before: args.addedTo ? dayBoundary(args.addedTo, timeZone, true) : undefined,
    provider: args.provider,
    provider_type: args.providerType,
    expense_user: args.expenseUser,
    included_tag: args.includedTag,
    excluded_tag: args.excludedTag,
    payment_method: args.paymentMethod,
    to_pay: boolQuery(args.toPay),
    marked_as_to_pay: boolQuery(args.markedAsToPay),
    f_filter: args.fFilter,
    associated_user: args.associatedUser,
    mentioned_user: args.mentionedUser,
  };
}

/** Safety net: if the API ever stops applying a date bound, say so instead of returning wrong data. */
export function checkDateRanges(
  result: ListResult,
  dates: DateRange,
  due: DateRange,
  raw: unknown[],
  added: DateRange = {},
  timeZone = "Europe/Paris",
): ListResult {
  const out = (field: string, from?: string, to?: string, toDay: (v: string) => string = (v) => v.slice(0, 10)) =>
    (from || to) &&
    raw.some((item) => {
      const v = (item as Record<string, unknown> | null)?.[field];
      if (typeof v !== "string") return false;
      const day = toDay(v);
      return (from !== undefined && day < from) || (to !== undefined && day > to);
    });
  const ignored = [
    out("date", dates.from, dates.to) ? "document date" : null,
    out("duedate", due.from, due.to) ? "due date" : null,
    out("creation_date", added.from, added.to, (v) => localDay(v, timeZone)) ? "date added" : null,
  ].filter(Boolean);
  if (ignored.length === 0) return result;
  return {
    ...result,
    note: `Warning: the API returned entries outside the requested ${ignored.join(" and ")} range, so it did not apply that filter. Filter the items yourself.`,
  };
}

/** List payloads nest the third party and the currency: keep their ID and code only. */
export function flattenEntry(item: unknown): unknown {
  if (!item || typeof item !== "object") return item;
  const out = { ...(item as Record<string, unknown>) };
  const provider = out.provider;
  if (provider && typeof provider === "object" && "id" in provider) out.provider = (provider as { id: unknown }).id;
  const currency = out.currency;
  if (currency && typeof currency === "object" && "code" in currency) out.currency = (currency as { code: unknown }).code;
  return out;
}

const STATS_DEFAULT_MONTHS = 24;

/**
 * /entries/stats/ returns {GROUP: {"YYYY-MM": count, …, total: count}} with unsorted months.
 * Turn it into totals per group plus rows per month, newest first.
 */
export function shapeStats(data: unknown, months: number | null): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return compact(data);
  const groups = Object.entries(data as Record<string, unknown>).filter(
    (e): e is [string, Record<string, unknown>] => !!e[1] && typeof e[1] === "object" && !Array.isArray(e[1]),
  );
  const totals: Record<string, unknown> = {};
  const monthSet = new Set<string>();
  for (const [group, values] of groups) {
    totals[group] = values.total;
    for (const k of Object.keys(values)) if (/^\d{4}-\d{2}$/.test(k)) monthSet.add(k);
  }
  const all = [...monthSet].sort().reverse();
  const kept = months === null ? all : all.slice(0, months);
  const byMonth = kept.map((month) => {
    const row: Record<string, unknown> = { month };
    for (const [group, values] of groups) {
      const v = values[month];
      if (typeof v === "number" && v !== 0) row[group] = v;
    }
    return row;
  });
  return {
    unit: "number of documents",
    totals,
    byMonth,
    ...(kept.length < all.length
      ? { note: `Only the ${kept.length} most recent of ${all.length} months are listed; pass dateFrom/dateTo or datePeriod for other months. totals cover every month.` }
      : {}),
  };
}

/** Choice endpoints of the filters that are not fixed lists in the tool schema. */
const FILTER_CHOICES = {
  f_filter: "/entries/filter_choices_f_filter/",
  date_period: "/entries/filter_choices_date_period/",
  status: "/entries/filter_choices_status/",
  associated_user: "/entries/filter_choices_associated_user/",
  expense_user: "/entries/filter_choices_expense_user/",
  mentioned_user: "/users/filter_choices_mentioned_users/",
} as const;

const ENTRY_ACTIONS = {
  validate: "validate",
  approve: "approve",
  reject: "reject",
  mark_as_paid: "mark_as_paid",
  unmark_as_paid: "unmark_as_paid",
  mark_as_to_pay: "mark_as_to_pay",
  unmark_as_to_pay: "unmark_as_to_pay",
  restore: "restore",
} as const;

/** Unwraps a DRF page when an endpoint documented as paginated returns one. */
function unwrap(data: unknown): unknown {
  if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as { results?: unknown }).results)) {
    return compact((data as { results: unknown[] }).results);
  }
  return compact(data);
}

/** Echo the effective date bounds so the model can quote them. */
function rangeEcho(dates: DateRange, added: DateRange): { dateRange?: DateRange; addedRange?: DateRange } {
  return {
    ...(dates.from || dates.to ? { dateRange: dates } : {}),
    ...(added.from || added.to ? { addedRange: added } : {}),
  };
}

async function listEntries(
  client: IPaidThatClient,
  args: EntryFilterArgs & { page?: number; pageSize?: number; full?: boolean; ordering?: string },
): Promise<ListResult> {
  const dates = await resolveDateRange(client, args);
  // The raw items keep the dates even when the summary is cut: check the filters on them.
  const { result, raw } = await listPageWithRaw(
    client,
    "/entries/",
    args,
    ENTRY_SUMMARY,
    // Without an explicit order the API returns the OLDEST documents first. "-id" breaks ties,
    // otherwise documents sharing a sort value move between pages.
    { ...entryFilterQuery(args, dates, client.timeZone), ordering: `${args.ordering ?? "-creation_date"},-id` },
    "offset",
  );
  const shaped = args.full ? result : { ...result, items: result.items.map(flattenEntry) };
  const added = { from: args.addedFrom, to: args.addedTo };
  const withRange = { ...shaped, ...rangeEcho(dates, added) };
  return checkDateRanges(withRange, dates, { from: args.dueFrom, to: args.dueTo }, raw, added, client.timeZone);
}

export const entryTools = [
  defineTool({
    name: "list_entries",
    title: "List documents (entries)",
    description:
      "List iPaidThat documents (\"entries\"): purchase and sales invoices, receipts and expense reports. Summary per entry: date, label, third party (provider ID + provider_computed_name), type (Debit = expense, Credit = revenue), totals, currency, amount to pay, status, validation and payment flags. Filter by text, type, status, document or due dates, third party, tag, expense user, payment state, UI quick filter. Default order: most recently added first (the API cannot sort by document date). totalItems is the exact count of matching documents.",
    toolset: "entries",
    access: "read",
    input: {
      ...entryFilters,
      ordering: z
        .enum(ENTRY_ORDERINGS)
        .optional()
        .describe("Sort (default -creation_date = most recently added). Sorting by document date is not supported by the API."),
      ...pagination,
    },
    handler: (args, client) => listEntries(client, args),
  }),

  defineTool({
    name: "get_entry",
    title: "Get a document",
    description:
      "Get every field of one document (entry): amounts, VAT, third party, category, tags, payment method, approvals, alerts, duplicates, linked bank transactions and attachment.",
    toolset: "entries",
    access: "read",
    input: { entryId: id("Entry") },
    handler: async (args, client) => compact(await client.get(`/entries/${args.entryId}/`)),
  }),

  defineTool({
    name: "get_entry_payment_information",
    title: "Get payment information of a document",
    description: "Get the payment information of a document (beneficiary, IBAN, amount, due date) as iPaidThat prepares it for paying the supplier.",
    toolset: "entries",
    access: "read",
    input: { entryId: id("Entry") },
    handler: async (args, client) => compact(await client.get(`/entries/${args.entryId}/payment_information/`)),
  }),

  defineTool({
    name: "get_entry_provider_matches",
    title: "Suggest third parties for a document",
    description: "List the third parties (suppliers/customers) iPaidThat suggests for a document, with the name it read on the document.",
    toolset: "entries",
    access: "read",
    input: { entryId: id("Entry") },
    handler: async (args, client) => compact(await client.get(`/entries/${args.entryId}/provider_matches/`)),
  }),

  defineTool({
    name: "get_entry_transaction_suggestions",
    title: "Suggest bank transactions for a document",
    description:
      "List the bank transactions iPaidThat suggests to reconcile with a document (bank reconciliation). Use a transaction ID with link_entry_transaction.",
    toolset: "entries",
    access: "read",
    input: { entryId: id("Entry") },
    handler: async (args, client) => unwrap(await client.get(`/entries/${args.entryId}/transaction_association_suggestions/`)),
  }),

  defineTool({
    name: "entry_stats",
    title: "Document statistics",
    description:
      "Counts computed by iPaidThat over the documents matching the filters (same filters as list_entries). view=summary (default): number of documents per status group (TO_TREAT, TO_ASSOCIATE, VALIDATED, DELETED…; groups overlap, so use TOTAL for the overall count) in total and per month, newest month first. view=payments: supplier payment dashboard (number of documents to pay, due soon, late, and the total amount to pay). Use it instead of paging through list_entries to count. Amount totals are not provided: sum list_entries items for those.",
    toolset: "entries",
    access: "read",
    input: {
      view: z.enum(["summary", "payments"]).optional().describe("summary (default) or payments"),
      ...entryFilters,
    },
    handler: async (args, client) => {
      const dates = await resolveDateRange(client, args);
      const query = entryFilterQuery(args, dates, client.timeZone);
      if (args.view === "payments") return compact(await client.get("/entries/payment_dashboard_metrics/", query));
      const byDate = Boolean(dates.from || dates.to || args.addedFrom || args.addedTo);
      const stats = shapeStats(await client.get("/entries/stats/", query), byDate ? null : STATS_DEFAULT_MONTHS);
      return { ...rangeEcho(dates, { from: args.addedFrom, to: args.addedTo }), ...(stats as object) };
    },
  }),

  defineTool({
    name: "list_entry_filter_choices",
    title: "Valid values of a document filter",
    description:
      "Return the valid values of a list_entries filter as the iPaidThat UI offers them: f_filter (fFilter quick filters, about 40), date_period (datePeriod, with its dates), status (status groups), associated_user, expense_user, mentioned_user (user IDs and names).",
    toolset: "entries",
    access: "read",
    input: {
      filter: z
        .enum(Object.keys(FILTER_CHOICES) as [keyof typeof FILTER_CHOICES, ...(keyof typeof FILTER_CHOICES)[]])
        .describe("Which filter"),
    },
    handler: async (args, client) => ({ filter: args.filter, choices: unwrap(await client.get(FILTER_CHOICES[args.filter])) }),
  }),

  defineTool({
    name: "update_entry",
    title: "Update a document",
    description:
      "Update fields of a document (only the fields you pass are changed). Warning: setting category REPLACES the whole accounting breakdown of the document with that single category. Changes real accounting data: only when the user explicitly asks.",
    toolset: "entries",
    access: "write",
    idempotent: true,
    input: {
      entryId: id("Entry"),
      label: z.string().min(1).optional().describe("Label"),
      invoiceNumber: z.string().min(1).optional().describe("Invoice number"),
      date: isoDate.optional().describe("Document date (YYYY-MM-DD)"),
      duedate: isoDate.optional().describe("Due date (YYYY-MM-DD)"),
      total: z.number().optional().describe("Total amount including VAT"),
      vat: z.number().optional().describe("VAT amount"),
      amountToPay: z.number().optional().describe("Amount left to pay"),
      provider: relationId("Third party (see list_providers)").optional(),
      category: relationId("Accounting category (see list_categories); replaces the whole breakdown").optional(),
      paymentMethod: paymentMethod.optional(),
      tags: z.array(z.string().min(1)).optional().describe("Tag IDs (see list_tags); replaces the document's tags"),
      expenseUser: relationId("Expense-report user (see list_expense_users)").optional(),
      paidByMe: z.boolean().optional().describe("Paid with a personal card (expense to reimburse)"),
    },
    handler: (args, client) =>
      client
        .patch(
          `/entries/${args.entryId}/`,
          definedOnly({
            label: args.label,
            invoice_number: args.invoiceNumber,
            date: args.date,
            duedate: args.duedate,
            total: args.total,
            vat: args.vat,
            amount_to_pay: args.amountToPay,
            provider: args.provider,
            category: args.category,
            payment_method: args.paymentMethod,
            tags: args.tags,
            expense_user: args.expenseUser,
            paid_by_me: args.paidByMe,
          }),
        )
        .then(compact),
  }),

  defineTool({
    name: "entry_action",
    title: "Run a workflow action on a document",
    description:
      "Run one workflow action on a document: validate, approve or reject (approval workflow), mark_as_paid / unmark_as_paid, mark_as_to_pay / unmark_as_to_pay (payment queue), restore (from the trash). Changes real data: only when the user explicitly asks.",
    toolset: "entries",
    access: "write",
    input: {
      entryId: id("Entry"),
      action: z.enum(Object.keys(ENTRY_ACTIONS) as [keyof typeof ENTRY_ACTIONS, ...(keyof typeof ENTRY_ACTIONS)[]]),
    },
    handler: async (args, client) => {
      const result = await client.post(`/entries/${args.entryId}/${ENTRY_ACTIONS[args.action]}/`, {});
      return { ok: true, entryId: args.entryId, action: args.action, result: compact(result) };
    },
  }),

  defineTool({
    name: "link_entry_transaction",
    title: "Link or unlink a bank transaction",
    description:
      "Reconcile a document with a bank transaction (or remove that link with unlink=true). Get candidate transaction IDs from get_entry_transaction_suggestions. Changes real accounting data: only when the user explicitly asks.",
    toolset: "entries",
    access: "write",
    input: {
      entryId: id("Entry"),
      transactionId: id("Bank transaction"),
      unlink: z.boolean().optional().describe("Remove the link instead of creating it"),
    },
    handler: async (args, client) => {
      const action = args.unlink ? "remove_associated_transaction" : "associate_transaction";
      const result = await client.post(`/entries/${args.entryId}/${action}/`, { transaction_id: args.transactionId });
      return { ok: true, entryId: args.entryId, transactionId: args.transactionId, linked: !args.unlink, result: compact(result) };
    },
  }),

  defineTool({
    name: "trash_entry",
    title: "Move a document to the trash",
    description:
      "Move a document to the iPaidThat trash (soft delete). It can be restored with entry_action action=restore until the trash is emptied. Only when the user explicitly asks.",
    toolset: "entries",
    access: "delete",
    input: { entryId: id("Entry") },
    handler: async (args, client) => {
      await client.post(`/entries/${args.entryId}/soft_delete/`, {});
      return { ok: true, entryId: args.entryId, trashed: true };
    },
  }),
];
