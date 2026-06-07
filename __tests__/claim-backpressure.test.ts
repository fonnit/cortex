// Unit tests for app/api/items/claim/route.ts — review-queue backpressure.
//
// Covers:
//   - classification is blocked (204) while pending_review >= MAX_PENDING_REVIEW
//   - classification proceeds (200) when the review queue has room
//   - classification 204 when room exists but nothing is claimable
//   - move is NOT gated by the review-queue count (no count query runs)
//   - the count gate uses the pending_review status

jest.mock('@/lib/require-auth', () => ({
  requireAuth: jest.fn().mockResolvedValue({ kind: 'machine' }),
}))

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn().mockResolvedValue(0),
    item: { findUnique: jest.fn() },
  },
}))

import { prisma } from '@/lib/prisma'
import { POST } from '@/app/api/items/claim/route'

const queryRaw = prisma.$queryRaw as jest.Mock
const executeRaw = prisma.$executeRaw as jest.Mock
const findUnique = prisma.item.findUnique as jest.Mock

function makeReq(stage: string) {
  return new Request('http://localhost/api/items/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stage }),
  })
}

// First $queryRaw call's SQL text (template strings joined).
function firstQuerySql(): string {
  return (queryRaw.mock.calls[0]?.[0] as string[] | undefined)?.join('') ?? ''
}

beforeEach(() => {
  queryRaw.mockReset()
  executeRaw.mockReset().mockResolvedValue(0)
  findUnique.mockReset()
})

describe('claim backpressure (classification)', () => {
  it('returns 204 while the review queue is full (>= 10)', async () => {
    queryRaw.mockResolvedValueOnce([{ count: 10 }]) // pending_review count
    const res = await POST(makeReq('classification'))
    expect(res.status).toBe(204)
    expect(firstQuerySql()).toContain('pending_review')
    expect(queryRaw).toHaveBeenCalledTimes(1) // never reached the claim query
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('blocks at exactly the threshold (count === 10)', async () => {
    queryRaw.mockResolvedValueOnce([{ count: 10 }])
    expect((await POST(makeReq('classification'))).status).toBe(204)
  })

  it('proceeds and claims when the queue has room (count < 10)', async () => {
    queryRaw
      .mockResolvedValueOnce([{ count: 3 }]) // count gate: room
      .mockResolvedValueOnce([{ id: 'item-1' }]) // claim
    findUnique.mockResolvedValue({
      id: 'item-1',
      status: 'pending_classification',
      sourcePath: '/x/a.pdf',
      extractedText: 'SECRET BIG TEXT',
    })
    const res = await POST(makeReq('classification'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.item.id).toBe('item-1')
    expect(body.item.extractedText).toBeUndefined() // stripped for non-embed
    expect(queryRaw).toHaveBeenCalledTimes(2) // count + claim
  })

  it('returns 204 when there is room but nothing claimable', async () => {
    queryRaw
      .mockResolvedValueOnce([{ count: 0 }]) // room
      .mockResolvedValueOnce([]) // claim found nothing
    const res = await POST(makeReq('classification'))
    expect(res.status).toBe(204)
    expect(findUnique).not.toHaveBeenCalled()
  })
})

describe('claim backpressure does NOT gate other stages', () => {
  it('move claims without a review-queue count query', async () => {
    queryRaw.mockResolvedValueOnce([{ id: 'm-1' }]) // first query IS the claim
    findUnique.mockResolvedValue({ id: 'm-1', status: 'approved_pending_move', extractedText: 'x' })
    const res = await POST(makeReq('move'))
    expect(res.status).toBe(200)
    // The first (and only) query is the claim UPDATE, not a pending_review count.
    expect(firstQuerySql()).toContain('UPDATE "Item"')
    expect(firstQuerySql()).not.toContain('count(*)')
  })
})
