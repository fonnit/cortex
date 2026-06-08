// Recursive prune-walk for `cortex add <dir>`.
//
// Yields a decision per leaf so the caller can build the 5-bucket breakdown
// (OV #12 — a candidate-only generator can't report ignored/skipped counts):
//   candidate       → enqueue (passes filter + watermark); carries stats
//   ignored         → failed the filename/extension filter
//   skipped-old     → older than the watermark; carries stats
//   skipped-symlink → a symlink (file or dir); not followed (OV #10)
//
// Ignored directories are pruned (never descended), so node_modules / .git are
// cheap. readdir errors propagate (fast-fail; no silent skipping of a dir we
// were told to walk).

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { shouldIgnoreDir, shouldIngestFile, arrivalTs } from './ingest-filter.js'
import type { Stats } from 'node:fs'

export type WalkDecision = 'candidate' | 'ignored' | 'skipped-old' | 'skipped-symlink'

export type WalkResult = {
  path: string
  decision: WalkDecision
  stats?: Stats // present for candidate + skipped-old (needed downstream)
}

export type WalkOptions = {
  ignoreDirs: ReadonlySet<string>
  watermark: number | null // null → no floor (first run / --force): all pass
  allowlist?: ReadonlySet<string>
}

export async function* walkDir(root: string, opts: WalkOptions): AsyncGenerator<WalkResult> {
  const entries = await readdir(root, { withFileTypes: true })
  for (const dirent of entries) {
    const full = join(root, dirent.name)

    // Symlinks (file or dir) are never followed — cycle safety + the user
    // didn't ask to ingest link targets. Reported, not silently dropped.
    if (dirent.isSymbolicLink()) {
      yield { path: full, decision: 'skipped-symlink' }
      continue
    }

    if (dirent.isDirectory()) {
      if (shouldIgnoreDir(dirent.name, opts.ignoreDirs)) continue // prune
      yield* walkDir(full, opts)
      continue
    }

    if (!dirent.isFile()) continue // sockets, fifos, devices

    if (!shouldIngestFile(dirent.name, opts.allowlist)) {
      yield { path: full, decision: 'ignored' }
      continue
    }

    let stats: Stats
    try {
      stats = await stat(full)
    } catch (e) {
      // File vanished between readdir and stat (e.g. a browser temp file in
      // ~/Downloads removed mid-walk). It's gone — nothing to ingest. Skip it
      // and keep walking; one transient deletion must not abort the whole run.
      // Non-ENOENT stat errors (and all readdir errors) still propagate.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw e
    }
    if (opts.watermark !== null && arrivalTs(stats) < opts.watermark) {
      yield { path: full, decision: 'skipped-old', stats }
      continue
    }
    yield { path: full, decision: 'candidate', stats }
  }
}
