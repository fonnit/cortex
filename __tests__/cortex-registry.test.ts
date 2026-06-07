// Unit: cortex-registry — key normalization, JSONL last-wins read with
// malformed-line tolerance, atomic append, and --since watermark floor.

import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  keyFor,
  readWatermark,
  writeWatermark,
  effectiveWatermark,
} from '@/agent/src/cortex-registry'

describe('keyFor', () => {
  it('resolves relative paths and strips trailing slashes to one key', () => {
    const a = keyFor('/Users/x/Downloads')
    const b = keyFor('/Users/x/Downloads/')
    expect(a).toBe(b)
  })
  it('produces an absolute path', () => {
    expect(keyFor('.').startsWith('/')).toBe(true)
  })
})

describe('readWatermark / writeWatermark', () => {
  let tmp: string
  let reg: string
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'cortex-reg-'))
    reg = join(tmp, 'sub', 'registry.jsonl') // sub/ tests mkdir recursive
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('returns null on first run (file absent)', async () => {
    expect(await readWatermark(reg, '/x')).toBeNull()
  })

  it('writes then reads back the watermark, creating the dir', async () => {
    await writeWatermark(reg, '/x', 1000, { enqueued: 3 })
    expect(await readWatermark(reg, '/x')).toBe(1000)
  })

  it('last-line-wins for a folder', async () => {
    await writeWatermark(reg, '/x', 1000)
    await writeWatermark(reg, '/x', 2000)
    await writeWatermark(reg, '/y', 5000)
    expect(await readWatermark(reg, '/x')).toBe(2000)
    expect(await readWatermark(reg, '/y')).toBe(5000)
  })

  it('returns null for a folder never recorded', async () => {
    await writeWatermark(reg, '/x', 1000)
    expect(await readWatermark(reg, '/other')).toBeNull()
  })

  it('skips malformed/torn lines instead of crashing', async () => {
    const flat = join(tmp, 'flat1.jsonl')
    await writeFile(
      flat,
      [
        JSON.stringify({ folder: '/x', watermark: 1000, at: 'a' }),
        '{ torn line not json',
        JSON.stringify({ folder: '/x', watermark: 3000, at: 'b' }),
        '',
      ].join('\n'),
    )
    expect(await readWatermark(flat, '/x')).toBe(3000)
  })

  it('ignores entries missing a numeric watermark', async () => {
    const flat = join(tmp, 'flat2.jsonl')
    await writeFile(
      flat,
      [
        JSON.stringify({ folder: '/x', watermark: 1000 }),
        JSON.stringify({ folder: '/x', watermark: 'nope' }),
      ].join('\n'),
    )
    expect(await readWatermark(flat, '/x')).toBe(1000)
  })

  it('appends atomically (single line per write)', async () => {
    await writeWatermark(reg, '/x', 1000)
    await writeWatermark(reg, '/x', 2000)
    const lines = (await readFile(reg, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
  })
})

describe('effectiveWatermark (--since floor)', () => {
  it('takes min when both present (since can only widen)', () => {
    expect(effectiveWatermark(2000, 1000)).toBe(1000) // since earlier widens
    expect(effectiveWatermark(1000, 5000)).toBe(1000) // newer since cannot skip ahead
  })
  it('uses since when nothing stored (first run + --since)', () => {
    expect(effectiveWatermark(null, 1234)).toBe(1234)
  })
  it('uses stored when no --since', () => {
    expect(effectiveWatermark(2000, null)).toBe(2000)
  })
  it('returns null when neither (first run, no --since → all candidates)', () => {
    expect(effectiveWatermark(null, null)).toBeNull()
  })
})
