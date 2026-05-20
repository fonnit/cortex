// Unit tests for app/api/items/[id]/rename/route.ts.
//
// Covers:
//   - 404 when item not found
//   - 409 when item has no folder (legacy / corrupted state)
//   - 409 + filename_collision shape when a sibling has the same name
//   - happy path: invokes transitionItem with the correct fields
//   - happy path: does NOT pass finalPath in itemUpdate (preserves it)

jest.mock('@/lib/require-auth', () => ({
  requireAuth: jest.fn().mockResolvedValue({ kind: 'user' }),
}))

jest.mock('@/lib/prisma', () => ({
  prisma: {
    item: {
      findUnique: jest.fn(),
    },
  },
}))

jest.mock('@/lib/collision-check', () => ({
  checkFilenameCollision: jest.fn(),
}))

jest.mock('@/lib/transition-item', () => ({
  transitionItem: jest.fn(),
}))

import { prisma } from '@/lib/prisma'
import { checkFilenameCollision } from '@/lib/collision-check'
import { transitionItem } from '@/lib/transition-item'
import { POST } from '@/app/api/items/[id]/rename/route'

const findUnique = prisma.item.findUnique as jest.Mock
const checkCollision = checkFilenameCollision as jest.Mock
const transition = transitionItem as jest.Mock

function makeReq(body: object) {
  return new Request('http://localhost/api/items/x/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function makeCtx(id: string) {
  return { params: Promise.resolve({ id }) }
}

describe('POST /api/items/[id]/rename', () => {
  beforeEach(() => {
    findUnique.mockReset()
    checkCollision.mockReset()
    transition.mockReset()
  })

  it('returns 404 when item does not exist', async () => {
    findUnique.mockResolvedValueOnce(null)
    const res = await POST(makeReq({ finalFilename: 'new-name' }), makeCtx('i-1'))
    expect(res.status).toBe(404)
  })

  it('returns 409 when item has no folder', async () => {
    findUnique.mockResolvedValueOnce({
      folderId: null,
      finalPath: null,
      sourcePath: '/downloads/x.pdf',
      finalFilename: 'x',
    })
    const res = await POST(makeReq({ finalFilename: 'new-name' }), makeCtx('i-1'))
    expect(res.status).toBe(409)
  })

  it('short-circuits when filename is unchanged', async () => {
    findUnique.mockResolvedValueOnce({
      folderId: 'f-1',
      finalPath: '/archive/f/x.pdf',
      sourcePath: '/downloads/x.pdf',
      finalFilename: 'unchanged',
    })
    const res = await POST(makeReq({ finalFilename: 'unchanged' }), makeCtx('i-1'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.noop).toBe(true)
    expect(checkCollision).not.toHaveBeenCalled()
    expect(transition).not.toHaveBeenCalled()
  })

  it('returns 409 filename_collision when a sibling holds the same name', async () => {
    findUnique.mockResolvedValueOnce({
      folderId: 'f-1',
      finalPath: '/archive/f/x.pdf',
      sourcePath: '/downloads/x.pdf',
      finalFilename: 'old-name',
    })
    checkCollision.mockResolvedValueOnce({
      existingId: 'other-1',
      existingFilename: 'NewName',
    })
    const res = await POST(makeReq({ finalFilename: 'new-name' }), makeCtx('i-1'))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('filename_collision')
    expect(body.existingId).toBe('other-1')
    expect(transition).not.toHaveBeenCalled()
  })

  it('happy path: calls transitionItem and does NOT pass finalPath in itemUpdate', async () => {
    findUnique.mockResolvedValueOnce({
      folderId: 'f-1',
      finalPath: '/archive/f/old.pdf',
      sourcePath: '/downloads/old.pdf',
      finalFilename: 'old',
    })
    checkCollision.mockResolvedValueOnce(null)
    transition.mockResolvedValueOnce({ id: 'i-1', status: 'approved_pending_move' })

    const res = await POST(makeReq({ finalFilename: 'new-name' }), makeCtx('i-1'))
    expect(res.status).toBe(200)

    expect(transition).toHaveBeenCalledTimes(1)
    const callArg = transition.mock.calls[0][0]
    expect(callArg.itemId).toBe('i-1')
    expect(callArg.allowedFrom).toBe('filed')
    expect(callArg.decision).toMatchObject({
      action: 'rename',
      fromFolderId: 'f-1',
      toFolderId: 'f-1',
    })
    expect(callArg.itemUpdate).toMatchObject({
      finalFilename: 'new-name',
      status: 'approved_pending_move',
      leasedAt: null,
      attempts: 0,
    })
    // Regression Test #5: finalPath must NOT be in the itemUpdate payload.
    expect('finalPath' in callArg.itemUpdate).toBe(false)
  })

  it('passes the source extension correctly to the collision check', async () => {
    findUnique.mockResolvedValueOnce({
      folderId: 'f-1',
      finalPath: '/archive/f/x.PDF',
      sourcePath: '/downloads/x.pdf',
      finalFilename: 'x',
    })
    checkCollision.mockResolvedValueOnce(null)
    transition.mockResolvedValueOnce({ id: 'i-1' })

    await POST(makeReq({ finalFilename: 'new-name' }), makeCtx('i-1'))

    expect(checkCollision).toHaveBeenCalledWith({
      selfId: 'i-1',
      selfExt: '.PDF',  // ext comes from finalPath when present
      targetFolderId: 'f-1',
      targetFinalFilename: 'new-name',
    })
  })
})
