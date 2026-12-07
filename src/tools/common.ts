import { z } from "zod";
import type { IPaidThatClient } from "../client.js";
import type { Toolset } from "../config.js";
import { MAX_PAGE_SIZE } from "../format.js";

/** read = no side effect, write = create/update/workflow action, delete = move to the trash. */
export type ToolAccess = "read" | "write" | "delete";

export type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  access: ToolAccess;
  /** Doing the same call twice gives the same result (PATCH-like). */
  idempotent?: boolean;
  input: z.ZodRawShape;
  handler: (args: any, client: IPaidThatClient) => Promise<unknown>;
};

export function defineTool<S extends z.ZodRawShape>(def: {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  access: ToolAccess;
  idempotent?: boolean;
  input: S;
  handler: (args: z.infer<z.ZodObject<S>>, client: IPaidThatClient) => Promise<unknown>;
}): ToolDefinition {
  return def as ToolDefinition;
}

export const id = (what: string) => z.number().int().positive().describe(`${what} ID`);

export const pagination = {
  page: z.number().int().min(1).optional().describe("Page number, starting at 1 (default 1)"),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .optional()
    .describe(`Items per page (default 20, max ${MAX_PAGE_SIZE})`),
  full: z.boolean().optional().describe("Return every field of each item instead of a summary (much larger output)"),
};

export const search = z.string().min(1).optional().describe("Free-text search term");
export const ordering = z
  .string()
  .min(1)
  .optional()
  .describe('Sort field, prefix with "-" for descending (e.g. "-date")');

/** YYYY-MM-DD */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date as YYYY-MM-DD");

/** Provider (third party) kinds, as in the iPaidThat API. */
export const providerType = z
  .enum(["provider", "client", "employee", "tier"])
  .describe("provider = supplier, client = customer, employee, tier = other third party");

export const paymentMethod = z
  .enum(["Cash", "CB", "Amex", "Check", "Bank transfer", "Bank withdrawal", "Carte de débit", "Paypal", "LCR", "Other"])
  .describe("Payment method (CB = card, Bank transfer = virement, Bank withdrawal = prélèvement, LCR = bill of exchange)");

/** Relations are sent as the API returns them: integer IDs. */
export const relationId = (what: string) =>
  z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).describe(`${what} ID`);
