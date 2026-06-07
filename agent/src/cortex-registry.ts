// Local per-folder ingest watermark — Layer 1 of the two-layer dedup.
//
// Stored as append-only JSONL at ~/.cortex/registry.jsonl, one line per scan:
//   {"folder":"/Users/x/Downloads","watermark":1717700000000,"at":"...","enqueued":12}
// Read is last-line-wins per folder. A watermark line is well under PIPE_BUF
// (4096B), so a single appendFile is atomic on POSIX — concurrent cron+manual
// runs can't tear a line. readWatermark skips any unparseable line rather than
// crashing.
//
// AUTHORITY NOTE: this is a SPEED layer, not the dedup authority. The backend
// Item.sha256 unique constraint is authoritative. The watermark may skip work;
// it must never be the sole reason a file can't be ingested (--force bypasses).

import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function cortexDir(): string {
  return process.env.CORTEX_HOME ?? join(homedir(), '.cortex')
}
export function defaultRegistryPath(): string {
  return join(cortexDir(), 'registry.jsonl')
}
export function defaultConfigPath(): string {
  return join(cortexDir(), 'config.json')
}

// Normalize a CLI folder argument to its registry key. resolve() collapses
// relative paths and trailing slashes; no symlink realpath (Issue 2).
export function keyFor(arg: string): string {
  return resolve(arg)
}

type RegistryEntry = {
  folder: string
  watermark: number // epoch ms (run-start of the scan that wrote it)
  at: string // ISO, human-readable
  enqueued?: number
}

// Last watermark recorded for this folder key, or null if never scanned.
export async function readWatermark(registryPath: string, key: string): Promise<number | null> {
  let raw: string
  try {
    raw = await readFile(registryPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  let result: number | null = null
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: unknown
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue // skip torn/malformed line, don't crash the run
    }
    if (
      entry &&
      typeof entry === 'object' &&
      (entry as RegistryEntry).folder === key &&
      typeof (entry as RegistryEntry).watermark === 'number'
    ) {
      result = (entry as RegistryEntry).watermark // last-wins
    }
  }
  return result
}

// Atomically append a watermark line. Creates ~/.cortex/ if needed.
export async function writeWatermark(
  registryPath: string,
  key: string,
  watermarkMs: number,
  meta?: { enqueued?: number; at?: string },
): Promise<void> {
  await mkdir(dirname(registryPath), { recursive: true })
  const entry: RegistryEntry = {
    folder: key,
    watermark: watermarkMs,
    at: meta?.at ?? new Date(watermarkMs).toISOString(),
    enqueued: meta?.enqueued,
  }
  await appendFile(registryPath, JSON.stringify(entry) + '\n', 'utf8')
}

// Effective filter floor (Issue 3): --since can only WIDEN the window
// (reach further back), never skip ahead past what's already been scanned.
//   both present → min(since, stored)
//   since only   → since
//   stored only  → stored
//   neither      → null (no floor; everything is a candidate, e.g. first run)
export function effectiveWatermark(stored: number | null, since: number | null): number | null {
  if (since !== null && stored !== null) return Math.min(since, stored)
  if (since !== null) return since
  return stored
}
