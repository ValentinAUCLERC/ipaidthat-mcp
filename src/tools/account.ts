import { compact, listPage, summarize } from "../format.js";
import { defineTool, ordering, pagination, search } from "./common.js";

const ORGANISATION_SUMMARY = [
  "id",
  "name",
  "siren",
  "vat_number",
  "vat_regime",
  "vat_on_debits",
  "country",
  "is_active",
  "pdp_status",
  "is_electronic_invoice_enabled",
  "is_einvoice_import_enabled",
  "can_create_invoice",
] as const;

const USER_SUMMARY = ["id", "username", "email", "full_name", "first_name", "last_name"] as const;

function first(data: unknown): unknown {
  return Array.isArray(data) ? data[0] : data;
}

export const accountTools = [
  defineTool({
    name: "get_account",
    title: "Current user and organisation",
    description:
      "Who the API token acts as and on which organisation: current user and loaded organisation (name, SIREN, VAT regime, e-invoicing status). Call it first when the context is unclear.",
    toolset: "account",
    access: "read",
    input: {},
    handler: async (_args, client) => {
      const [user, organisation] = await Promise.allSettled([
        client.get("/users/current/"),
        client.get("/organisations/loaded/"),
      ]);
      const reason = (r: PromiseRejectedResult) => (r.reason instanceof Error ? r.reason.message : String(r.reason));
      if (user.status === "rejected" && organisation.status === "rejected") throw user.reason;
      return compact({
        user: user.status === "fulfilled" ? summarize(first(user.value), USER_SUMMARY) : { error: reason(user) },
        organisation:
          organisation.status === "fulfilled"
            ? summarize(organisation.value, ORGANISATION_SUMMARY)
            : { error: reason(organisation) },
      });
    },
  }),

  defineTool({
    name: "list_organisations",
    title: "List organisations",
    description:
      "List the organisations (companies) this account can access, e.g. for an accounting firm. The API works on the loaded one (see get_account).",
    toolset: "account",
    access: "read",
    input: { ordering, ...pagination },
    handler: (args, client) =>
      listPage(client, "/organisations/", args, ORGANISATION_SUMMARY, { ordering: args.ordering }, "offset"),
  }),

  defineTool({
    name: "list_users",
    title: "List users",
    description: "List the users of the organisation (IDs, names, emails), e.g. to read approvers or filter documents by user.",
    toolset: "account",
    access: "read",
    input: { search },
    handler: (args, client) => listPage(client, "/users/", { pageSize: 50 }, USER_SUMMARY, { search: args.search }, "none"),
  }),
];
