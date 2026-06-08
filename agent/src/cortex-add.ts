#!/usr/bin/env node
// cortex add — enqueue a file, OR recursively ingest a directory.
//
// Usage:
//   cortex-add <file>                 enqueue one file (permissive; any type)
//   cortex-add <dir> [flags]          recursive directory ingest
//
// Flags (dir mode):
//   --dry-run        walk + filter + watermark, but POST nothing, write no
//                    watermark; print the would-enqueue count + per-ext tally
//   --force          ignore the per-folder watermark; re-offer the whole tree
//                    (backend sha256 still dedups)
//   --since <date>   YYYY-MM-DD floor; combined as min(since, storedWatermark)
//                    so it can only widen the backfill window, never skip ahead
//
// Two-layer dedup: a local per-folder timestamp watermark (~/.cortex/registry.jsonl,
// Layer 1, speed) plus the backend Item.sha256 unique constraint (Layer 2,
// authority). The walk hashes nothing it can avoid; the backend has the final say.
//
// FAST-FAIL: the first non-200/409 POST aborts the run and the watermark is NOT
// advanced — so a crashed/partial run never silently skips the files it didn't
// reach. The retry re-hashes from the old watermark; the backend 409s the done ones.

import { stat } from 'node:fs/promises'
import { resolve, basename, extname } from 'node:path'
import { parseArgs } from 'node:util'
import { apiFetch } from './clerk-m2m.js'
import { sha256File } from './hash.js'
import { mimeForExt, loadIgnoreConfig } from './ingest-filter.js'
import { walkDir } from './ingest-dir.js'
import {
  keyFor,
  readWatermark,
  writeWatermark,
  effectiveWatermark,
  defaultRegistryPath,
  defaultConfigPath,
} from './cortex-registry.js'

export type IngestOutcome = 'enqueued' | 'already-added' | 'in-trash'
type EnqueueItem = { id?: string; status?: string; deletedAt?: string | null } | null
export type IngestResult = { outcome: IngestOutcome; item: EnqueueItem }

// Shared per-file enqueue: hash + POST + map 200/409. Used by BOTH single-file
// and directory modes (DRY). Any other status THROWS (fast-fail).
export async function ingestFile(sourcePath: string, sizeBytes: number): Promise<IngestResult> {
  const ext = extname(sourcePath).toLowerCase()
  const mimeType = mimeForExt(ext)
  const sha256 = await sha256File(sourcePath)

  const res = await apiFetch('/api/items', {
    method: 'POST',
    json: { sourcePath, sha256, mimeType, sizeBytes },
  })

  if (res.status === 200) {
    const body = (await res.json().catch(() => ({}))) as { item?: EnqueueItem }
    return { outcome: 'enqueued', item: body.item ?? null }
  }
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as { item?: EnqueueItem }
    // 409 body item CAN be null (row hard-deleted mid-race) — guard before deref.
    const item = body.item ?? null
    return { outcome: item && item.deletedAt ? 'in-trash' : 'already-added', item }
  }

  const text = await res.text().catch(() => '')
  throw new Error(`POST /api/items failed for ${sourcePath}: ${res.status} ${text.slice(0, 200)}`)
}

export type Breakdown = {
  enqueued: number // dir+dry-run: would-enqueue candidate count
  alreadyAdded: number
  inTrash: number
  skippedOld: number
  ignored: number
  skippedSymlink: number
  extTally: Record<string, number>
  dryRun: boolean
}

export type DirIngestOptions = {
  force?: boolean
  dryRun?: boolean
  since?: number | null
  registryPath?: string
  configPath?: string
  now?: number // injectable run-start for tests
}

// Recursive directory ingest. Returns the breakdown. Throws on the first POST
// failure (fast-fail); on throw the watermark is left untouched.
export async function ingestDirectory(arg: string, opts: DirIngestOptions = {}): Promise<Breakdown> {
  const force = !!opts.force
  const dryRun = !!opts.dryRun
  const since = opts.since ?? null
  const registryPath = opts.registryPath ?? defaultRegistryPath()
  const configPath = opts.configPath ?? defaultConfigPath()
  const root = resolve(arg)
  const key = keyFor(arg)

  const ignoreDirs = await loadIgnoreConfig(configPath)
  const stored = force ? null : await readWatermark(registryPath, key)
  const watermark = force ? null : effectiveWatermark(stored, since)

  // Capture run-start BEFORE walking so files that arrive mid-run are caught
  // on the next run (their arrivalTs will exceed this watermark).
  const runStartedAt = opts.now ?? Date.now()

  const b: Breakdown = {
    enqueued: 0,
    alreadyAdded: 0,
    inTrash: 0,
    skippedOld: 0,
    ignored: 0,
    skippedSymlink: 0,
    extTally: {},
    dryRun,
  }

  for await (const r of walkDir(root, { ignoreDirs, watermark })) {
    if (r.decision === 'ignored') {
      b.ignored++
      continue
    }
    if (r.decision === 'skipped-symlink') {
      b.skippedSymlink++
      continue
    }
    if (r.decision === 'skipped-old') {
      b.skippedOld++
      continue
    }
    // candidate
    const ext = extname(r.path).toLowerCase()
    b.extTally[ext] = (b.extTally[ext] ?? 0) + 1
    if (dryRun) {
      b.enqueued++ // would-enqueue (pre-backend-dedup, local upper bound)
      continue
    }
    const { outcome } = await ingestFile(r.path, r.stats?.size ?? 0) // throws → abort, watermark unwritten
    if (outcome === 'enqueued') b.enqueued++
    else if (outcome === 'in-trash') b.inTrash++
    else b.alreadyAdded++
  }

  // Advance the watermark ONLY on a fully-successful real run (we got here
  // without a throw). Dry-run never writes.
  if (!dryRun) {
    await writeWatermark(registryPath, key, runStartedAt, { enqueued: b.enqueued })
  }
  return b
}

function formatBreakdown(b: Breakdown): string {
  if (b.dryRun) {
    const exts = Object.entries(b.extTally)
      .sort((a, c) => c[1] - a[1])
      .map(([e, n]) => `${e} ${n}`)
      .join(' · ')
    return [
      `[dry-run] would enqueue: ${b.enqueued}` + (exts ? `  (${exts})` : ''),
      `ignored: ${b.ignored} · skipped (older than last run): ${b.skippedOld} · skipped (symlink): ${b.skippedSymlink}`,
    ].join('\n')
  }
  return (
    `enqueued: ${b.enqueued} · already added: ${b.alreadyAdded} · in trash: ${b.inTrash} · ` +
    `skipped (older than last run): ${b.skippedOld} · ignored: ${b.ignored} · skipped (symlink): ${b.skippedSymlink}`
  )
}

// Parse a --since YYYY-MM-DD value to epoch ms. Throws on garbage.
export function parseSince(value: string): number {
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) {
    throw new Error(`--since must be a valid date (YYYY-MM-DD); got "${value}"`)
  }
  return ms
}

export async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv.slice(2),
    allowPositionals: true,
    options: {
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      since: { type: 'string' },
    },
  })

  const arg = positionals[0]
  if (!arg) {
    console.error('Usage: cortex add <file|dir> [--dry-run] [--force] [--since YYYY-MM-DD]')
    return 2
  }
  const target = resolve(arg)

  let stats
  try {
    stats = await stat(target)
  } catch {
    console.error(`Path not found: ${target}`)
    return 1
  }

  if (stats.isDirectory()) {
    const since = values.since ? parseSince(values.since) : null
    const b = await ingestDirectory(arg, {
      force: values.force,
      dryRun: values['dry-run'],
      since,
    })
    console.log(formatBreakdown(b))
    return 0
  }

  if (!stats.isFile()) {
    console.error(`Not a file or directory: ${target}`)
    return 1
  }

  // Single-file mode: permissive (no extension filter), unchanged behavior.
  const { outcome, item } = await ingestFile(target, stats.size)
  if (outcome === 'enqueued') {
    console.log(`enqueued: ${basename(target)} (id=${item?.id}, status=${item?.status})`)
  } else if (outcome === 'in-trash') {
    console.log(`duplicate (in trash): ${item?.id ?? '(unknown)'}`)
  } else {
    console.log(
      `duplicate: already added${item ? ` as ${item.id} (status=${item.status})` : ''}`,
    )
  }
  return 0
}

// Only auto-run when invoked as the CLI entry (tsx src/cortex-add.ts), not when
// imported by jest. Match the script basename exactly — a substring check would
// misfire on any wrapper path or temp dir containing "cortex-add".
const invokedAs = process.argv[1] ? basename(process.argv[1]) : ''
if (invokedAs === 'cortex-add.ts' || invokedAs === 'cortex-add.js') {
  run(process.argv)
    .then((code) => {
      if (code !== 0) process.exit(code)
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e)
      process.exit(1)
    })
}
