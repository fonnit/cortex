// Unit tests for lib/transition-item.ts.
//
// Covers the race-protection contract:
//   - UPDATE uses where.status (optimistic lock); count===0 → 409
//   - 404 vs 409 disambiguation
//   - Decision row written inside the same transaction
//   - itemUpdate fields passed through verbatim (preserves finalPath etc.)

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
      __tx: tx,  // expose to the test for assertions
    },
  }
})

import { prisma } from '@/lib/prisma'
import { transitionItem } from '@/lib/transition-item'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tx = (prisma as any).__tx as {
  item: { updateMany: jest.Mock; findUnique: jest.Mock }
  decision: { create: jest.Mock }
}

describe('transitionItem', () => {
  beforeEach(() => {
    tx.item.updateMany.mockReset()
    tx.item.findUnique.mockReset()
    tx.decision.create.mockReset()
  })

  it('runs UPDATE with status predicate (status-guarded UPDATE)', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    tx.item.findUnique.mockResolvedValueOnce({ id: 'i-1', status: 'approved_pending_move' })

    await transitionItem({
      itemId: 'i-1',
      allowedFrom: 'filed',
      decision: { action: 'rename', fromFolderId: 'f-1', toFolderId: 'f-1' },
      itemUpdate: { status: 'approved_pending_move', finalFilename: 'new-name' },
    })

    expect(tx.item.updateMany).toHaveBeenCalledTimes(1)
    const call = tx.item.updateMany.mock.calls[0][0]
    expect(call.where).toMatchObject({ id: 'i-1', status: { in: ['filed'] } })
    expect(call.data).toMatchObject({ status: 'approved_pending_move', finalFilename: 'new-name' })
  })

  it('writes the Decision row when update succeeds', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    tx.item.findUnique.mockResolvedValueOnce({ id: 'i-1', status: 'approved_pending_move' })

    await transitionItem({
      itemId: 'i-1',
      allowedFrom: 'filed',
      decision: { action: 'rename', fromFolderId: 'f-1', toFolderId: 'f-1' },
      itemUpdate: { status: 'approved_pending_move' },
    })

    expect(tx.decision.create).toHaveBeenCalledTimes(1)
    expect(tx.decision.create.mock.calls[0][0].data).toMatchObject({
      itemId: 'i-1',
      action: 'rename',
      fromFolderId: 'f-1',
      toFolderId: 'f-1',
    })
  })

  it('throws 409 when count===0 and the row exists in a different status', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 0 })
    tx.item.findUnique.mockResolvedValueOnce({ status: 'approved_pending_move' })

    await expect(
      transitionItem({
        itemId: 'i-1',
        allowedFrom: 'filed',
        decision: { action: 'rename', fromFolderId: 'f-1', toFolderId: 'f-1' },
        itemUpdate: { status: 'approved_pending_move' },
      }),
    ).rejects.toMatchObject({ status: 409 })

    // No Decision row should be written when the UPDATE didn't hit
    expect(tx.decision.create).not.toHaveBeenCalled()
  })

  it('throws 404 when count===0 and the row does not exist', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 0 })
    tx.item.findUnique.mockResolvedValueOnce(null)

    await expect(
      transitionItem({
        itemId: 'i-missing',
        allowedFrom: 'filed',
        decision: { action: 'rename', fromFolderId: 'f-1', toFolderId: 'f-1' },
        itemUpdate: { status: 'approved_pending_move' },
      }),
    ).rejects.toMatchObject({ status: 404 })

    expect(tx.decision.create).not.toHaveBeenCalled()
  })

  it('accepts allowedFrom as an array (matches existing reject route usage)', async () => {
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    tx.item.findUnique.mockResolvedValueOnce({ id: 'i-1', status: 'rejected' })

    await transitionItem({
      itemId: 'i-1',
      allowedFrom: ['pending_review', 'approved_pending_move'],
      decision: { action: 'reject' },
      itemUpdate: { status: 'rejected', leasedAt: null },
    })

    const call = tx.item.updateMany.mock.calls[0][0]
    expect(call.where.status).toEqual({ in: ['pending_review', 'approved_pending_move'] })
  })

  it('does NOT include finalPath in the data payload unless explicitly set', async () => {
    // Regression: the new mutation routes preserve finalPath by simply not
    // passing it to transitionItem. This test ensures the helper doesn't add
    // finalPath:null behind callers' backs.
    tx.item.updateMany.mockResolvedValueOnce({ count: 1 })
    tx.item.findUnique.mockResolvedValueOnce({ id: 'i-1', status: 'approved_pending_move' })

    await transitionItem({
      itemId: 'i-1',
      allowedFrom: 'filed',
      decision: { action: 'rename', fromFolderId: 'f-1', toFolderId: 'f-1' },
      itemUpdate: {
        finalFilename: 'new-name',
        status: 'approved_pending_move',
        leasedAt: null,
        attempts: 0,
      },
    })

    const data = tx.item.updateMany.mock.calls[0][0].data
    expect('finalPath' in data).toBe(false)
  })
})
