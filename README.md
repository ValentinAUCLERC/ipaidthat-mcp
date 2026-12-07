# ipaidthat-mcp

[![CI](https://github.com/ValentinAUCLERC/ipaidthat-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ValentinAUCLERC/ipaidthat-mcp/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server for the [iPaidThat](https://ipaidthat.io) API v5 (French pre-accounting, invoice collection, expense reports and e-invoicing platform). It lets an AI assistant search documents, read third parties and categories, get payment and accounting figures, and — only if you allow it — validate, pay-mark or reconcile documents.

> **Unofficial.** This project is not affiliated with or endorsed by iPaidThat. iPaidThat has no official MCP server at the time of writing.

- **Read-only by default.** Write tools only appear with `IPAIDTHAT_ACCESS=write`.
- **stdio transport**, Node.js ≥ 20, no other runtime dependency than the MCP SDK and zod.
- Compact, paginated results sized for LLM context; structured errors the model can act on.

## Quick start

1. In iPaidThat, open <https://app.ipaidthat.io/organisation/jwt_tokens>, create a **refresh token** and copy it (it is shown only once).
2. Add the server to your MCP client.

Claude Desktop / Cursor / any client with a JSON config:

```json
{
  "mcpServers": {
    "ipaidthat": {
      "command": "npx",
      "args": ["-y", "ipaidthat-mcp"],
      "env": {
        "IPAIDTHAT_REFRESH_TOKEN": "<your refresh token>"
      }
    }
  }
}
```

Claude Code:

```bash
claude mcp add ipaidthat --env IPAIDTHAT_REFRESH_TOKEN=<your refresh token> -- npx -y ipaidthat-mcp
```

The server exchanges the refresh token for short-lived access tokens (`POST /api/jwt/auth/token/refresh/`), caches them and renews them before they expire or on a 401.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `IPAIDTHAT_REFRESH_TOKEN` | — (required) | Refresh token from *Organisation → JWT tokens*. |
| `IPAIDTHAT_ACCESS` | `read` | `read`: read tools only. `write`: adds updates and workflow actions. `full`: adds moving documents to the trash. |
| `IPAIDTHAT_TOOLSETS` | all | Comma-separated subset of `account,entries,providers,reference,exports`. |
| `IPAIDTHAT_BASE_URL` | `https://app.ipaidthat.io` | Site root; the API is under `/api/v5`. |
| `IPAIDTHAT_TIMEOUT_MS` | `30000` | Timeout of one HTTP request. |
| `IPAIDTHAT_MAX_RESULT_CHARS` | `25000` | Max size of one tool result; lists are trimmed to fit and say so. |

**Security.** A refresh token carries the rights of the account that created it; iPaidThat offers no read-only scope at the time of writing. `IPAIDTHAT_ACCESS=read` is what keeps an assistant read-only, so create the token from an account with the least rights you need, store it as a secret, and revoke it in iPaidThat when you stop using it.

## Tools

Read (always available):

| Tool | What it does |
|---|---|
| `get_account` | Current user and loaded organisation (SIREN, VAT regime, e-invoicing status). |
| `list_organisations` | Organisations the account can access (accounting firms). |
| `list_users` | Users of the organisation. |
| `list_entries` | Documents (purchase/sales invoices, receipts, expense reports) with filters: text, type, status, dates, due dates, third party, category, tag, expense user, payment state, UI quick filters. |
| `get_entry` | Every field of a document (VAT, category, tags, approvals, alerts, duplicates, bank links). |
| `get_entry_payment_information` | Payment details prepared for paying the supplier. |
| `get_entry_provider_matches` | Third parties suggested for a document. |
| `get_entry_transaction_suggestions` | Bank transactions suggested for reconciliation. |
| `entry_stats` | Aggregates over filtered documents (`view=summary`) or the supplier payment dashboard (`view=payments`). |
| `list_entry_filter_choices` | Valid values for the status, date period, quick filter, payment method… filters. |
| `list_providers` / `get_provider` | Third parties (suppliers, customers, employees) with codes, defaults and balance. |
| `list_categories` | Accounting categories. |
| `list_tags` | Tags (analytic labels). |
| `list_expense_users` | People who submit expense reports. |
| `list_exports` / `get_export` | Accounting exports and their status. |
| `get_export_lines` | Accounting lines of an export (journal, account, debit/credit) with totals, filterable by account prefix or journal. |

Write (`IPAIDTHAT_ACCESS=write`):

| Tool | What it does |
|---|---|
| `update_entry` | Change fields of a document (PATCH). Setting `category` replaces the whole accounting breakdown. |
| `entry_action` | `validate`, `approve`, `reject`, `mark_as_paid`, `unmark_as_paid`, `mark_as_to_pay`, `unmark_as_to_pay`, `restore`. |
| `link_entry_transaction` | Reconcile a document with a bank transaction, or undo it. |
| `create_provider` / `update_provider` | Create, update or archive a third party. |
| `create_tag` | Create a tag. |
| `create_export` | Start an accounting export, **always as a snapshot**: it never marks lines as exported, never conflicts with the exports run from the iPaidThat UI and never triggers the automatic transfer to the accounting software. |

Full (`IPAIDTHAT_ACCESS=full`): `trash_entry` moves a document to the trash (restorable with `entry_action restore`). Hard deletes are not exposed.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`) so clients can ask for confirmation before writes.

## Limits and known gaps

- **Scope: the "General API" v5** (documents, third parties, categories, tags, expense users, exports). The sales invoicing endpoints (`/inv/api/v5/…`: customers, invoices, quotes) are not covered yet.
- **Filter values are not documented** in the public spec: `list_entry_filter_choices` reads them from the API at runtime and the server instructions tell the model not to guess them. The date-range parameters (`date_after` / `date_before`) follow the django-filter convention; if the API ignores them, `list_entries` detects out-of-range results and says so instead of returning silently wrong data.
- No document upload and no file download (PDFs) yet.
- Tested against the published spec and a mocked API; issues from real accounts are welcome.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
IPAIDTHAT_REFRESH_TOKEN=… node dist/index.js   # stdio
```

Releases: bump `version` in `package.json` **and** `SERVER_VERSION` in `src/server.ts` (a test checks they match), then push a `vX.Y.Z` tag. The release workflow attaches the tarball to a GitHub release, then publishes it to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, provenance, no token stored in the repo). It skips npm when that version is already published.

## License

MIT
