import { z } from "zod";
import { boolQuery, compact, definedOnly, listPage } from "../format.js";
import { defineTool, id, ordering, pagination, paymentMethod, providerType, relationId, search } from "./common.js";

export const PROVIDER_SUMMARY = [
  "id",
  "name",
  "code",
  "type",
  "default_category",
  "default_vat_rate",
  "default_method",
  "default_duedate_delta",
  "balance",
  "entries_count",
  "transactions_count",
  "last_used_date",
  "is_archived",
  "sirens_list",
] as const;

const providerFields = {
  code: z.string().min(1).optional().describe("Accounting code (third-party account)"),
  type: providerType.optional(),
  address: z.string().min(1).optional().describe("Postal address"),
  iban: z.string().min(1).optional().describe("IBAN"),
  bic: z.string().min(1).optional().describe("BIC"),
  defaultCategory: relationId("Default accounting category (see list_categories)").optional(),
  defaultVatRate: z.number().min(0).max(100).optional().describe("Default VAT rate in percent, e.g. 20"),
  defaultMethod: paymentMethod.optional().describe("Default payment method"),
  defaultDuedateDelta: z.number().int().min(0).optional().describe("Default payment term in days after the invoice date"),
  sirens: z.array(z.string().regex(/^\d{9}$/, "SIREN = 9 digits")).optional().describe("SIREN numbers of the company"),
};

type ProviderFieldArgs = { [K in keyof typeof providerFields]?: z.infer<(typeof providerFields)[K]> };

function providerBody(args: ProviderFieldArgs & { name?: string; isArchived?: boolean }) {
  return definedOnly({
    name: args.name,
    code: args.code,
    type: args.type,
    address: args.address,
    iban: args.iban,
    bic: args.bic,
    default_category: args.defaultCategory,
    default_vat_rate: args.defaultVatRate,
    default_method: args.defaultMethod,
    default_duedate_delta: args.defaultDuedateDelta,
    use_default_duedate_delta: args.defaultDuedateDelta !== undefined ? true : undefined,
    sirens_list: args.sirens,
    is_archived: args.isArchived,
  });
}

export const providerTools = [
  defineTool({
    name: "list_providers",
    title: "List third parties",
    description:
      "List third parties (suppliers, customers, employees, others) with their accounting code, defaults, balance and document count. Search by name or filter by type.",
    toolset: "providers",
    access: "read",
    input: {
      search,
      type: providerType.optional(),
      code: z.string().min(1).optional().describe("Exact accounting code"),
      archived: z.boolean().optional().describe("Only archived (true) or active (false) third parties"),
      ordering,
      ...pagination,
    },
    handler: (args, client) =>
      listPage(client, "/providers/", args, PROVIDER_SUMMARY, {
        search: args.search,
        type: args.type,
        code: args.code,
        is_archived: boolQuery(args.archived),
        ordering: args.ordering,
      }),
  }),

  defineTool({
    name: "get_provider",
    title: "Get a third party",
    description: "Get every field of one third party: defaults (category, VAT, payment method, term, tags), bank details, SIRENs, balance.",
    toolset: "providers",
    access: "read",
    input: { providerId: id("Provider") },
    handler: async (args, client) => compact(await client.get(`/providers/${args.providerId}/`)),
  }),

  defineTool({
    name: "create_provider",
    title: "Create a third party",
    description: "Create a third party (supplier, customer, employee or other). Changes real data: only when the user explicitly asks.",
    toolset: "providers",
    access: "write",
    input: {
      name: z.string().min(1).describe("Name"),
      ...providerFields,
    },
    // `code` is required by the API but nullable.
    handler: async (args, client) => compact(await client.post("/providers/", { code: null, ...providerBody(args) })),
  }),

  defineTool({
    name: "update_provider",
    title: "Update a third party",
    description:
      "Update fields of a third party (only the fields you pass are changed), or archive/unarchive it. Default tags and category only apply to new documents. Changes real data: only when the user explicitly asks.",
    toolset: "providers",
    access: "write",
    idempotent: true,
    input: {
      providerId: id("Provider"),
      name: z.string().min(1).optional().describe("Name"),
      ...providerFields,
      isArchived: z.boolean().optional().describe("Archive (true) or unarchive (false)"),
    },
    handler: async (args, client) => compact(await client.patch(`/providers/${args.providerId}/`, providerBody(args))),
  }),
];
