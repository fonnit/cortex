// Cortex worker — three stateless poll loops (classify + move + embed).
//
// Each loop ticks independently via Promise.all; each tick:
//   POST /api/items/claim?stage=<stage> → if 200, process; if 204, sleep.
// On any failure, log and leave the server-side lease set; the sweep inside
// /api/items/claim resets stale leases on the next poll. After 3 attempts:
//   - classify/move: status transitions to a terminal failure state
//   - embed: sets Item.chunkError, status untouched (classify+move are
//     decoupled — embed failures don't block triage or move).
//
// Runs foreground via `npm run worker` from agent/, or under macOS launchd
// via agent/launchd/com.cortex.daemon.plist (uses agent/.env.daemon).

import { apiFetch } from './clerk-m2m.js'
import { extract, type ExtractResult } from './text-extract.js'
import { classify } from './classify.js'
import { fetchTaxonomy } from './taxonomy-cache.js'
import { sha256File } from './hash.js'
import { chunkText, embed } from './embed.js'
import { rename, copyFile, rm, mkdir, stat, access } from 'node:fs/promises'
import { join, dirname, basename, extname, sep } from 'node:path'
import { homedir } from 'node:os'
import * as fsConstantsNS from 'node:fs/promises'

const POLL_MS = 30_000  // 30 seconds between ticks
const STAGES = ['classification', 'move', 'embed'] as const

type Stage = (typeof STAGES)[number]

type ClaimedItem = {
  id: string
  sourcePath: string
  sha256: string
  mimeType: string | null
  sizeBytes: number
  folderId: string | null
  finalFilename: string | null
  finalPath: string | null   // populated after first move; source for repeat moves (rename/refile/trash/restore)
  deletedAt: string | null   // ISO timestamp when soft-deleted; routes the move to _trash
  attempts: number
  // Only present when stage === 'embed' (server strips it otherwise).
  extractedText?: string | null
}

async function tickStage(stage: Stage): Promise<'worked' | 'idle' | 'error'> {
  let claimRes: Response
  try {
    claimRes = await apiFetch('/api/items/claim', { method: 'POST', json: { stage } })
  } catch (e) {
    console.error(`[${stage}] claim fetch threw:`, e)
    return 'error'
  }

  if (claimRes.status === 204) return 'idle'
  if (claimRes.status !== 200) {
    const text = await claimRes.text().catch(() => '')
    console.error(`[${stage}] claim returned ${claimRes.status}: ${text.slice(0, 200)}`)
    return 'error'
  }

  const { item } = (await claimRes.json()) as { item: ClaimedItem }
  console.log(`[${stage}] claimed ${item.id} attempts=${item.attempts}`)

  if (stage === 'classification') return await classifyItem(item)
  if (stage === 'move') return await moveItem(item)
  if (stage === 'embed') return await embedItem(item)
  return 'error'
}

async function classifyItem(item: ClaimedItem): Promise<'worked' | 'error'> {
  // 0) Re-hash to detect source-changed; if file is gone → source_missing
  try {
    await access(item.sourcePath, fsConstantsNS.constants.R_OK)
  } catch {
    await apiFetch(`/api/items/${item.id}/source-missing`, { method: 'POST' })
    return 'worked'
  }
  const currentHash = await sha256File(item.sourcePath).catch(() => null)
  if (currentHash === null) {
    await apiFetch(`/api/items/${item.id}/source-missing`, { method: 'POST' })
    return 'worked'
  }
  if (currentHash !== item.sha256) {
    // Source file changed since cortex add. Treat as source_changed (we don't have
    // a route for that on the classification side; surface via source-missing for v1
    // and the Failed-tab handles re-add).
    await apiFetch(`/api/items/${item.id}/source-missing`, { method: 'POST' })
    return 'worked'
  }

  // 1) Extract
  let extracted: ExtractResult
  try {
    extracted = await extract(item.sourcePath)
  } catch (e) {
    console.error(`[classify] extract failed for ${item.id}:`, e)
    return 'error'  // lease will expire; sweep handles retry
  }

  if (extracted.kind === 'unsupported') {
    await apiFetch(`/api/items/${item.id}/unsupported`, { method: 'POST' })
    return 'worked'
  }

  // 2) Fetch folder tree + recent-filename samples (ETag-cached)
  const taxonomy = await fetchTaxonomy()
  if (taxonomy.folders.length === 0) {
    console.error(`[classify] no folders — run prisma seed first`)
    return 'error'
  }

  // 3) Classify
  let result
  try {
    result = await classify(extracted, taxonomy, {
      basename: basename(item.sourcePath),
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
    })
  } catch (e) {
    console.error(`[classify] classify call failed for ${item.id}:`, (e as Error).message)
    return 'error'
  }

  // 4) Post classification back
  // extracted.kind is always 'text' here (unsupported short-circuits above);
  // extracted.source carries the actual ExtractionKind enum value.
  const postRes = await apiFetch(`/api/items/${item.id}/classification`, {
    method: 'POST',
    json: {
      proposalCandidates: result.proposals,
      suggestedFilename: result.suggestedFilename,
      extractionKind: extracted.source,
      extractionMs: extracted.ms,
      extractedCharCount: extracted.extractedCharCount,
      extractedText: extracted.content,
    },
  })
  if (!postRes.ok) {
    const text = await postRes.text().catch(() => '')
    console.error(`[classify] POST classification ${postRes.status}: ${text.slice(0, 200)}`)
    return 'error'
  }
  console.log(`[classify] ${item.id} → pending_review (${result.proposals.length} proposals)`)
  return 'worked'
}

async function moveItem(item: ClaimedItem): Promise<'worked' | 'error'> {
  // folderId is required for non-trash moves. Deleted items keep folderId
  // as the restore breadcrumb but route to _trash below, so the guard only
  // fires when both folderId is null AND deletedAt is null.
  if (!item.folderId && !item.deletedAt) {
    console.error(`[move] item ${item.id} has no folderId and is not trashed; cannot move`)
    return 'error'
  }

  // Source: prefer finalPath when present (post-filing operation — rename,
  // refile, trash, or restore). Fall back to sourcePath for first-time moves
  // from Downloads. Integrity check only applies to first-time moves; once
  // a file is in our archive, we own it and trust ourselves. Without this
  // skip, refile/rename/trash/restore would fail because sourcePath no
  // longer exists after the first move.
  //
  // First-time ingest COPIES (sourcePath stays put); repeat moves RENAME
  // within the archive. See the copy/rename branch near the bottom.
  const fromPath = item.finalPath ?? item.sourcePath
  const isFirstTimeMove = item.finalPath === null

  if (isFirstTimeMove) {
    try {
      await access(item.sourcePath, fsConstantsNS.constants.R_OK)
    } catch {
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: 'source missing at move time', kind: 'source_missing' },
      })
      return 'worked'
    }
    const currentHash = await sha256File(item.sourcePath).catch(() => null)
    if (currentHash !== item.sha256) {
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: 'sha256 mismatch at move time', kind: 'source_changed' },
      })
      return 'worked'
    }
  } else {
    // Repeat move from the archive. The file should be at fromPath; if it's
    // not, something external moved or deleted it (Finder, iCloud, etc).
    try {
      await access(fromPath, fsConstantsNS.constants.R_OK)
    } catch {
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: `archive source missing at ${fromPath}`, kind: 'source_missing' },
      })
      return 'worked'
    }
  }

  const archiveRoot = resolveArchiveRoot()
  const ext = extname(fromPath)  // extension comes from the actual source file

  // Trash branch must run BEFORE the folder lookup. A deleted item keeps its
  // folderId (breadcrumb for restore), but its destination on disk is _trash,
  // not the cached folder. Without this ordering the folder-not-found branch
  // could fire for valid trash-bound moves.
  let targetDir: string
  let targetName: string

  if (item.deletedAt) {
    targetDir = join(archiveRoot, '_trash')
    // Id-prefix the trash filename to dodge collisions across folders.
    const base = item.finalFilename ?? basename(fromPath, ext)
    targetName = `${item.id}-${base}${ext}`
  } else {
    const taxonomy = await fetchTaxonomy()
    const target = taxonomy.folders.find((f) => f.id === item.folderId)
    if (!target) {
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: `folderId ${item.folderId} not in current taxonomy`, kind: 'move_failed' },
      })
      return 'worked'
    }
    // target.path is "/Finance/Taxes/2025" — strip leading slash and split.
    targetDir = join(archiveRoot, ...target.path.replace(/^\/+/, '').split('/'))
    // Use the user-confirmed finalFilename + the source extension. Fall back
    // to the source basename if finalFilename is null (legacy rows or routes
    // that forgot to persist it).
    targetName = item.finalFilename
      ? item.finalFilename + ext
      : basename(fromPath)
  }

  const finalPath = join(targetDir, targetName)
  await mkdir(targetDir, { recursive: true })

  // Idempotent: if destination already exists with matching sha256, skip the
  // physical mv and just ack. Common after a worker crash mid-move + retry.
  let destExists = false
  try {
    await access(finalPath, fsConstantsNS.constants.R_OK)
    destExists = true
  } catch {}
  if (destExists) {
    const destHash = await sha256File(finalPath).catch(() => null)
    if (destHash === item.sha256) {
      const ack = await apiFetch(`/api/items/${item.id}/moved`, {
        method: 'POST',
        json: { finalPath },
      })
      if (!ack.ok) {
        const t = await ack.text().catch(() => '')
        console.error(`[move] ack ${ack.status}: ${t.slice(0, 200)}`)
        return 'error'
      }
      console.log(`[move] ${item.id} idempotent (destination already matches)`)
      return 'worked'
    }
    await apiFetch(`/api/items/${item.id}/move-failed`, {
      method: 'POST',
      json: { reason: `destination exists with different sha256`, kind: 'move_failed' },
    })
    return 'worked'
  }

  // Idempotent: if fromPath equals finalPath (e.g. rename with same name
  // somehow lands here, or repeat trash → trash), skip the rename.
  if (fromPath === finalPath) {
    const ack = await apiFetch(`/api/items/${item.id}/moved`, {
      method: 'POST',
      json: { finalPath },
    })
    if (!ack.ok) {
      const t = await ack.text().catch(() => '')
      console.error(`[move] ack ${ack.status}: ${t.slice(0, 200)}`)
      return 'error'
    }
    console.log(`[move] ${item.id} idempotent (no-op rename)`)
    return 'worked'
  }

  if (isFirstTimeMove) {
    // COPY (not move) on first ingest: leave the original in place at sourcePath
    // (the user wants source files to persist; directory ingest must not gut
    // nested source trees). Re-ingest is prevented by the cortex-add watermark +
    // the Item.sha256 unique constraint, NOT by the file disappearing.
    //
    // Copy to a temp sibling, verify its hash, then atomically rename into place.
    // copyFile writes fresh bytes, so unlike the old atomic rename it can leave a
    // PARTIAL file on a crash / disk-full. Publishing via temp+rename means
    // finalPath is never a partial: a failed copy leaves only the temp (which the
    // dest-exists check ignores and the next attempt overwrites), so it can't
    // brick the item. The hash verify catches a silently-corrupted copy (bad
    // disk / iCloud race) before we file it as authoritative.
    const tmpPath = `${finalPath}.${item.id}.tmp`
    // Clear any stale/planted temp first: removes a leftover partial from a prior
    // crash AND neutralizes a pre-created symlink at this predictable path
    // (copyFile would otherwise follow the link and write through it). rm removes
    // the link itself, not its target, so the next copyFile writes a fresh file.
    await rm(tmpPath, { force: true })
    try {
      await copyFile(fromPath, tmpPath)
    } catch (e) {
      await rm(tmpPath, { force: true })
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: (e as NodeJS.ErrnoException).code || 'copy failed', kind: 'move_failed' },
      })
      return 'worked'
    }
    const copiedHash = await sha256File(tmpPath).catch(() => null)
    if (copiedHash !== item.sha256) {
      await rm(tmpPath, { force: true })
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: 'copy integrity check failed', kind: 'move_failed' },
      })
      return 'worked'
    }
    try {
      await rename(tmpPath, finalPath)
    } catch (e) {
      await rm(tmpPath, { force: true })
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: (e as NodeJS.ErrnoException).code || 'publish failed', kind: 'move_failed' },
      })
      return 'worked'
    }
  } else {
    // Repeat move within the archive (rename/refile/trash/restore): rename is
    // atomic and the bytes are already ours — no temp/verify needed.
    try {
      await rename(fromPath, finalPath)
    } catch (e) {
      await apiFetch(`/api/items/${item.id}/move-failed`, {
        method: 'POST',
        json: { reason: (e as NodeJS.ErrnoException).code || 'rename failed', kind: 'move_failed' },
      })
      return 'worked'
    }
  }

  // POST /moved with 3 retries on 5xx
  let posted = false
  for (let attempt = 1; attempt <= 3 && !posted; attempt++) {
    const r = await apiFetch(`/api/items/${item.id}/moved`, {
      method: 'POST',
      json: { finalPath },
    })
    if (r.ok) {
      posted = true
      break
    }
    if (r.status < 500) {
      const t = await r.text().catch(() => '')
      console.error(`[move] POST /moved ${r.status} non-retryable: ${t.slice(0, 200)}`)
      break
    }
    await new Promise((res) => setTimeout(res, Math.pow(3, attempt) * 1000))
  }
  if (!posted) {
    console.error(`[move] failed to POST /moved after retries (file moved on disk)`)
    return 'error'  // sweep will retry — mv is now idempotent above
  }

  console.log(`[move] ${item.id} → filed at ${finalPath} (${isFirstTimeMove ? 'copied' : 'moved'})`)
  return 'worked'
}

async function embedItem(item: ClaimedItem): Promise<'worked' | 'error'> {
  // Server only returns extractedText for stage=embed claims, so this should
  // always be populated. Guard defensively in case of races.
  const text = (item.extractedText ?? '').trim()
  if (text.length === 0) {
    console.error(`[embed] ${item.id} has empty extractedText; skipping`)
    return 'error'
  }

  const chunks = chunkText(text)
  if (chunks.length === 0) {
    console.error(`[embed] ${item.id} chunkText() produced 0 chunks; skipping`)
    return 'error'
  }

  let embeddings: number[][]
  try {
    embeddings = await embed(chunks.map((c) => c.text))
  } catch (e) {
    console.error(`[embed] ${item.id} OpenAI call failed:`, (e as Error).message)
    return 'error'  // sweep retries; chunkAttempts caps at 3
  }

  if (embeddings.length !== chunks.length) {
    console.error(`[embed] ${item.id} embeddings/chunks mismatch (${embeddings.length} vs ${chunks.length})`)
    return 'error'
  }

  const body = {
    chunks: chunks.map((c, i) => ({ ord: c.ord, text: c.text, embedding: embeddings[i] })),
  }
  const res = await apiFetch(`/api/items/${item.id}/chunks`, { method: 'POST', json: body })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    console.error(`[embed] POST chunks ${res.status}: ${t.slice(0, 200)}`)
    return 'error'
  }
  console.log(`[embed] ${item.id} → ${chunks.length} chunks`)
  return 'worked'
}

function resolveArchiveRoot(): string {
  // Prefer iCloud Documents if Desktop & Documents Folders toggle is ON,
  // otherwise fall back to ~/Documents/CortexArchive
  const home = homedir()
  const iCloudDocs = join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents')
  const localDocs = join(home, 'Documents')

  const override = process.env.CORTEX_ARCHIVE_ROOT
  if (override) return override

  try {
    // Sync; ok during one-time worker startup
    const fs = require('node:fs') as typeof import('node:fs')
    if (fs.existsSync(iCloudDocs)) return join(iCloudDocs, 'CortexArchive')
  } catch {}
  return join(localDocs, 'CortexArchive')
}

async function runLoop(stage: Stage): Promise<void> {
  // Independent per-stage loop. Drains bursts (immediate next tick on
  // success), otherwise sleeps the full interval. Network errors get logged
  // but don't kill the loop; the lease+sweep machinery handles recovery.
  while (true) {
    let r: 'worked' | 'idle' | 'error' = 'idle'
    try {
      r = await tickStage(stage)
    } catch (e) {
      console.error(`[${stage}] tick threw:`, e)
    }
    if (r !== 'worked') {
      await new Promise((res) => setTimeout(res, POLL_MS))
    }
  }
}

async function main() {
  console.log(`cortex worker starting; poll interval ${POLL_MS}ms; stages: ${STAGES.join(', ')}`)
  console.log(`archive root: ${resolveArchiveRoot()}`)

  // Three independent loops in one process. Node's event loop interleaves
  // them naturally; each is network-bound. Per-stage lease columns
  // (leasedAt for classify+move; chunkLeasedAt for embed) prevent races on
  // the same Item.
  await Promise.all(STAGES.map((s) => runLoop(s)))
}

main().catch((e) => {
  console.error('worker crashed:', e)
  process.exit(1)
})
