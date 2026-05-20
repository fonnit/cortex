// Unit tests for app/api/items/[id]/restore/route.ts.
//
// Critical: restore runs a collision pre-flight BEFORE clearing deletedAt.
// Without this, another item could have taken the freed-up filename while
// the original was trashed, causing the worker to move_failed on restore.

jest.mock('@/lib/require-auth', () => ({
  requireAuth: jest.fn().mockResolvedValue({ kind: 'user' }),
}))

jest.mock('@/lib/prisma', () => {
  const tx = {
    item: {
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
    decision: {
      create: jest.fn(),
    },
  }
  return {
    prisma: {
      item: { findUnique: jest.fn() },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      __tx: tx,
    },
  }
})

jest.mock('@/lib/collision-check', () => ({
  checkFilenameCollision: jest.fn(),
}))

import { prisma } from '@/lib/prisma'
import { checkFilenameCollision } from '@/lib/collision-check'
import { POST } from '@/app/api/items/[id]/restore/route'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tx = (prisma as any).__tx as {
  item: { updateMany: jest.Mock; findUnique: jest.Mock }
  decision: { create: jest.Mock }
}
const findUniqueTop = prisma.item.findUnique as jest.Mock
const checkCollision = checkFilenameCollision as jest.Mock

function makeReq() {
  return new Request('http://localhost/api/items/x/restore', { method: 'POST' })
}
function makeCtx(id: string) {
  return { params: Promise.resolve({ id }) }
}

const trashed = {
  status: 'filed' as const,
  deletedAt: new Date(),
  folderId: 'f-1',
  finalFilename: 'invoice',
  finalPath: '/archive/_trash/i-1-invoice.pdf',
  sourcePath: '/downloads/invoice.pdf',
}

describe('POST /api/items/[id]/restore', () => {
  beforeEach(() => {
    findUniqueTop.mockReset()
    checkCollision.mockReset()
    tx.item.updateMany.mockReset()
    tx.item.findUnique.mockReset()
    tx.decision.create.mockReset()
  })

  it('returns 404 when item does not exist', async () => {
    findUniqueTop.mockResolvedValueOnce(null)
    const res = await POST(makeReq(), makeCtx('missing'))
    expect(res.status).toBe(404)
  })

  it('returns 409 when item is not trashed', async () => {
    findUniqueTop.mockResolvedValueOnce({ ...trashed, deletedAt: null })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
    expect(checkCollision).not.toHaveBeenCalled()
  })

  it('returns 409 when item is not in filed status', async () => {
    findUniqueTop.mockResolvedValueOnce({ ...trashed, status: 'pending_review' })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
  })

  it('returns 409 filename_collision when a sibling now holds the name (codex gap #4)', async () => {
    findUniqueTop.mockResolvedValueOnce(trashed)
    checkCollision.mockResolvedValueOnce({
      existingId: 'other-1',
      existingFilename: 'invoice',
    })

    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('filename_collision')
    expect(body.existingId).toBe('other-1')
    expect(body.suggestion).toBe('rename_or_refile_first')
    // No transaction should have run
    expect(tx.item.updateMany).not.toHaveBeenCalled()
  })

  it('happy path: clears deletedAt, preserves finalPath, writes restore Decision', async () => {
    findUniqueTop.mockResolvedValueOnce(trashed)
    checkCollision.mockResolvedValueOnce(null)
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    tx.item.findUnique.mockResolvedValueOnce({
      id: 'i-1',
      status: 'approved_pending_move',
      deletedAt: null,
      folderId: 'f-1',
    })

    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(200)

    const updateArgs = tx.item.updateMany.mock.calls[0][0]
    expect(updateArgs.where).toMatchObject({ id: 'i-1', status: 'filed', deletedAt: { not: null } })
    expect(updateArgs.data).toMatchObject({
      deletedAt: null,
      status: 'approved_pending_move',
      leasedAt: null,
      attempts: 0,
    })
    // Regression: finalPath must NOT be cleared (it's the source for the worker move)
    expect('finalPath' in updateArgs.data).toBe(false)

    expect(tx.decision.create).toHaveBeenCalledTimes(1)
    expect(tx.decision.create.mock.calls[0][0].data).toMatchObject({
      itemId: 'i-1',
      action: 'restore',
      fromFolderId: null,
      toFolderId: 'f-1',
    })
  })
})
