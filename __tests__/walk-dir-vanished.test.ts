// Unit: walkDir tolerates a file vanishing between readdir and stat (ENOENT)
// but still propagates other stat errors. Mocks only stat; readdir + setup are real.

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises')
  return { __esModule: true, ...actual, stat: jest.fn((...a: unknown[]) => (actual.stat as Function)(...a)) }
})

import { stat, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkDir, type WalkResult } from '@/agent/src/ingest-dir'
import { DEFAULT_IGNORE_DIRS } from '@/agent/src/ingest-filter'

const statMock = stat as unknown as jest.Mock
let tmp: string

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'cortex-vanish-'))
  await writeFile(join(tmp, 'a.pdf'), 'a')
  await writeFile(join(tmp, 'gone.pdf'), 'g')
})
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function collect(): Promise<WalkResult[]> {
  const out: WalkResult[] = []
  for await (const r of walkDir(tmp, { ignoreDirs: DEFAULT_IGNORE_DIRS, watermark: null })) {
    out.push(r)
  }
  return out
}

it('skips a file that vanishes (ENOENT) and keeps walking', async () => {
  const actual = jest.requireActual('node:fs/promises')
  statMock.mockImplementation((p: string) => {
    if (String(p).endsWith('gone.pdf')) {
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    return actual.stat(p)
  })
  const paths = (await collect()).filter((r) => r.decision === 'candidate').map((r) => r.path)
  expect(paths.some((p) => p.endsWith('a.pdf'))).toBe(true)
  expect(paths.some((p) => p.endsWith('gone.pdf'))).toBe(false)
})

it('propagates a non-ENOENT stat error (fast-fail preserved)', async () => {
  statMock.mockImplementation((p: string) => {
    const err = new Error('EACCES') as NodeJS.ErrnoException
    err.code = 'EACCES'
    throw err
  })
  await expect(collect()).rejects.toThrow(/EACCES/)
})
