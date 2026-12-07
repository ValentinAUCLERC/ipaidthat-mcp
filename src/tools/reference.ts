import { z } from "zod";
import { boolQuery, compact, listPage } from "../format.js";
import { defineTool, ordering, pagination, search } from "./common.js";

const CATEGORY_SUMMARY = ["id", "code", "name", "main_category", "accounting_name", "accounting_external_id", "is_vat"] as const;
const TAG_SUMMARY = ["id", "name"] as const;
const EXPENSE_USER_SUMMARY = ["id", "name", "first_name", "last_name", "email", "monthly_budget", "monthly_spending", "allow_ik"] as const;

export const referenceTools = [
  defineTool({
    name: "list_categories",
    title: "List accounting categories",
    description:
      "List the accounting categories (chart of accounts as used by iPaidThat: code, name, accounting account). Use the ID to filter documents or to categorise one.",
    toolset: "reference",
    access: "read",
    input: {
      search,
      sales: z.boolean().optional().describe("Only sales (true) or purchase (false) categories"),
      vat: z.boolean().optional().describe("Only VAT (true) or non-VAT (false) categories"),
      ...pagination,
    },
    handler: (args, client) =>
      listPage(client, "/categories/", args, CATEGORY_SUMMARY, {
        search: args.search,
        is_sales: boolQuery(args.sales),
        is_vat: boolQuery(args.vat),
      }),
  }),

  defineTool({
    name: "list_tags",
    title: "List tags",
    description: "List the tags (analytic labels) of the organisation, with their IDs.",
    toolset: "reference",
    access: "read",
    input: { search },
    handler: (args, client) => listPage(client, "/tags/", { pageSize: 50 }, TAG_SUMMARY, { search: args.search }, "none"),
  }),

  defineTool({
    name: "create_tag",
    title: "Create a tag",
    description: "Create a tag. Changes real data: only when the user explicitly asks.",
    toolset: "reference",
    access: "write",
    input: { name: z.string().min(1).describe("Tag name") },
    handler: async (args, client) => compact(await client.post("/tags/", { name: args.name })),
  }),

  defineTool({
    name: "list_expense_users",
    title: "List expense-report users",
    description: "List the people who submit expense reports (notes de frais), with budget and mileage-allowance settings.",
    toolset: "reference",
    access: "read",
    input: { search, ordering },
    handler: (args, client) =>
      listPage(client, "/expense-users/", { pageSize: 50 }, EXPENSE_USER_SUMMARY, { search: args.search, ordering: args.ordering }, "none"),
  }),
];
