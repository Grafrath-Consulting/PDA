# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build & Development Commands

```bash
npm run dev          # Dev server (auto-bumps build number)
npm run dev:clean    # Dev server with .next cache cleared
npm run build        # Production build (auto-bumps build number)
npm run lint         # ESLint with Next.js rules
npm test             # Unit tests in tests/ (no network, no database)
npm start            # Start production server
```

Build number is auto-incremented via `scripts/bump-build.js` which updates `lib/version.ts` from git commit count.

### Database Migrations

```bash
npx supabase db push                    # Push pending migrations to remote
npx supabase db diff -f <name>          # Generate migration from schema diff
```

Migrations live in `supabase/migrations/` with timestamp-prefixed filenames (`YYYYMMDDHHMMSS_name.sql`).

## Architecture

**Next.js 14 App Router** with Supabase (auth + Postgres + storage), TipTap rich text editor, and AI integrations (Anthropic Claude for summarization, Voyage AI for semantic search embeddings).

### Core Data Flow

The app is a multi-workspace journaling system. The primary entity is `journal_blocks` — rich text entries with status lifecycle (`active` → `archived`/`complete`/`deleted`), entry types (`info`/`task`), workspace scoping, and custom properties.

### Key Architectural Patterns

**Two Supabase clients**: `lib/supabase/client.ts` (browser, uses anon key) and `lib/supabase/server.ts` (server components/API routes, uses cookies for auth). Service-role access for admin operations uses `@supabase/supabase-js` directly with `SUPABASE_SECRET_KEY`.

**TipTap editor lifecycle**: Editors are always-mounted (never unmounted/remounted on focus changes). `editable` prop toggles between read-only and edit mode. Content is stored as HTML in `journal_blocks.content`. The `TipTapEditorHandle` ref provides imperative methods (`getHTML`, `setText`, `clear`, `focus`, `setContent`, `openLinkEditor`).

**Block save flow**: New entries use `saveNewEntry` (insert), existing blocks use `saveExistingBlock` (update with version history). Autosave fires silently after inactivity period. Block versions are written to `block_versions` before content updates. Fire-and-forget embedding requests (`/api/ai/embed`) run after every save.

**Search highlight layer**: When search is active, TipTapEditor renders a separate `<div className="tiptap-content">` overlay with highlighted HTML (from `lib/highlight-html.ts`) and hides the real EditorContent via `display:none`. This avoids mutating ProseMirror's managed DOM which causes IndexSizeError crashes. The overlay only appears when `showHighlightLayer` is true (content contains matches AND block is not in edit mode).

**Workspace theming**: Each workspace has a `color_scheme` key mapping to `constants/workspaceColorSchemes.ts`. Schemes define `primary` (top bar), `muted` (feed background, focused block background), `textOnColor` (top bar text), and `selectionColor`. The `activeScheme` from `WorkspaceContext` flows through to JournalPage header, feed area, and JournalBlock focused/border styles.

### Context Providers

Wrap the app in `page.tsx`:
- `WorkspaceProvider` — manages workspace list, active workspace, scheme lookup
- `PropertiesProvider` — manages custom properties with values, supports workspace-scoped and global properties
- `DateFormatProvider` — per-user date/time format and timezone preferences
- `ActionHistoryProvider` — undo/action history

### API Routes

- `/api/ai/summarize` — Claude summarization using per-user encrypted API key
- `/api/ai/embed` — Voyage AI chunk embedding (fire-and-forget on block save)
- `/api/ai/embed/backfill` — Batch embed all un-indexed blocks
- `/api/ai/search` — Semantic search via pgvector `match_blocks` RPC
- `/api/ai/test` — Validate user's API key
- `/api/search` — Full-text ilike search on journal_blocks
- `/api/smart-search` — LLM-assisted search: Claude (user's key) parses natural-language queries into filters, combined with Voyage semantic search
- `/api/user/ai-config` — CRUD for encrypted Anthropic API keys
- `/api/user/prompt-templates` — CRUD for custom AI prompt overrides
- `/api/report/generate` — End-of-day report from journal blocks
- `/api/report/send` — Send reports via Gmail OAuth
- `/api/mcp` — Streamable-HTTP MCP server (see MCP Server section)
- `/api/oauth/authorize` — OAuth 2.0 authorization endpoint (PKCE) for MCP clients
- `/api/oauth/token` — OAuth 2.0 token endpoint (authorization_code grant)
- `/api/user/mcp-tokens` + `/api/user/mcp-tokens/[id]` — Personal access token management
- `/api/user/mcp-oauth-clients` + `/api/user/mcp-oauth-clients/[id]` — OAuth client management
- `/api/user/vault-config`: the user's vault connection. GET returns the repository, branch, and token hint; PUT checks the token against GitHub and saves; POST tests the saved connection; DELETE disconnects. No response includes the token.
- `/.well-known/oauth-authorization-server` — RFC 8414 discovery metadata for OAuth clients
- `/.well-known/oauth-protected-resource` — RFC 9728 protected-resource metadata (advertised via `WWW-Authenticate` on 401s from `/api/mcp`)

### Per-User AI Configuration

Users store their own Anthropic API key encrypted with AES-256-GCM (`lib/ai-key-crypto.ts`). The encryption secret is `AI_KEY_ENCRYPTION_SECRET` (server-only env var). AI routes fetch the key via `getUserApiKey()` from `lib/get-user-ai-config.ts` using the service-role client. Routes return `{ error: 'no_api_key' }` with status 402 when unconfigured.

### MCP Server

`lib/mcp/` (`server.ts`, `attachment-tools.ts`, `auth.ts`, `oauth.ts`, `tokens.ts`) implements an MCP server at `/api/mcp` with eight journal tools: `list_workspaces`, `list_properties`, `create_block`, `update_block`, `get_block`, `search_blocks`, `list_blocks`, `update_scratchpad`. Three attachment tools (`get_attachment`, `add_attachment`, `delete_attachment`; see Attachment Tools) and four vault tools (see Vault Tools) are registered alongside them. Two auth paths:

- **Personal access tokens** — created in Settings → MCP, stored SHA-256 hashed in `mcp_tokens`, validated by `validateBearer()` in `lib/mcp/auth.ts`
- **OAuth 2.0** — authorization-code + PKCE flow (`/api/oauth/authorize` + `/api/oauth/token`) for clients that don't accept bearer tokens (claude.ai, ChatGPT); user-registered clients live in `mcp_oauth_clients`, short-lived codes in `mcp_oauth_codes`, and successful exchanges mint an `mcp_tokens` row

**Critical invariant**: MCP requests run outside any user JWT context and use the service-role client, so RLS does NOT protect these paths. Every query in every MCP tool must be manually scoped with `.eq('user_id', userId)` from the validated token.

**Listing changes**: `list_blocks` is the bulk read. It returns blocks oldest change first, ordered by `(updated_at, id)`, with keyset paging: `next_cursor` is an opaque token that names the last row of a page, and `updated_since` is an inclusive lower bound. `lib/mcp/block-cursor.ts` holds the cursor rules and has no imports, so it can be exercised without a database. Three things about it are easy to break. The `updated_at` value is passed around as the exact string the database returned and is never parsed into a `Date`, because Postgres keeps microseconds and a `Date` does not. The id tie-break is required, because one statement that updates many rows stamps them all with the same `updated_at`. Both cursor fields are checked against strict patterns before they reach the PostgREST `or` filter. The tool includes archived and complete blocks, and it leaves out deleted blocks and scratchpad cards. `updated_at` is set by the `handle_block_update` trigger on every update of a `journal_blocks` row, so it also moves on a draft autosave, and it does not move when only a tag or an attachment changes, because those live in `entry_properties` and `attachments`.

**Block content conversion**: `lib/blocks/content-html.ts` owns both directions of the MCP content boundary — `toStorageHtml()` on the way in (called once, inside the `save.ts` helpers) and `htmlToPlainText()` on the way out (the `text` field every read tool returns). The format is Markdown in, Markdown out: emphasis, strikethrough, inline and fenced code, bullet and numbered lists (nested by indent), block quotes, links, section breaks and pipe tables. Input is parsed per block, not per document, so prose, tables, lists and raw HTML coexist in one payload. HTML is accepted but is not the authoring format — it exists because storage is HTML, existing cards are HTML, and `update_scratchpad` re-feeds stored HTML through `toStorageHtml()`. `<u>` and `<mark>` are the exception: Markdown has no spelling for them.

Two deliberate departures from CommonMark, both because these notes carry code: `_` is never emphasis (so `DB_NAME` is safe), and `*` emphasis must sit on a word boundary (so `A*B*C` is left alone). A `<` is only treated as markup when it starts a recognised tag, which is what keeps `<<VLSMOTHR>>` and `DHDDTI'<DU86733I` from being eaten by DOMPurify.

Emitted HTML stays inside the TipTap schema — table cells and list items wrap text in `<p>` because TableCell and ListItem take block content, and headings become bold paragraphs because StarterKit runs with `heading: false` and would otherwise drop them. The two functions are inverses: write → read → write is a fixed point, which is what lets a caller read a card, edit it and write it back without formatting decaying. Changing either one means re-checking that property in both directions. `toStorageHtml()` is also idempotent on its own output, which `update_scratchpad` relies on when appending to stored HTML.

The format is documented to callers in two places, both in `lib/mcp/server.ts` and both needing to change together with the parser: `INSTRUCTIONS` (passed as MCP server instructions, which clients surface before any tool call) and `CONTENT_FORMAT` (the per-field description, for clients that show tool schemas but not instructions).

### Secret check on cards

`lib/blocks/secret-scan.ts` looks for passwords, keys, Social Security numbers, and card numbers in a card before it is saved. It uses `DEFAULT_SCAN_RULES` from `lib/vault/scan.ts` and adds rules for looser notes, such as "pw: ...", a recovery key, or a label and its value in adjacent table cells. Card-only rules belong in this file, because the defaults mirror the reference vault. It scans the card's words without formatting, so a bold password is found too, and it also reads the addresses behind links. Only a secret that is new to the card counts.

- **In the editor** (`JournalBlock.tsx`), autosaves and drafts pause and the card shows a warning, while leaving the card opens a prompt. The user can always choose "Save anyway". Any new code that writes typed text must go through `pausedForSecrets()` for a background save or `clearedToSave()` for one the user started. If the card leaves the page first, as it does when the workspace or a filter changes, `HeldEditPrompt` in `SecretWarning.tsx` keeps the text in memory and asks whether to save or discard it.
- **Over MCP** (`save.ts`), `create_block`, `update_block`, and `update_scratchpad` refuse the save and name the kind and the line. `add_attachment` does the same for a text file. The `allow_secrets` argument overrides the refusal and is meant for use only after the user says yes.

### Attachment Tools

`lib/mcp/attachment-tools.ts` registers the tools for files on cards, and `lib/attachments/files.ts` holds their rules as pure functions. `get_block` lists a card's files, and `search_blocks` and `list_blocks` return an `attachment_count`. Files on a deleted card are out of reach, as the card is.

- **Isolation**: neither the table's RLS nor the bucket's policies apply here. Every query on `attachments` needs `.eq('user_id', userId)`, and a query that embeds the table needs `.eq('attachments.user_id', userId)`. A row's `user_id` does not prove who owns the file, because a user can write any `file_path` into a row of their own. Pass every path through `ownsPath()` before storage sees it; it also refuses `..` and its encoded forms, because the storage client does not encode the path.
- **`get_attachment`** returns text files as text, 50,000 characters at a time, with `next_offset` to continue. The file name decides before the MIME type, because browsers report `.mac` as nothing and `.csv` as an Excel file. Any other file comes back as a signed URL that expires in five minutes, so its bytes never pass through the MCP response. The web app's URLs last 24 hours, which is too long for a link that lands in a chat transcript.
- **`add_attachment`** takes text or base64, up to 3 MB, because the host refuses a request body over 4.5 MB. It never overwrites a file: each upload gets its own random folder, and a name the card already has is refused. It makes no thumbnail, so the web app shows the full image.
- **`delete_attachment`** is permanent. The web app stores a file under its name, so two rows can share one stored file; the file is removed only with the last row that uses it.

### Vault Tools

A vault is a GitHub repository of Markdown notes (an Obsidian vault, for example) that a user connects in Settings, Vault Connection. It is separate from the journal. `lib/mcp/vault-tools.ts` registers four more MCP tools: `vault_list`, `vault_read`, `vault_write`, and `vault_search`. The logic lives in `lib/vault/`:

- `config.ts` reads and writes the `user_vault_config` row. The GitHub token is encrypted with the same scheme as the Anthropic key.
- `github.ts` is a small REST client: the full tree in one call, read a file, create or update a file as one commit, the newest commit on the branch, and the whole repository as an archive.
- `frontmatter.ts`, `schema.ts`, `scan.ts`, `scan-rules.ts`, and `titles.ts` are pure functions with no network access: parse a note, validate it against a schema, scan it for credentials and consumer data, and check title uniqueness.
- `tar.ts`, `snapshot.ts`, and `text-search.ts` are the search: read the archive, hold the notes in memory for a short time, and rank them.
- `service.ts` combines them into the four operations.

**Isolation**: every vault tool resolves the connection from the validated token's `userId`. No tool accepts a repository, an owner, or a token as an argument, so a caller can only reach its own user's vault. Queries on `user_vault_config` use the service-role client and must be scoped with `.eq('user_id', userId)`.

**The rules come from the vault, not from PDA.** On every write PDA reads `_meta/schema.yaml` and `_meta/scan-rules.yaml` from the user's own repository. A vault with no schema file skips property validation and says so in the result. A vault with no scan rules falls back to `DEFAULT_SCAN_RULES` in `scan.ts`, which is a copy of the reference rules and should be kept in step with them. A rules file that exists but cannot be parsed blocks writes instead of being skipped. The scan rules are read strictly: a rule with a missing or non-text `id` or `pattern`, a flag other than `i`, a `group` that is not a capture group the pattern has, or an unknown `check` rejects the whole file. Do not relax this to skip a bad rule, because a skipped rule leaves the scan quietly weaker than its author meant.

**What a write enforces**: the path rules (notes only, no dot folders, nothing under `_meta`), schema validation, the scan, and vault-wide unique titles without regard to case. Updating an existing note requires its `sha`, so a concurrent edit fails cleanly instead of being overwritten. A scan finding carries the rule and the line and never the matched text.

**Search reads the vault itself.** GitHub code search is not used, because it returned no results for a large vault and reported them only as incomplete. `snapshot.ts` downloads the repository at the branch's newest commit, unpacks it in memory, and keeps it for ten minutes after its last use. The vault is never written to disk or to the database, and its text goes to no other service. Three rules keep users apart, and all of them must stay. Every search asks GitHub for the newest commit with the caller's own token before it looks in the cache, so a revoked token gets an error and not a saved copy. The cache key includes a hash of the token. The archive comes only from the connected `owner/repo`, so nothing in the query text can widen the search.

**Known limits**: search matches words and common English endings, not meaning. A vault whose notes hold more than 64 MB of text, or whose archive unpacks to more than 500 MB, cannot be searched by content. When the download fails, `vault_search` falls back to titles and says so, and a write still checks titles and warns that aliases were not checked. The first search on a cold server instance, or after a commit, downloads the whole vault.

### Semantic Search Pipeline

1. On block save: `chunkText()` splits content into ~120-word overlapping windows
2. `embedTexts()` calls Voyage AI REST API to get 512-dim vectors
3. Chunks stored in `block_chunks` table with pgvector `vector(512)` column
4. Search: query embedded → `matchBlocks()` in `lib/blocks/semantic-search.ts` → `match_blocks` RPC (cosine similarity) → ranked blocks, one row each, with the score and the best chunk's text

`match_blocks` compares every chunk the user has. Do not add an ivfflat or hnsw index to `block_chunks.embedding` without measuring it against these exact results; the first one was built on an empty table and hid most matches. The workspace, scratchpad, and deleted filters belong inside the function, before its limit. `match_chunks` is the older version and has no callers.

## Environment Variables

```
NEXT_PUBLIC_SUPABASE_URL      # Supabase project URL
NEXT_PUBLIC_SUPABASE_ANON_KEY # Supabase anon/publishable key
SUPABASE_SECRET_KEY           # Service role key (server-only)
AI_KEY_ENCRYPTION_SECRET      # AES-256-GCM secret for API key encryption
VOYAGE_API_KEY                # Voyage AI key (app-level, not per-user)
VOYAGE_MODEL                  # Voyage model name (default: voyage-3-lite)
GOOGLE_CLIENT_ID              # Optional — Gmail token refresh in /api/report/send; must match the Supabase Google provider credentials
GOOGLE_CLIENT_SECRET          # Optional — pairs with GOOGLE_CLIENT_ID
```

Without the `GOOGLE_*` vars, Gmail report sending works only until the Supabase-stored provider token expires.

## Database Schema (Key Tables)

- `journal_blocks` — content, status, entry_type, workspace_id, sort_order, deleted_at, task_status, due_date, start_date, is_scratch/scratch_collapsed, via_mcp
- `block_versions` — content snapshots with edited_at timestamps
- `block_chunks` — chunk_text + vector(512) embedding for semantic search
- `workspaces` — name, emoji, color_scheme, is_default, report_recipients
- `properties` / `property_values` / `entry_properties` — custom tagging system
- `user_ai_config` — encrypted_api_key, api_key_hint
- `user_prompt_templates` — per-user AI prompt overrides
- `mcp_tokens` — SHA-256 hashed MCP personal access tokens (revoked_at, expires_at, client_id)
- `mcp_oauth_clients` / `mcp_oauth_codes` — user-registered OAuth clients and short-lived PKCE authorization codes
- `user_vault_config`: one row per user with repo_owner, repo_name, branch, encrypted_token, and token_hint for the vault connection
- `report_templates` — saved report configurations (name, date range, filters, recipients) for one-click report runs
- `attachments` / `attachment_events` — block file attachments (storage bucket `attachments`) and their event log
- `profiles` — per-user preferences (autosave/sync intervals, date/time format, timezone, report recipients)
- Initial schema also created `contexts`, `people`, `tasks`, `projects`, `tags`, `taggings` — some still queried by app code

Task tracking is a two-axis model: `status` is the block lifecycle (`active`/`archived`/`complete`/`deleted`), while `task_status` is task progress with check constraint `not_started`, `held`, `in_progress`, `done`. Do not conflate them.

All tables use RLS (row-level security) scoped to `auth.uid()` — but RLS does not apply on MCP paths (see Important Constraints).

## Important Constraints

- Never mutate TipTap's EditorContent DOM directly — use the highlight overlay layer pattern instead
- MCP routes use the service-role client, so RLS does NOT protect them — every MCP tool query must be manually scoped with `.eq('user_id', userId)` from the validated token
- All HTML rendered via `dangerouslySetInnerHTML` must pass through `sanitizeHtml` from `lib/sanitize.ts` — block content can originate outside TipTap (MCP writes, AI responses) and is not safe to inject raw
- The `status` column on `journal_blocks` has a check constraint: `active`, `archived`, `complete`, `deleted`
- Decrypted API keys must never appear in client responses or client components
- The same holds for a decrypted vault token: it stays in server code, and it must never appear in a response, a tool result, an error message, or a log line
- A vault or card scan finding must never include the text it matched in anything shown, returned, or logged
- Embedding failures must never break the block save flow (fire-and-forget with `.catch(() => {})`)
- `position: fixed` elements inside `overflow: hidden` containers may need `createPortal` to `document.body` to escape stacking contexts (see emoji picker pattern)
