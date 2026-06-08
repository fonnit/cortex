// Unit: text-extract dispatcher classifies file extensions correctly.
//
// ocr-runner is mocked: it owns import.meta.url (ESM-only) which jest's CommonJS
// runtime can't parse, and mocking it keeps the OCR native-binary boundary out
// of the test. The .png/.pdf-scan tests then verify dispatch routes to the OCR
// runner rather than shelling out to the real Swift binary.

jest.mock('@/agent/src/ocr-runner', () => ({ runVisionOcr: jest.fn() }))

import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runVisionOcr } from '@/agent/src/ocr-runner'

const mockOcr = runVisionOcr as jest.Mock

let tmp: string

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'cortex-test-'))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
})

beforeEach(() => mockOcr.mockReset())

describe('text-extract dispatch', () => {
  it('returns text mode for .txt', async () => {
    const { extract } = await import('@/agent/src/text-extract')
    const f = join(tmp, 'a.txt')
    await writeFile(f, 'hello cortex')
    const r = await extract(f)
    expect(r.kind).toBe('text')
    if (r.kind === 'text') {
      expect(r.content).toBe('hello cortex')
      expect(r.source).toBe('plain_text')
    }
    expect(mockOcr).not.toHaveBeenCalled()
  })

  it('returns text mode for .md', async () => {
    const { extract } = await import('@/agent/src/text-extract')
    const f = join(tmp, 'note.md')
    await writeFile(f, '# heading\n\nbody')
    const r = await extract(f)
    expect(r.kind).toBe('text')
  })

  it('routes .png to Vision OCR and returns ocr_image text', async () => {
    mockOcr.mockResolvedValue('  recognized text  ')
    const { extract } = await import('@/agent/src/text-extract')
    const f = join(tmp, 'pic.png')
    await writeFile(f, Buffer.from([0x89, 0x50, 0x4e, 0x47])) // PNG magic
    const r = await extract(f)
    expect(mockOcr).toHaveBeenCalledWith(f)
    expect(r.kind).toBe('text')
    if (r.kind === 'text') {
      expect(r.source).toBe('ocr_image')
      expect(r.content).toBe('recognized text') // trimmed
    }
  })

  it('returns unsupported for unknown extensions', async () => {
    const { extract } = await import('@/agent/src/text-extract')
    const f = join(tmp, 'thing.numbers')
    await writeFile(f, 'fake content')
    const r = await extract(f)
    expect(r.kind).toBe('unsupported')
    expect(mockOcr).not.toHaveBeenCalled()
  })

  it('throws ENOENT when file is missing', async () => {
    const { extract } = await import('@/agent/src/text-extract')
    await expect(extract(join(tmp, 'missing.txt'))).rejects.toThrow()
  })
})
