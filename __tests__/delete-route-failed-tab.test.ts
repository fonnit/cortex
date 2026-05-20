// Regression test #7: the existing /api/items/[id]/delete route still
// hard-deletes Failed-tab items. The new /manage soft-delete lives at /trash
// (a different path) so the Failed-tab UX must NOT have absorbed the new
// semantics by accident.

jest.mock('@/lib/require-auth', () => ({
  requireAuth: jest.fn().mockResolvedValue({ kind: 'user' }),
}))

jest.mock('@/lib/prisma', () => ({
  prisma: {
    item: {
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
  },
}))

import { prisma } from '@/lib/prisma'
import { POST } from '@/app/api/items/[id]/delete/route'

const findUnique = prisma.item.findUnique as jest.Mock
const del = prisma.item.delete as jest.Mock

function makeReq() {
  return new Request('http://localhost/api/items/x/delete', { method: 'POST' })
}
function makeCtx(id: string) {
  return { params: Promise.resolve({ id }) }
}

describe('POST /api/items/[id]/delete (Failed-tab hard delete — regression)', () => {
  beforeEach(() => {
    findUnique.mockReset()
    del.mockReset()
  })

  it('hard-deletes a rejected item', async () => {
    findUnique.mockResolvedValueOnce({ status: 'rejected' })
    del.mockResolvedValueOnce({ id: 'i-1' })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(200)
    expect(del).toHaveBeenCalledWith({ where: { id: 'i-1' } })
  })

  it('hard-deletes a source_missing item', async () => {
    findUnique.mockResolvedValueOnce({ status: 'source_missing' })
    del.mockResolvedValueOnce({ id: 'i-1' })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(200)
    expect(del).toHaveBeenCalled()
  })

  it('REFUSES to delete a filed item — that path goes through /trash now', async () => {
    findUnique.mockResolvedValueOnce({ status: 'filed' })
    const res = await POST(makeReq(), makeCtx('i-1'))
    expect(res.status).toBe(409)
    expect(del).not.toHaveBeenCalled()
  })

  it('returns 404 when item does not exist', async () => {
    findUnique.mockResolvedValueOnce(null)
    const res = await POST(makeReq(), makeCtx('missing'))
    expect(res.status).toBe(404)
    expect(del).not.toHaveBeenCalled()
  })
})
