// Pure predicates for directory ingest (`cortex add <dir>`).
//
// Three concerns, all side-effect-free except loadIgnoreConfig (reads one file):
//   - shouldIgnoreDir : prune a directory from the recursive walk
//   - shouldIngestFile: keep/skip a file by name + extension
//   - arrivalTs       : "when did this land in the folder" timestamp
//
// The MIME allowlist is the single source of truth for which extensions are
// ingestable; cortex-add.ts imports it for the single-file path too (DRY).

import { extname } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'

// Extension → MIME. Lifted from cortex-add.ts so both the single-file path and
// the directory walk share one allowlist. Keys ARE the supported-extension set.
export const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export const SUPPORTED_EXTS: ReadonlySet<string> = new Set(Object.keys(MIME_BY_EXT))

export function mimeForExt(ext: string): string | null {
  return MIME_BY_EXT[ext.toLowerCase()] ?? null
}

// Directory names pruned from the recursive walk by default. Dot-prefixed dirs
// (.git, .venv, .cache, .idea …) are ALWAYS pruned by the dotfolder rule in
// shouldIgnoreDir, so this list only needs the non-dot dev/build artifacts.
export const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  '__pycache__',
  'venv',
])

// Partial-download / temp suffixes. These also fail the SUPPORTED_EXTS check,
// but the explicit list keeps them out even if the allowlist later grows, and
// documents intent.
const PARTIAL_DOWNLOAD_EXTS: ReadonlySet<string> = new Set([
  '.crdownload',
  '.part',
  '.download',
  '.tmp',
])

// True → do not descend into this directory.
// `name` is the basename (e.g. "node_modules"), not a path.
export function shouldIgnoreDir(name: string, ignoreDirs: ReadonlySet<string> = DEFAULT_IGNORE_DIRS): boolean {
  if (name.startsWith('.')) return true // dotfolders: .git, .venv, .cache, …
  return ignoreDirs.has(name)
}

// True → enqueue this file. `name` is the basename.
export function shouldIngestFile(name: string, allowlist: ReadonlySet<string> = SUPPORTED_EXTS): boolean {
  if (name.startsWith('.')) return false // dotfiles incl. .DS_Store
  const ext = extname(name).toLowerCase()
  if (ext === '') return false
  if (PARTIAL_DOWNLOAD_EXTS.has(ext)) return false
  return allowlist.has(ext)
}

// "Arrival" timestamp in epoch ms. We take the max of the three stat times so
// that a file moved into the folder with a preserved-old mtime still reads as
// recent (ctime/birthtime update on the move). birthtimeMs can be 0 on some
// filesystems; Math.max tolerates it.
export function arrivalTs(stats: Pick<Stats, 'mtimeMs' | 'ctimeMs' | 'birthtimeMs'>): number {
  return Math.max(stats.mtimeMs, stats.ctimeMs, stats.birthtimeMs)
}

type IgnoreConfig = {
  // Names added to the defaults (merge). Ignored when replace is true.
  ignoreDirs?: string[]
  // When true, ignoreDirs REPLACES the defaults instead of merging.
  ignoreDirsReplace?: boolean
}

// Merge a parsed config object into the effective ignore set. Pure — no IO.
export function mergeIgnoreDirs(config: IgnoreConfig | null): Set<string> {
  if (!config || !Array.isArray(config.ignoreDirs)) return new Set(DEFAULT_IGNORE_DIRS)
  if (config.ignoreDirsReplace) return new Set(config.ignoreDirs)
  return new Set([...DEFAULT_IGNORE_DIRS, ...config.ignoreDirs])
}

// Load ~/.cortex/config.json and resolve the ignore set.
//   - file absent           → defaults (not an error)
//   - malformed JSON / shape → throw (fast-fail; user prefers loud failures)
export async function loadIgnoreConfig(configPath: string): Promise<Set<string>> {
  let raw: string
  try {
    raw = await readFile(configPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Set(DEFAULT_IGNORE_DIRS)
    throw e
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`cortex config at ${configPath} is not valid JSON: ${(e as Error).message}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`cortex config at ${configPath} must be a JSON object`)
  }
  return mergeIgnoreDirs(parsed as IgnoreConfig)
}
