import { z } from "zod";
import type { IPaidThatClient, QueryValue } from "../client.js";
import { boolQuery, compact, definedOnly, listPageWithRaw, type ListResult } from "../format.js";
import { defineTool, id, isoDate, ordering, pagination, paymentMethod, relationId, search } from "./common.js";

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

/** Filters shared by list_entries and entry_stats. */
export const entryFilters = {
  search,
  type: z
    .string()
    .min(1)
    .optional()
    .describe('Entry type: "Debit" = expense / purchase, "Credit" = revenue / sale'),
  statusGroup: z
    .string()
    .min(1)
    .optional()
    .describe("Status group (values: list_entry_filter_choices status)"),
  status: z
    .string()
    .min(1)
    .optional()
    .describe("Exact status (values: list_entry_filter_choices status)"),
  datePeriod: z
    .string()
    .min(1)
    .optional()
    .describe("Predefined date period (values: list_entry_filter_choices date_period)"),
  dateFrom: isoDate.optional().describe("Document date on or after (YYYY-MM-DD)"),
  dateTo: isoDate.optional().describe("Document date on or before (YYYY-MM-DD)"),
  dueFrom: isoDate.optional().describe("Due date on or after (YYYY-MM-DD)"),
  dueTo: isoDate.optional().describe("Due date on or before (YYYY-MM-DD)"),
  provider: relationId("Third party (list_providers)").optional(),
  providerType: z
    .string()
    .min(1)
    .optional()
    .describe("Third-party kind (values: list_entry_filter_choices provider_type)"),
  category: relationId("Category (list_categories)").optional(),
  expenseUser: relationId("Expense-report user (list_expense_users)").optional(),
  includedTag: z.string().min(1).optional().describe("With this tag ID (list_tags)"),
  excludedTag: z.string().min(1).optional().describe("Without this tag ID (list_tags)"),
  paymentMethod: z
    .string()
    .min(1)
    .optional()
    .describe("Payment method (values: list_entry_filter_choices payment_method)"),
  toPay: z.boolean().optional().describe("Still to be paid (true) or not (false)"),
  markedAsToPay: z.boolean().optional().describe("Marked as to pay (true) or not (false)"),
  fFilter: z
    .string()
    .min(1)
    .optional()
    .describe("UI quick filter (values: list_entry_filter_choices f_filter)"),
  associatedUser: relationId("Associated user (list_entry_filter_choices associated_user)").optional(),
  mentionedUser: relationId("Mentioned user (list_entry_filter_choices mentioned_user)").optional(),
};

type EntryFilterArgs = { [K in keyof typeof entryFilters]?: z.infer<(typeof entryFilters)[K]> };

export function entryFilterQuery(args: EntryFilterArgs): Record<string, QueryValue> {
  return {
    search: args.search,
    type: args.type,
    status_group: args.statusGroup,
    stored_status: args.status,
    date_period: args.datePeriod,
    // django-filter range filters take <name>_after / <name>_before.
    date_after: args.dateFrom,
    date_before: args.dateTo,
    duedate_after: args.dueFrom,
    duedate_before: args.dueTo,
    provider: args.provider,
    provider_type: args.providerType,
    category: args.category,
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

/**
 * The public API spec does not document the date range parameters. If the server ignored
 * them, the page would contain out-of-range entries: say so instead of returning wrong data.
 */
export function checkDateRanges(result: ListResult, args: EntryFilterArgs, raw: unknown[]): ListResult {
  const out = (field: string, from?: string, to?: string) =>
    (from || to) &&
    raw.some((item) => {
      const v = (item as Record<string, unknown> | null)?.[field];
      if (typeof v !== "string") return false;
      const day = v.slice(0, 10);
      return (from !== undefined && day < from) || (to !== undefined && day > to);
    });
  const ignored = [
    out("date", args.dateFrom, args.dateTo) ? "dateFrom/dateTo" : null,
    out("duedate", args.dueFrom, args.dueTo) ? "dueFrom/dueTo" : null,
  ].filter(Boolean);
  if (ignored.length === 0) return result;
  return {
    ...result,
    note: `Warning: the API returned entries outside the requested ${ignored.join(" and ")} range, so it did not apply that filter. Use datePeriod (list_entry_filter_choices filter=date_period) or filter the items yourself.`,
  };
}

const FILTER_CHOICES = {
  status: "/entries/filter_choices_status/",
  date_period: "/entries/filter_choices_date_period/",
  f_filter: "/entries/filter_choices_f_filter/",
  payment_method: "/entries/filter_choices_payment_method/",
  provider_type: "/entries/filter_choices_provider_type/",
  associated_user: "/entries/filter_choices_associated_user/",
  expense_user: "/entries/filter_choices_expense_user/",
  entry_type: "/entries/choices_entry_type/",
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

async function listEntries(
  client: IPaidThatClient,
  args: EntryFilterArgs & { page?: number; pageSize?: number; full?: boolean; ordering?: string },
): Promise<ListResult> {
  // The raw items keep the dates even when the summary is cut: check the filters on them.
  const { result, raw } = await listPageWithRaw(
    client,
    "/entries/",
    args,
    ENTRY_SUMMARY,
    { ...entryFilterQuery(args), ordering: args.ordering },
    "offset",
  );
  return checkDateRanges(result, args, raw);
}

export const entryTools = [
  defineTool({
    name: "list_entries",
    title: "List documents (entries)",
    description:
      "List iPaidThat documents (\"entries\"): purchase and sales invoices, receipts and expense reports. Summary per entry: date, label, third party, number, type (Debit = expense, Credit = revenue), totals, amount to pay, due date, status, validation and payment flags. Filter by text, type, status, dates, third party, category, tag, expense user, payment state. Use list_entry_filter_choices to get valid values for status, datePeriod, fFilter, paymentMethod and providerType.",
    toolset: "entries",
    access: "read",
    input: { ...entryFilters, ordering, ...pagination },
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
      "Aggregates computed by iPaidThat over the documents matching the filters (same filters as list_entries). view=summary (default) gives the document statistics, view=payments the supplier payment dashboard (to pay, overdue, scheduled…). Prefer this to paging through list_entries for totals.",
    toolset: "entries",
    access: "read",
    input: {
      view: z.enum(["summary", "payments"]).optional().describe("summary (default) or payments"),
      ...entryFilters,
    },
    handler: async (args, client) => {
      const path = args.view === "payments" ? "/entries/payment_dashboard_metrics/" : "/entries/stats/";
      return compact(await client.get(path, entryFilterQuery(args)));
    },
  }),

  defineTool({
    name: "list_entry_filter_choices",
    title: "Valid values of a document filter",
    description:
      "Return the valid values of a list_entries filter, as offered by the iPaidThat UI: status (status/statusGroup), date_period (datePeriod), f_filter (fFilter), payment_method, provider_type, associated_user, expense_user, mentioned_user, entry_type.",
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
