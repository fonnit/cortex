// Unit: cortex-add directory ingest — ingestFile mapping, fast-fail,
// 409-null guard, dry-run, force, watermark idempotency, single-file regression.

import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Mock the worker auth/transport layer so no real HTTP happens.
jest.mock('@/agent/src/clerk-m2m', () => ({ apiFetch: jest.fn() }))
import { apiFetch } from '@/agent/src/clerk-m2m'
import {
  ingestFile,
  ingestDirectory,
  parseSince,
  run,
} from '@/agent/src/cortex-add'
import { readWatermark } from '@/agent/src/cortex-registry'

const mockFetch = apiFetch as jest.Mock

function res(status: number, body: unknown = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

let tmp: string
let reg: string
let cfg: string

beforeEach(async () => {
  mockFetch.mockReset()
  tmp = await mkdtemp(join(tmpdir(), 'cortex-add-'))
  reg = join(tmp, 'registry.jsonl')
  cfg = join(tmp, 'config.json') // absent → defaults
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

// root/ with 2 candidates, 1 ignored dotfile, 1 pruned dir
async function fixture(): Promise<string> {
  const root = join(tmp, 'src')
  await mkdir(root)
  await writeFile(join(root, 'a.pdf'), 'a')
  await writeFile(join(root, 'b.png'), 'b')
  await writeFile(join(root, '.DS_Store'), 'x')
  await mkdir(join(root, 'node_modules'))
  await writeFile(join(root, 'node_modules', 'dep.pdf'), 'd')
  return root
}

describe('ingestFile (200/409 mapping + null guard)', () => {
  it('maps 200 → enqueued', async () => {
    mockFetch.mockResolvedValue(res(200, { item: { id: 'i1', status: 'pending_classification' } }))
    const f = join(tmp, 'one.pdf')
    await writeFile(f, 'x')
    const r = await ingestFile(f, 1)
    expect(r.outcome).toBe('enqueued')
    expect(r.item?.id).toBe('i1')
  })
  it('maps 409 with live item → already-added', async () => {
    mockFetch.mockResolvedValue(res(409, { item: { id: 'i2', status: 'filed', deletedAt: null } }))
    const f = join(tmp, 'two.pdf')
    await writeFile(f, 'x')
    expect((await ingestFile(f, 1)).outcome).toBe('already-added')
  })
  it('maps 409 with deletedAt → in-trash', async () => {
    mockFetch.mockResolvedValue(res(409, { item: { id: 'i3', status: 'filed', deletedAt: '2026-01-01' } }))
    const f = join(tmp, 'three.pdf')
    await writeFile(f, 'x')
    expect((await ingestFile(f, 1)).outcome).toBe('in-trash')
  })
  it('does NOT crash on 409 with item:null (hard-delete race)', async () => {
    mockFetch.mockResolvedValue(res(409, { item: null }))
    const f = join(tmp, 'four.pdf')
    await writeFile(f, 'x')
    const r = await ingestFile(f, 1)
    expect(r.outcome).toBe('already-added')
    expect(r.item).toBeNull()
  })
  it('throws (fast-fail) on any other status', async () => {
    mockFetch.mockResolvedValue(res(500, 'boom'))
    const f = join(tmp, 'five.pdf')
    await writeFile(f, 'x')
    await expect(ingestFile(f, 1)).rejects.toThrow(/POST \/api\/items failed/)
  })
})

describe('ingestDirectory', () => {
  it('enqueues candidates, prunes node_modules, buckets ignored, writes watermark', async () => {
    const root = await fixture()
    mockFetch.mockResolvedValue(res(200, { item: { id: 'x', status: 'pending_classification' } }))
    const b = await ingestDirectory(root, { registryPath: reg, configPath: cfg, now: 1000 })
    expect(b.enqueued).toBe(2) // a.pdf + b.png
    expect(b.ignored).toBe(1) // .DS_Store
    expect(mockFetch).toHaveBeenCalledTimes(2) // node_modules/dep.pdf never POSTed
    expect(await readWatermark(reg, root)).toBe(1000) // run-start written
  })

  it('--dry-run POSTs nothing and writes no watermark', async () => {
    const root = await fixture()
    const b = await ingestDirectory(root, { dryRun: true, registryPath: reg, configPath: cfg, now: 1000 })
    expect(b.enqueued).toBe(2) // would-enqueue
    expect(b.dryRun).toBe(true)
    expect(b.extTally['.pdf']).toBe(1)
    expect(b.extTally['.png']).toBe(1)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(await readWatermark(reg, root)).toBeNull()
  })

  it('FAST-FAIL: first POST error aborts and does NOT advance the watermark', async () => {
    const root = await fixture()
    mockFetch.mockResolvedValueOnce(res(200, { item: { id: 'ok' } })) // first file ok
    mockFetch.mockResolvedValueOnce(res(503, 'down')) // second file fails
    await expect(
      ingestDirectory(root, { registryPath: reg, configPath: cfg, now: 1000 }),
    ).rejects.toThrow(/POST \/api\/items failed/)
    expect(await readWatermark(reg, root)).toBeNull() // watermark untouched
  })

  it('is idempotent: a second run after the watermark enqueues zero', async () => {
    const root = await fixture()
    mockFetch.mockResolvedValue(res(200, { item: { id: 'x' } }))
    // Run 1 with a future run-start so the fixtures fall below the watermark next time.
    await ingestDirectory(root, { registryPath: reg, configPath: cfg, now: Date.now() + 1_000_000 })
    mockFetch.mockClear()
    const b2 = await ingestDirectory(root, { registryPath: reg, configPath: cfg, now: Date.now() + 2_000_000 })
    expect(b2.enqueued).toBe(0)
    expect(b2.skippedOld).toBe(2)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('--force ignores a future watermark and re-offers everything', async () => {
    const root = await fixture()
    mockFetch.mockResolvedValue(res(200, { item: { id: 'x' } }))
    await ingestDirectory(root, { registryPath: reg, configPath: cfg, now: Date.now() + 1_000_000 })
    mockFetch.mockClear()
    const b = await ingestDirectory(root, { force: true, registryPath: reg, configPath: cfg, now: 5000 })
    expect(b.enqueued).toBe(2) // watermark bypassed
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('buckets 409-in-trash via the directory path', async () => {
    const root = await fixture()
    mockFetch.mockResolvedValue(res(409, { item: { id: 'z', deletedAt: '2026-01-01' } }))
    const b = await ingestDirectory(root, { registryPath: reg, configPath: cfg, now: 1000 })
    expect(b.inTrash).toBe(2)
    expect(b.enqueued).toBe(0)
  })
})

describe('parseSince', () => {
  it('parses a YYYY-MM-DD date', () => {
    expect(parseSince('2026-01-01')).toBe(Date.parse('2026-01-01'))
  })
  it('throws on garbage', () => {
    expect(() => parseSince('not-a-date')).toThrow(/valid date/)
  })
})

describe('single-file mode (regression: unchanged behavior)', () => {
  it('enqueues a single file regardless of extension (permissive)', async () => {
    mockFetch.mockResolvedValue(res(200, { item: { id: 's1', status: 'pending_classification' } }))
    const f = join(tmp, 'weird.xyz') // unsupported ext still enqueues in single-file mode
    await writeFile(f, 'x')
    const code = await run(['node', 'cortex-add', f])
    expect(code).toBe(0)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [, opts] = mockFetch.mock.calls[0]
    expect(opts.json.sourcePath).toBe(f)
    expect(opts.json.mimeType).toBeNull() // unsupported ext → null mime, still sent
  })

  it('returns usage code 2 with no path', async () => {
    expect(await run(['node', 'cortex-add'])).toBe(2)
  })
})
