// Unit: ingest-filter pure predicates (dir prune, file allowlist, arrivalTs,
// ignore-config merge + load).

import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  shouldIgnoreDir,
  shouldIngestFile,
  arrivalTs,
  mergeIgnoreDirs,
  loadIgnoreConfig,
  DEFAULT_IGNORE_DIRS,
  mimeForExt,
} from '@/agent/src/ingest-filter'

describe('shouldIgnoreDir', () => {
  it('prunes default dev/build dirs', () => {
    expect(shouldIgnoreDir('node_modules')).toBe(true)
    expect(shouldIgnoreDir('dist')).toBe(true)
    expect(shouldIgnoreDir('__pycache__')).toBe(true)
  })
  it('prunes any dotfolder (.git, .venv, .cache)', () => {
    expect(shouldIgnoreDir('.git')).toBe(true)
    expect(shouldIgnoreDir('.venv')).toBe(true)
    expect(shouldIgnoreDir('.cache')).toBe(true)
  })
  it('descends into a normal dir', () => {
    expect(shouldIgnoreDir('Invoices')).toBe(false)
    expect(shouldIgnoreDir('2025')).toBe(false)
  })
  it('honors a custom ignore set (config-driven)', () => {
    const custom = new Set(['secret'])
    expect(shouldIgnoreDir('secret', custom)).toBe(true)
    expect(shouldIgnoreDir('node_modules', custom)).toBe(false) // replaced, not merged
    expect(shouldIgnoreDir('.git', custom)).toBe(true) // dotfolder rule still applies
  })
})

describe('shouldIngestFile', () => {
  it('keeps supported extensions', () => {
    expect(shouldIngestFile('invoice.pdf')).toBe(true)
    expect(shouldIngestFile('scan.HEIC')).toBe(true) // case-insensitive
    expect(shouldIngestFile('notes.md')).toBe(true)
  })
  it('skips dotfiles incl. .DS_Store', () => {
    expect(shouldIngestFile('.DS_Store')).toBe(false)
    expect(shouldIngestFile('.hidden.pdf')).toBe(false)
  })
  it('skips partial-download suffixes', () => {
    expect(shouldIngestFile('big.pdf.crdownload')).toBe(false)
    expect(shouldIngestFile('x.part')).toBe(false)
    expect(shouldIngestFile('y.download')).toBe(false)
    expect(shouldIngestFile('z.tmp')).toBe(false)
  })
  it('skips unsupported extensions', () => {
    expect(shouldIngestFile('installer.dmg')).toBe(false)
    expect(shouldIngestFile('clip.mp4')).toBe(false)
    expect(shouldIngestFile('archive.zip')).toBe(false)
  })
  it('skips extensionless files', () => {
    expect(shouldIngestFile('README')).toBe(false)
  })
})

describe('arrivalTs', () => {
  it('returns the max of the three stat times', () => {
    expect(arrivalTs({ mtimeMs: 100, ctimeMs: 200, birthtimeMs: 150 })).toBe(200)
  })
  it('counts a preserved-old-mtime file as recent via ctime', () => {
    // file content from 2022 (low mtime), moved into folder today (high ctime)
    const ts = arrivalTs({ mtimeMs: 1_000, ctimeMs: 9_999_999, birthtimeMs: 1_000 })
    expect(ts).toBe(9_999_999)
  })
  it('tolerates birthtimeMs === 0', () => {
    expect(arrivalTs({ mtimeMs: 500, ctimeMs: 500, birthtimeMs: 0 })).toBe(500)
  })
})

describe('mimeForExt', () => {
  it('maps known extensions, null for unknown', () => {
    expect(mimeForExt('.pdf')).toBe('application/pdf')
    expect(mimeForExt('.JPG')).toBe('image/jpeg')
    expect(mimeForExt('.xyz')).toBeNull()
  })
})

describe('mergeIgnoreDirs', () => {
  it('returns defaults for null config', () => {
    expect(mergeIgnoreDirs(null)).toEqual(new Set(DEFAULT_IGNORE_DIRS))
  })
  it('merges config dirs with defaults by default', () => {
    const merged = mergeIgnoreDirs({ ignoreDirs: ['secret'] })
    expect(merged.has('secret')).toBe(true)
    expect(merged.has('node_modules')).toBe(true)
  })
  it('replaces defaults when ignoreDirsReplace is true', () => {
    const replaced = mergeIgnoreDirs({ ignoreDirs: ['only'], ignoreDirsReplace: true })
    expect(replaced.has('only')).toBe(true)
    expect(replaced.has('node_modules')).toBe(false)
  })
})

describe('loadIgnoreConfig', () => {
  let tmp: string
  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'cortex-cfg-'))
  })
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('returns defaults when the file is absent', async () => {
    const set = await loadIgnoreConfig(join(tmp, 'nope.json'))
    expect(set).toEqual(new Set(DEFAULT_IGNORE_DIRS))
  })
  it('merges a valid config file', async () => {
    const p = join(tmp, 'good.json')
    await writeFile(p, JSON.stringify({ ignoreDirs: ['archive-raw'] }))
    const set = await loadIgnoreConfig(p)
    expect(set.has('archive-raw')).toBe(true)
    expect(set.has('node_modules')).toBe(true)
  })
  it('throws (fast-fail) on malformed JSON', async () => {
    const p = join(tmp, 'bad.json')
    await writeFile(p, '{ not valid json')
    await expect(loadIgnoreConfig(p)).rejects.toThrow(/not valid JSON/)
  })
  it('throws when the config is not an object', async () => {
    const p = join(tmp, 'arr.json')
    await writeFile(p, '[1,2,3]')
    await expect(loadIgnoreConfig(p)).rejects.toThrow(/must be a JSON object/)
  })
})
