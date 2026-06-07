# Cortex

A personal AI-native information system that captures everything Daniel receives across Downloads and (later) Gmail, learns his filing system from how he reacts to items, and answers anything in plain English from any device. Single-operator tool, not a product — no User table, no userId scoping; any authenticated Clerk session is the owner.

**Core value:** the triage feedback loop compounds fast enough that weekly triage load trends down, not flat or up — Cortex learns to file so Daniel doesn't have to. Once an item is filed, its text is RAG-retrievable from `/ask` so the archive answers questions, not just stores files.

## Current scope (v2)

Manual `cortex add <file>` → Mac worker extracts text (Vision OCR for images and scan-only PDFs, pdf-parse for PDFs with a text layer, mammoth for DOCX) → Haiku classify (text-mode only) returns `{proposals, suggestedFilename}` → human reviews in `/triage`, edits filename if desired, approves → worker **copies** the file into `~/Documents/CortexArchive/<folder>/<finalFilename>.<ext>` (iCloud-synced), leaving the source in place → embed loop chunks the extracted text and writes `ItemChunk` halfvec(512) rows → `/ask` retrieves top-k by similarity and synthesizes an answer with citations.

After filing, `/manage` surfaces every filed item (recency-sorted) so the user can rename, refile, soft-delete (`/trash`), or restore. Each correction reuses the existing move pipeline (status flips back to `approved_pending_move`; the worker claims it and moves the file on disk). Soft-deleted items are excluded from `/ask` retrieval and `getSampleFilenames`. Citations in `/ask` are clickable: they open the same Item detail modal used in `/manage`, with the citation snippet + chunk ord as context.

**Out of scope:** Gmail ingest, Drive blob store, chokidar watcher, MCP server, ItemFact / structured extraction, Langfuse / observability.

Design docs live at `~/.gstack/projects/fonnit-cortex/` — `dfonnegrag-main-design-20260520-000112.md` is the /manage design (current), `dfonnegrag-main-design-20260515-010949.md` is the v2 RAG spec.

## Constraints

- **Storage:** Neon Postgres only — no SQLite, no in-memory stores.
- **Migrations:** Prisma 7 through Vercel build, never locally. The schema sync runs via `npm run vercel-build` (Vercel auto-picks this over `build` when both exist). Local `npm run build` is JUST `next build` — no `prisma db push`. To verify TypeScript locally use `npx tsc --noEmit` or `npx next build`; to verify schema sync, push to main and let Vercel apply.
- **Auth:** Clerk with MFA for browser routes; Clerk Machine Tokens (per-machine `ak_` secret + per-request `mt_` token via `clerkClient.m2m.createToken`/`verify`) for the Mac worker. Worker mints; backend verifies with its own machine secret.
- **Worker boundary:** the Mac worker uses the HTTP API only. It does NOT have `DATABASE_URL`. All DB access goes through backend routes.
- **Copy target:** `~/Documents/CortexArchive/<folder.path>/<finalFilename>.<ext>`. iCloud-synced via the macOS "Desktop & Documents Folders" toggle; backup is automatic. First-time ingest **copies** (`worker.ts:moveItem`, `copyFile` when `finalPath === null`) — the source stays in place. Archive-internal ops (rename/refile/trash/restore) still `rename` within the archive. Re-ingest of a persisted source is blocked by the `cortex add` per-folder watermark + `Item.sha256` unique constraint, not by the file disappearing.
- **Text extraction:** macOS Vision OCR runs on the Mac via a Swift binary (`agent/macos-bin/`) for images and scan-only PDFs. PDFs with a text layer use `pdf-parse`; DOCX uses `mammoth`. Every supported file becomes plain text before Haiku sees it — no multimodal content blocks in v2.
- **Classification:** Claude Haiku 4.5 via `@anthropic-ai/sdk`, text-mode input only. Returns `{proposals, suggestedFilename}` (lowercase-kebab). After 2026-06-15 Claude CLI subscription billing ends; Max subscribers get $100/mo API credits which covers Cortex spend (~$5-50/year) many times over.
- **Embeddings:** OpenAI text-embedding-3-small, 512 dims, halfvec in pgvector. Worker chunks the full `Item.extractedText` (~800 tokens with 100 overlap) and POSTs `/api/items/[id]/chunks`, which inserts via single-statement `unnest` CTE. Per-stage lease columns (`chunkLeasedAt`, `chunkAttempts`) keep embed independent of classify/move retries.
- **Q&A:** `POST /api/ask` embeds the question via OpenAI on Vercel, runs pgvector top-k (`<=>` halfvec operator) against `ItemChunk`, synthesizes via Haiku with structured `{answer, citationChunkIds}` JSON, resolves citation IDs back to retrieved hits. UI is `/ask`.
- **Observability:** `lib/trace.ts` is a noop wrapper. LangSmith plug if observability surfaces a need (TODO in `TODOS.md`).

## Stack

| Layer | Package | Version | Notes |
|---|---|---|---|
| Web framework | next | 16.2.4 | App Router. RSC + Server Actions for the triage UI. |
| UI runtime | react | 19.2.5 | React Compiler stable; no manual memo/callback noise. |
| Types | typescript | 6.0.3 | Prisma client + Zod schema narrowing. |
| Styling | tailwindcss | 4.2.4 | CSS-first theming. |
| Server-state | @tanstack/react-query | 5.100.1 | Optimistic updates in triage. |
| Validation | zod | 4.3.6 | API bodies, classifier output, folder names. |
| Auth | @clerk/nextjs | 7.2.5 | User session + Machine Tokens (worker). |
| ORM | prisma | 7.8.0 | Edge-runtime via Neon adapter. |
| DB driver | @prisma/adapter-neon | 7.8.0 | HTTP transport for Vercel Functions. |
| DB driver (raw) | @neondatabase/serverless | 1.1.0 | Used directly for `prisma.$queryRaw` on hot paths and for the SELECT FOR UPDATE SKIP LOCKED claim. |
| LLM | @anthropic-ai/sdk | 0.91.0 | Direct SDK calls in `agent/classify.ts`. No subprocess. |
| File watcher | chokidar | — | v2 only (v1 uses manual `cortex add`). |
| Worker runtime | Node.js | 22 LTS | Mac launchd, KeepAlive=true. |
| Text extract | pdf-parse, mammoth | latest | PDF (text layer) + DOCX. `.heic` via macOS `sips`. |

## Engineering patterns to honor

These were earned the hard way in recent commits. Don't regress them.

- **Prisma over Neon HTTP transport, not WebSocket.** Use `prisma.$queryRaw` for hot paths (vector queries, claim route, chunks insert, ask retrieval). Multi-statement `$transaction` blocks over HTTP are problematic; keep transactions single-statement where possible. The chunks route uses a single CTE-based statement combining `INSERT INTO "ItemChunk"` + `UPDATE "Item"` to stay within the rule.
- **No Langfuse fire-and-forget pitfalls** — Langfuse is dropped. `lib/trace.ts` is a noop wrapper for future provider swap.
- **Worker token via Clerk Machine Token (JWT format), not bespoke bearer.** Worker has its own `ak_` Machine Secret in `agent/.env.daemon` (`CLERK_MACHINE_SECRET_KEY`); it mints a short-lived M2M **JWT** via `clerkClient.m2m.createToken({ tokenFormat: 'jwt', ... })` and sends `Authorization: Bearer <jwt>`. Backend has a SEPARATE `ak_` (one for `cortex-backend` machine in the Clerk dashboard) and verifies the JWT via `verifyToken()` from `@clerk/backend`, passing `secretKey` and (when set) `jwtKey`. Dashboard scope `cortex-worker → cortex-backend` must exist. `agent/src/clerk-m2m.ts` caches the JWT until 60s before expiry and uses an in-flight singleton so concurrent worker loops don't all re-mint at once. **Why JWT, not opaque `mt_`:** Clerk charges per creation AND per verification for `mt_` tokens; JWTs are charged only on creation and verify locally. With the worker polling 3 stages at 1Hz, opaque tokens burned ~88k verifications/day; JWT mode collapses this to ~24 mints/day (the TTL refresh cycle). **`CLERK_JWT_KEY` env var (recommended):** PEM public key from Clerk Dashboard → API Keys → "Show JWT public key" → "PEM Public Key". When set on the backend, `verifyToken` is 100% local (no Clerk API call, no JWKS fetch). Without it, the SDK falls back to a JWKS fetch from Clerk (cached per cold-start instance) — functional but a network call on each cold start. **Trade-off:** JWTs aren't stored by Clerk and can't be revoked. If `CLERK_MACHINE_SECRET_KEY` leaks, the attack window is bounded by `TOKEN_TTL_SECONDS` (1 hour). Mitigation: rotate the machine secret in the Clerk dashboard — kills future mints; existing tokens age out within the TTL.
- **All worker DB access goes through API routes.** No DATABASE_URL on the worker. Worker reads taxonomy via `GET /api/taxonomy` (ETag-cached, returns folders + sampleFilenames), claims items via `POST /api/items/claim` (server-side SELECT FOR UPDATE SKIP LOCKED + UPDATE returning, per-stage lease columns), posts classification via `POST /api/items/[id]/classification`, posts file-move completion via `POST /api/items/[id]/moved`, posts chunks via `POST /api/items/[id]/chunks`.
- **Three concurrent worker loops, not lockstep.** `agent/src/worker.ts` runs `classification`, `move`, and `embed` via `Promise.all([runLoop('classification'), runLoop('move'), runLoop('embed')])`. Per-stage lease columns prevent racing on the same Item: classify+move share `leasedAt`/`attempts` (sequential per-item lifecycle), embed has its own `chunkLeasedAt`/`chunkAttempts`.
- **Review-queue backpressure on classification.** `app/api/items/claim/route.ts` gates the `classification` stage: if `count(status='pending_review') >= MAX_PENDING_REVIEW` (env `CORTEX_MAX_PENDING_REVIEW`, default 10) the claim returns 204 and the item stays in `pending_classification`. This stops the worker from classifying a whole backlog (e.g. a 1500-item directory ingest) in one burst — new items wait until the user confirms some in `/triage` (drops the pending_review count and frees a slot). Only classification is gated; `move` and `embed` keep flowing since they don't grow the review queue. The classify loop is single-in-flight, so the count-then-claim is race-safe (confirming items only frees slots, never overshoots).
- **Middleware route matchers must list every worker route.** `middleware.ts` enumerates worker routes via `createRouteMatcher`. Anything not listed defaults to user-session-protect and returns the sign-in HTML to a Bearer-only worker request. When adding a new worker endpoint, update both the route file AND the matcher.
- **Status transitions through `lib/transition-item.ts`.** Mutation routes (move, reject, rename, refile) share one helper that runs `$transaction → updateMany(where: {id, status ∈ allowedFrom}) → write Decision row → return updated row`. The `updateMany` predicate is the actual race protection — the earlier `findUnique` + `update(where: id)` pattern allowed two concurrent calls to both pass the status check before either UPDATE landed. `trash` and `restore` own their own `$transaction` (same updateMany pattern, plus a `deletedAt` predicate) because their preconditions don't fit the helper's status-only guard. Approve and create-folder have their own transactions because they walk new folder paths via `ensureFolderPath`.
- **Filename handling.** Haiku returns `suggestedFilename` (lowercase-kebab, no extension). Server-side, mutation routes sanitize via `lib/final-filename.ts` (strip extension, allowlist, length cap). Worker reappends `extname(sourcePath)` on first-time moves and `extname(finalPath)` on repeat moves (rename/refile/trash/restore).
- **Worker integrity check only runs on first-time moves.** `agent/src/worker.ts:moveItem` skips the `access(sourcePath) + sha256File(sourcePath)` check when `Item.finalPath` is set. Post-filing operations (rename/refile/trash/restore) all preserve `finalPath` and re-enter `approved_pending_move`; the worker reads `finalPath` as the source and trusts the archive. Running the integrity check against a file we already moved would always fail (the Downloads location is gone) and brick every post-filing operation. The integrity check still runs for first-time moves where `finalPath` is null.
- **Mutations preserve `Item.finalPath`.** The four `/manage` mutation routes (`rename`, `refile`, `trash`, `restore`) set `leasedAt=null, attempts=0` and flip `status=approved_pending_move` but DO NOT clear `finalPath`. The worker uses it as the source path; `/api/items/[id]/moved` overwrites it after the next worker move completes.
- **Filename collision check is case-insensitive + extension-aware.** macOS HFS+/APFS treats `Invoice.pdf` and `invoice.pdf` as the same file. `lib/collision-check.ts:checkFilenameCollision` fetches candidate rows (`WHERE folderId=? AND deletedAt IS NULL AND id != self`) and compares `(lower(finalFilename), lower(extname))` in TypeScript. Same-name-different-extension (`invoice.pdf` vs `invoice.jpg`) is NOT a collision. Restore runs the same check as a pre-flight before clearing `deletedAt` — another item may have taken the freed-up filename while the original was trashed.
- **Two `delete`-shaped routes coexist.** `POST /api/items/[id]/delete` is the Failed-tab HARD delete (statuses: `unsupported_type`, `source_missing`, `source_changed`, `rejected`; cascades Decisions + ItemChunks via FK). `POST /api/items/[id]/trash` is the `/manage` SOFT delete (status: `filed`; sets `deletedAt=now()`, writes `Decision(action='delete_record')`, worker moves the file to `~/Documents/CortexArchive/_trash/<id>-<filename>.<ext>`). Restoring is `/restore`. The naming is the way it is so the Failed-tab UX wasn't silently broken by the new feature.
- **`/ask` clamps to `status='filed' AND deletedAt IS NULL`.** Without the `status='filed'` predicate, /ask would cite items in `pending_review` or `approved_pending_move` (embed runs on all three statuses). The clamp matches the "curated archive" mental model — only items the user has approved get cited.

## File layout

```
/agent                                       # Mac worker process
  src/worker.ts                              # three concurrent loops (classify + move + embed)
  src/cortex-add.ts                          # CLI
  src/classify.ts                            # Anthropic SDK + Haiku, text-mode only
  src/embed.ts                               # chunkText + OpenAI batch embeddings
  src/clerk-m2m.ts                           # mt_ token mint + cache + in-flight singleton
  src/text-extract.ts                        # pdf-parse / mammoth / Vision OCR dispatcher
  src/taxonomy-cache.ts                      # ETag-cached folders + sampleFilenames
  macos-bin/                                 # Swift Vision OCR binary (built once via npm run build:ocr)
  launchd/com.cortex.daemon.plist            # launchd service file
/app
  /(app)/triage/page.tsx                     # triage UI (pending_review queue)
  /(app)/manage/page.tsx                     # /manage UI (filed items list + Trash tab)
  /(app)/ask/page.tsx                        # Q&A UI
  /api/items/route.ts                        # POST: enqueue from CLI. 409 dup returns deletedAt + finalFilename.
  /api/items/claim/route.ts                  # POST: worker claim (per-stage SELECT FOR UPDATE SKIP LOCKED)
  /api/items/filed/route.ts                  # GET: paginated list for /manage (no preview; ?trash=1 flips)
  /api/items/[id]/route.ts                   # GET: full Item + decisions[] + folder; powers the modal
  /api/items/[id]/classification/route.ts    # POST: worker posts classify result + extractedText
  /api/items/[id]/chunks/route.ts            # POST: worker posts ItemChunk halfvec batch
  /api/items/[id]/moved/route.ts             # POST: worker reports file moved
  /api/items/[id]/approve/route.ts           # POST: triage approve (Clerk session)
  /api/items/[id]/move/route.ts              # POST: triage move from pending_review
  /api/items/[id]/reject/route.ts            # POST: triage reject
  /api/items/[id]/create-folder/route.ts     # POST: triage create+file (supports nested paths via ensureFolderPath)
  /api/items/[id]/delete/route.ts            # POST: HARD delete (Failed-tab statuses only — NOT for filed items)
  /api/items/[id]/rename/route.ts            # POST: in-place rename of a filed item (via transitionItem)
  /api/items/[id]/refile/route.ts            # POST: change folder ± rename of a filed item (via transitionItem)
  /api/items/[id]/trash/route.ts             # POST: SOFT delete of a filed item (own $transaction)
  /api/items/[id]/restore/route.ts           # POST: undo soft-delete; runs collision pre-flight
  /api/taxonomy/route.ts                     # GET: folders + sampleFilenames (ETag-cached)
  /api/ask/route.ts                          # POST: question embed → pgvector top-k → Haiku synthesize → citations
/lib
  prisma.ts                                  # Neon HTTP adapter
  trace.ts                                   # noop wrapper; swap LangSmith later
  taxonomy.ts                                # getFolderTree + getSampleFilenames + computeFolderPath
  folder-path.ts                             # ensureFolderPath (walks + creates ancestors)
  final-filename.ts                          # FinalFilenameSchema (extension strip + allowlist)
  transition-item.ts                         # shared mutation helper (updateMany pattern; race-protected)
  collision-check.ts                         # case-insensitive + ext-aware filename collision check
  require-auth.ts                            # Clerk user vs machine identity helper
/prisma
  schema.prisma                              # Item.deletedAt added; DecisionAction has rename + restore
  seed.ts                                    # reads taxonomy-v5.json → Folder rows
  seeds/taxonomy-v5.json                     # 6-folder cold seed
/components
  /triage                                    # TriageView, FolderCombobox, SourceBadge
  /manage                                    # ManageView, ItemDetailModal (also used from /ask)
  /ask                                       # AskView (citation pills open ItemDetailModal)
/__tests__                                   # Jest unit tests + docker-compose.local.yml for integration
```

## Skill routing

When the user's request matches a skill, invoke it via the Skill tool. When in doubt, invoke the skill.

- Product ideas / brainstorming → `/office-hours`
- Strategy / scope / rethink the wedge → `/plan-ceo-review`
- Architecture / data flow / engineering review → `/plan-eng-review`
- Design system / plan-mode design review → `/design-consultation` or `/plan-design-review`
- Full review pipeline → `/autoplan`
- Bugs / errors / "why is this broken" → `/investigate`
- QA / test the site / verify a deploy → `/qa` or `/qa-only`
- Code review / diff check → `/review`
- Visual polish on a live site → `/design-review`
- Ship / deploy / PR → `/ship` or `/land-and-deploy`
- Save / resume working context → `/context-save` / `/context-restore`

## Performance Patterns (must not regress)

Recent prod incidents (commits `de7822e`, `10657c5`, `9ea82bf`, `69be824`) established two non-obvious patterns:

1. **`prisma.$queryRaw` over the Neon HTTP transport for hot paths.** Don't reach for `prisma.findMany` + Prisma ORM on routes that handle vector queries, the worker claim, or the sweep. The HTTP transport rewards single-statement SQL.
2. **Async cleanup is fire-and-forget.** Awaiting cleanup work in route handlers (e.g. trace flushes, log sinks) added a 9.5s tax in production. Trace and log cleanup must be called WITHOUT `await` at the end of the handler.

## Operational notes

- **Local Postgres for tests:** `docker-compose.local.yml` provides a real Postgres for integration tests. Use it for `__tests__/api/*` and `__tests__/lib/*`.
- **Project memory ("CORTEX_OWNER_USER_ID gotcha"):** the v0 bug where the agent wrote `Item.user_id` from env and the triage UI filtered by Clerk userId. In v1 this is structurally impossible — the agent doesn't have direct DB access; `userId` on `Item` is set server-side from the Clerk Machine Token identity. Memory note can retire after v1 ships.
- **Anthropic API key after 2026-06-15:** the old project memory about "never pass ANTHROPIC_API_KEY to claude -p" becomes obsolete after that date when the Claude CLI subscription billing ends. The new v1 worker uses the SDK directly and SETS `ANTHROPIC_API_KEY` intentionally.
