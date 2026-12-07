import { z } from "zod";
import { compact, definedOnly, listPage, summarize } from "../format.js";
import { defineTool, id, isoDate, pagination } from "./common.js";

export const EXPORT_STATUSES = {
  LE: "legacy",
  PE: "pending",
  DO: "done",
  ER: "error",
  PA: "partial",
  CA: "cancelled",
  AV: "waiting for external validation",
} as const;

const EXPORT_SUMMARY = [
  "id",
  "created",
  "modified",
  "status",
  "start_date",
  "end_date",
  "updated_after",
  "is_snapshot",
  "export_type",
  "file_format",
  "exported_by",
  "canceled_at",
] as const;

/** Export fields that are long ID lists or file links: only returned with full=true. */
const EXPORT_DETAIL = [
  ...EXPORT_SUMMARY,
  "control_checksum",
  "include_unbalanced_lines",
  "include_zero_value_lines",
  "include_expenses",
  "include_ignored_transactions",
  "include_already_exported_lines",
  "add_transactions_with_missing_doc",
  "export_document_based_accounting_entries",
  "export_transaction_based_accounting_entries",
  "exercise",
] as const;

const EXPORT_FORMATS = [
  "A3_ASESOR",
  "ACD",
  "ACD_PI_CES_BAS_SUR_FEC",
  "ACD_AVEC_PI_CES_PARAM_TRAGE_IPAIDTHAT",
  "CEGID_TRA",
  "CEGID_TRA_2_AXES_ANALYTIQUES",
  "CEGID_TRA_ANALYTIQUE",
  "CEGID_CSV_SEMICOLUMN",
  "CEGID_CSV",
  "CIEL_XIMPORT_NUM_RO_FACTURE",
  "CIEL_XIMPORT",
  "CIEL_EVOLUTION_XIMPORT",
  "COALA_EXCEL",
  "EBP",
  "EBP_SEMICOLUMN",
  "FEC_A47",
  "IBIZA_CSV",
  "INEXCOMPTA_MULTI_AXE",
  "ISACOMPTA",
  "ISACOMPTA_ECR",
  "KOALA_CSV",
  "QUADRA_TEXT",
  "QUADRATUS",
  "QUADRATUS_ANALYTIQUE_MULTILIGNE",
  "QUADRATUS_ANALYTIQUE",
  "SAGE",
  "SAGE_IPT",
  "SAGE_TEXT",
  "WINFIC",
] as const;

export type ExportLine = {
  seq?: number;
  journal?: string;
  ref?: string;
  date?: string;
  general?: string;
  aux?: string;
  label?: string;
  sens?: "D" | "C" | string;
  original_amount?: number;
  original_currency?: string;
  converted_amount?: number;
  conversion_currency?: string;
  conversion_rate?: number;
};

const MAX_LINES_PAGE = 200;

const LINE_KEYS = ["seq", "journal", "general", "sens", "label"];

/**
 * The JSON endpoint is documented as `{data: line}`. Exports run from the iPaidThat UI
 * answer `{data: {}}` (checked on a live account): no line at all.
 */
export function exportLines(payload: unknown): ExportLine[] {
  const data = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { data?: unknown }).data : payload;
  const isLine = (v: unknown) => !!v && typeof v === "object" && LINE_KEYS.some((k) => k in (v as object));
  if (Array.isArray(data)) return data.filter(isLine) as ExportLine[];
  if (isLine(data)) return [data as ExportLine];
  return [];
}

function amount(line: ExportLine): number {
  const v = line.converted_amount ?? line.original_amount;
  return typeof v === "number" && Number.isFinite(v) ? v : Number(v ?? 0) || 0;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export const exportTools = [
  defineTool({
    name: "list_exports",
    title: "List accounting exports",
    description: `List accounting exports with status (${Object.entries(EXPORT_STATUSES)
      .map(([k, v]) => `${k} = ${v}`)
      .join(", ")}), period and whether it was a snapshot.`,
    toolset: "exports",
    access: "read",
    input: {
      status: z.enum(Object.keys(EXPORT_STATUSES) as [keyof typeof EXPORT_STATUSES, ...(keyof typeof EXPORT_STATUSES)[]]).optional(),
      startDate: isoDate.optional().describe("Export period start (YYYY-MM-DD)"),
      endDate: isoDate.optional().describe("Export period end (YYYY-MM-DD)"),
      ...pagination,
    },
    handler: (args, client) =>
      listPage(client, "/custom-export/", args, EXPORT_SUMMARY, {
        status: args.status,
        start_date: args.startDate,
        end_date: args.endDate,
      }),
  }),

  defineTool({
    name: "get_export",
    title: "Get an accounting export",
    description:
      "Get the status and settings of one accounting export. full=true adds the file download links (accounting_file, accounting_bulk) and the exported/failed ID lists.",
    toolset: "exports",
    access: "read",
    input: {
      exportId: id("Export"),
      full: z.boolean().optional().describe("Include ID lists and file links (large)"),
    },
    handler: async (args, client) => {
      const data = await client.get(`/custom-export/${args.exportId}/`);
      return args.full ? compact(data) : summarize(data, EXPORT_DETAIL);
    },
  }),

  defineTool({
    name: "get_export_lines",
    title: "Read the accounting lines of an export",
    description:
      "Read the accounting lines (journal, date, general account, third-party account, label, debit/credit, amount) of a finished export, with debit/credit totals, when iPaidThat provides them in JSON (exports run from the UI usually do not: the tool then says so). Filter by account prefix (e.g. \"401\" suppliers, \"6\" expenses) or journal; lines are paged.",
    toolset: "exports",
    access: "read",
    input: {
      exportId: id("Export"),
      account: z.string().min(1).optional().describe("Only lines whose general or auxiliary account starts with this prefix"),
      journal: z.string().min(1).optional().describe("Only lines of this journal code"),
      page: z.number().int().min(1).optional().describe("Page number, starting at 1 (default 1)"),
      pageSize: z.number().int().min(1).max(MAX_LINES_PAGE).optional().describe(`Lines per page (default 100, max ${MAX_LINES_PAGE})`),
    },
    handler: async (args, client) => {
      const all = exportLines(await client.get(`/custom-export/${args.exportId}/json/`));
      const lines = all.filter(
        (l) =>
          (!args.account || String(l.general ?? "").startsWith(args.account) || String(l.aux ?? "").startsWith(args.account)) &&
          (!args.journal || l.journal === args.journal),
      );
      let debit = 0;
      let credit = 0;
      for (const l of lines) {
        if (l.sens === "D") debit += amount(l);
        else if (l.sens === "C") credit += amount(l);
      }
      if (all.length === 0) {
        return {
          exportId: args.exportId,
          totalLines: 0,
          note: "iPaidThat returned no accounting lines in JSON for this export. Exports run from the iPaidThat UI (ACD, FEC…) only provide a file: get_export with full=true gives its download link (accounting_file, opens with an iPaidThat login).",
        };
      }
      const page = args.page ?? 1;
      const pageSize = args.pageSize ?? 100;
      const start = (page - 1) * pageSize;
      return {
        exportId: args.exportId,
        totalLines: lines.length,
        totals: { debit: round2(debit), credit: round2(credit), balance: round2(debit - credit) },
        currency: lines[0]?.conversion_currency ?? lines[0]?.original_currency,
        page,
        pageSize,
        hasMore: start + pageSize < lines.length,
        items: lines.slice(start, start + pageSize).map(compact),
      };
    },
  }),

  defineTool({
    name: "create_export",
    title: "Create a snapshot accounting export",
    description:
      "Start an accounting export for a period, always as a SNAPSHOT: it does not mark lines as exported, does not conflict with the exports run from the iPaidThat UI and does not trigger the automatic transfer to the accounting software. The export runs in the background: poll get_export until status is DO, then read it with get_export_lines.",
    toolset: "exports",
    access: "write",
    input: {
      startDate: isoDate.describe("Period start (YYYY-MM-DD)"),
      endDate: isoDate.describe("Period end (YYYY-MM-DD)"),
      updatedAfter: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "Expected YYYY-MM-DDTHH:MM:SSZ")
        .optional()
        .describe("Only entries from documents/transactions modified after this UTC time (YYYY-MM-DDTHH:MM:SSZ)"),
      exportFormat: z.enum(EXPORT_FORMATS).optional().describe("Accounting software format (default: the organisation's setting)"),
      fileFormat: z.enum(["csv", "text", "xlsx"]).optional().describe("File format (default: the organisation's setting)"),
      includeDocuments: z.boolean().optional().describe("Include invoices (default: the organisation's export settings)"),
      includeTransactions: z.boolean().optional().describe("Include bank transactions (default: the organisation's export settings)"),
      includeExpenses: z.boolean().optional().describe("Include expense reports (default: the organisation's export settings)"),
      includeAlreadyExportedLines: z.boolean().optional().describe("Also include lines already exported before"),
    },
    handler: async (args, client) => {
      if (args.startDate > args.endDate) throw new Error("startDate must be on or before endDate.");
      const created = await client.post(
        "/custom-export/",
        definedOnly({
          start_date: args.startDate,
          end_date: args.endDate,
          updated_after: args.updatedAfter,
          export_format: args.exportFormat,
          file_format: args.fileFormat,
          is_snapshot: true,
          include_documents: args.includeDocuments,
          include_transactions: args.includeTransactions,
          include_expenses: args.includeExpenses,
          include_already_exported_lines: args.includeAlreadyExportedLines,
        }),
      );
      return {
        export: compact(created),
        next: "Poll get_export with this export's id until status is DO, then call get_export_lines.",
      };
    },
  }),
];
