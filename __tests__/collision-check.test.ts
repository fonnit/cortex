// Unit tests for lib/collision-check.ts.
//
// Covers:
//   - case-insensitive filename collision (Invoice.pdf vs invoice.pdf)
//   - extension awareness (invoice.pdf and invoice.jpg do NOT collide)
//   - self-exclusion (renaming an item doesn't collide with itself)
//   - soft-deleted items are excluded from the candidate set
//   - extension derived from finalPath when present, sourcePath otherwise

jest.mock('@/lib/prisma', () => ({
  prisma: {
    item: {
      findMany: jest.fn(),
    },
  },
}))

import { prisma } from '@/lib/prisma'
import { checkFilenameCollision } from '@/lib/collision-check'

const findMany = prisma.item.findMany as jest.Mock

describe('checkFilenameCollision', () => {
  beforeEach(() => {
    findMany.mockReset()
  })

  it('returns null when no candidates in the target folder', async () => {
    findMany.mockResolvedValueOnce([])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toBeNull()
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      folderId: 'folder-1',
      deletedAt: null,
      id: { not: 'self-1' },
      finalFilename: { not: null },
    })
  })

  it('flags a case-insensitive name collision (Invoice vs invoice)', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-1',
        finalFilename: 'Invoice',
        finalPath: '/archive/finance/Invoice.pdf',
        sourcePath: '/downloads/Invoice.pdf',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toEqual({ existingId: 'other-1', existingFilename: 'Invoice' })
  })

  it('does NOT collide on same name + different extension', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-jpg',
        finalFilename: 'invoice',
        finalPath: '/archive/finance/invoice.jpg',
        sourcePath: '/downloads/invoice.jpg',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toBeNull()
  })

  it('treats extensions case-insensitively (.PDF vs .pdf)', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-pdf',
        finalFilename: 'invoice',
        finalPath: '/archive/finance/invoice.PDF',
        sourcePath: '/downloads/invoice.PDF',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toEqual({ existingId: 'other-pdf', existingFilename: 'invoice' })
  })

  it('uses finalPath for extension when present (post-filing operation)', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-1',
        finalFilename: 'invoice',
        // finalPath has .pdf — the candidate is in our archive
        finalPath: '/archive/finance/invoice.pdf',
        // sourcePath has a different ext — must NOT win
        sourcePath: '/downloads/invoice.jpg',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toEqual({ existingId: 'other-1', existingFilename: 'invoice' })
  })

  it('falls back to sourcePath for extension when finalPath is null', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-1',
        finalFilename: 'invoice',
        finalPath: null,
        sourcePath: '/downloads/invoice.pdf',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toEqual({ existingId: 'other-1', existingFilename: 'invoice' })
  })

  it('passes deletedAt:null in the SQL predicate (deleted items excluded)', async () => {
    findMany.mockResolvedValueOnce([])
    await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(findMany.mock.calls[0][0].where.deletedAt).toBe(null)
  })

  it('excludes self from the candidate set', async () => {
    findMany.mockResolvedValueOnce([])
    await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(findMany.mock.calls[0][0].where.id).toEqual({ not: 'self-1' })
  })

  it('returns the FIRST collision found when multiple candidates match', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-1',
        finalFilename: 'something else',
        finalPath: '/archive/finance/something-else.pdf',
        sourcePath: '/downloads/something-else.pdf',
      },
      {
        id: 'other-2',
        finalFilename: 'invoice',
        finalPath: '/archive/finance/invoice.pdf',
        sourcePath: '/downloads/invoice.pdf',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toEqual({ existingId: 'other-2', existingFilename: 'invoice' })
  })

  it('skips candidates with null finalFilename', async () => {
    findMany.mockResolvedValueOnce([
      {
        id: 'other-1',
        finalFilename: null,  // shouldn't be returned by the WHERE in practice but defend
        finalPath: '/archive/finance/invoice.pdf',
        sourcePath: '/downloads/invoice.pdf',
      },
    ])
    const r = await checkFilenameCollision({
      selfId: 'self-1',
      selfExt: '.pdf',
      targetFolderId: 'folder-1',
      targetFinalFilename: 'invoice',
    })
    expect(r).toBeNull()
  })
})
