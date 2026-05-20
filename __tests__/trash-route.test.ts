// Unit tests for app/api/items/[id]/trash/route.ts.
//
// Critical regression: this route is DISTINCT from /api/items/[id]/delete
// (which hard-deletes Failed-tab items). The /trash route soft-deletes
// filed items via deletedAt + flips status to approved_pending_move.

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
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      __tx: tx,
    },
  }
})

import { prisma } from '@/lib/prisma'
import { POST } from '@/app/api/items/[id]/trash/route'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tx = (prisma as any).__tx as {
  item: { updateMany: jest.Mock; findUnique: jest.Mock }
  decision: { create: jest.Mock }
}

function makeReq() {
  return new Request('http://localhost/api/items/x/trash', { method: 'POST' })
}
function makeCtx(id: string) {
  return { params: Promise.resolve({ id }) }
}

describe('POST /api/items/[id]/trash', () => {
  beforeEach(() => {
    tx.item.updateMany.mockReset()
    tx.item.findUnique.mockReset()
    tx.decision.create.mockReset()
  })

  it('happy path: writes deletedAt, flips status, preserves finalPath, writes Decision', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    // First findUnique after update: get folderId for the Decision row
    tx.item.findUnique.mockResolvedValueOnce({ folderId: 'f-1' })
    // Second findUnique: returns the updated row
    tx.item.findUnique.mockResolvedValueOnce({
      id: 'i-1',
      status: 'approved_pending_move',
      deletedAt: new Date(),
      folderId: 'f-1',
    })

    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(200)

    const updateArgs = tx.item.updateMany.mock.calls[0][0]
    expect(updateArgs.where).toEqual({ id: 'i-1', status: 'filed', deletedAt: null })
    expect(updateArgs.data).toMatchObject({
      status: 'approved_pending_move',
      leasedAt: null,
      attempts: 0,
    })
    // Regression: finalPath must NOT be cleared
    expect('finalPath' in updateArgs.data).toBe(false)
    // deletedAt should be set to a Date instance
    expect(updateArgs.data.deletedAt).toBeInstanceOf(Date)

    expect(tx.decision.create).toHaveBeenCalledTimes(1)
    expect(tx.decision.create.mock.calls[0][0].data).toMatchObject({
      itemId: 'i-1',
      action: 'delete_record',
      fromFolderId: 'f-1',
      toFolderId: null,
    })
  })

  it('returns 404 when item does not exist', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 0 })
    tx.item.findUnique.mockResolvedValueOnce(null)
    const res = await POST(makeReq(), makeCtx('missing'))
    expect(res.status).toBe(404)
    expect(tx.decision.create).not.toHaveBeenCalled()
  })

  it('returns 409 when item is already trashed', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 0 })
    tx.item.findUnique.mockResolvedValueOnce({
      status: 'filed',
      deletedAt: new Date(),
    })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
    expect(tx.decision.create).not.toHaveBeenCalled()
  })

  it('returns 409 when item is not in filed status', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 0 })
    tx.item.findUnique.mockResolvedValueOnce({
      status: 'pending_review',
      deletedAt: null,
    })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
    expect(tx.decision.create).not.toHaveBeenCalled()
  })
})
