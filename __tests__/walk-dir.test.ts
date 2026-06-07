// Unit: ingest-dir recursive prune-walk against a real tmpdir fixture tree.

import { mkdtemp, rm, mkdir, writeFile, symlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkDir, type WalkResult, type WalkDecision } from '@/agent/src/ingest-dir'
import { DEFAULT_IGNORE_DIRS } from '@/agent/src/ingest-filter'

let tmp: string

// fixture tree:
//   root/
//     a.pdf              candidate
//     .DS_Store          ignored (dotfile)
//     junk.dmg           ignored (unsupported)
//     old.pdf            candidate or skipped-old (mtime set to 2020)
//     node_modules/x.pdf pruned (never visited)
//     .git/y.pdf         pruned (dotfolder)
//     sub/b.png          candidate (recursion)
//     link.pdf -> a.pdf  skipped-symlink
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'cortex-walk-'))
  await writeFile(join(tmp, 'a.pdf'), 'a')
  await writeFile(join(tmp, '.DS_Store'), 'x')
  await writeFile(join(tmp, 'junk.dmg'), 'x')
  await writeFile(join(tmp, 'old.pdf'), 'old')
  const old = new Date('2020-01-01T00:00:00Z')
  await utimes(join(tmp, 'old.pdf'), old, old)
  await mkdir(join(tmp, 'node_modules'))
  await writeFile(join(tmp, 'node_modules', 'x.pdf'), 'x')
  await mkdir(join(tmp, '.git'))
  await writeFile(join(tmp, '.git', 'y.pdf'), 'y')
  await mkdir(join(tmp, 'sub'))
  await writeFile(join(tmp, 'sub', 'b.png'), 'b')
  await symlink(join(tmp, 'a.pdf'), join(tmp, 'link.pdf'))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function collect(watermark: number | null): Promise<WalkResult[]> {
  const out: WalkResult[] = []
  for await (const r of walkDir(tmp, { ignoreDirs: DEFAULT_IGNORE_DIRS, watermark })) {
    out.push(r)
  }
  return out
}

function byDecision(results: WalkResult[], d: WalkDecision): string[] {
  return results.filter((r) => r.decision === d).map((r) => r.path.replace(tmp + '/', ''))
}

describe('walkDir', () => {
  it('finds candidates, recurses, and never descends into pruned dirs', async () => {
    const results = await collect(null)
    const candidates = byDecision(results, 'candidate')
    expect(candidates).toContain('a.pdf')
    expect(candidates).toContain('old.pdf') // watermark null → not skipped
    expect(candidates).toContain('sub/b.png') // recursion
    // pruned dirs: no path under node_modules/ or .git/ appears at all
    expect(results.some((r) => r.path.includes('node_modules'))).toBe(false)
    expect(results.some((r) => r.path.includes('.git'))).toBe(false)
  })

  it('buckets dotfiles and unsupported types as ignored', async () => {
    const ignored = byDecision(await collect(null), 'ignored')
    expect(ignored).toContain('.DS_Store')
    expect(ignored).toContain('junk.dmg')
  })

  it('reports symlinks as skipped-symlink, never follows them', async () => {
    const sym = byDecision(await collect(null), 'skipped-symlink')
    expect(sym).toContain('link.pdf')
  })

  it('marks everything skipped-old when the watermark is in the future', async () => {
    // Note: utimes only backdates mtime; ctime stays fresh, so arrivalTs (max of
    // the three) reads recent for every fixture. That preserved-mtime-still-fresh
    // behavior is unit-tested in arrivalTs; here we exercise the walker's
    // watermark branch deterministically with a future cutoff.
    const future = Date.now() + 1_000_000
    const results = await collect(future)
    const old = byDecision(results, 'skipped-old')
    expect(old).toContain('a.pdf')
    expect(old).toContain('sub/b.png')
    expect(byDecision(results, 'candidate')).toHaveLength(0)
    // skipped-old must carry stats (downstream needs them)
    expect(results.find((r) => r.decision === 'skipped-old')?.stats).toBeDefined()
  })

  it('passes all supported files as candidates with a null watermark', async () => {
    const cand = byDecision(await collect(null), 'candidate')
    expect(cand).toContain('a.pdf')
    expect(cand).toContain('old.pdf') // arrivalTs uses fresh ctime
    expect(cand).toContain('sub/b.png')
  })

  it('candidate results carry stats; ignored do not', async () => {
    const results = await collect(null)
    const cand = results.find((r) => r.decision === 'candidate')
    const ign = results.find((r) => r.decision === 'ignored')
    expect(cand?.stats).toBeDefined()
    expect(ign?.stats).toBeUndefined()
  })
})
