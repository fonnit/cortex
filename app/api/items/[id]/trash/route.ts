// POST /api/items/[id]/trash — soft-delete a filed item.
// Body: {}
//
// Distinct from /api/items/[id]/delete, which HARD-deletes Failed-tab items
// (unsupported_type / source_missing / source_changed / rejected). This route
// is for filed items only: it sets deletedAt + flips status to
// approved_pending_move so the worker moves the file to _trash.
//
// Owns its own $transaction rather than going through transitionItem because
// the precondition (deletedAt IS NULL) doesn't fit transitionItem's status-only
// guard, and the core logic differs (preserves folderId as a restore breadcrumb).

import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/require-auth'
import { isHttpError, HttpError } from '@/lib/http-error'
import type { Prisma } from '@prisma/client'

export const runtime = 'nodejs'

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireAuth(['user'])
    const { id } = await ctx.params

    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Status-guarded + deletedAt-guarded update. count===0 means either the
      // item doesn't exist, isn't filed, or is already deleted — distinguish
      // afterwards for the right error response.
      const updated = await tx.item.updateMany({
        where: { id, status: 'filed', deletedAt: null },
        data: {
          deletedAt: new Date(),
          status: 'approved_pending_move',
          leasedAt: null,
          attempts: 0,
          // finalPath preserved — worker reads it as the source for the trash move.
        },
      })

      if (updated.count === 0) {
        const existing = await tx.item.findUnique({
          where: { id },
          select: { status: true, deletedAt: true },
        })
        if (!existing) throw new HttpError(404, 'Item not found')
        if (existing.deletedAt) throw new HttpError(409, 'Item is already trashed')
        throw new HttpError(409, `Item is ${existing.status}; expected filed`)
      }

      // Read folderId for the Decision row's fromFolderId (audit trail).
      const after = await tx.item.findUnique({
        where: { id },
        select: { folderId: true },
      })

      await tx.decision.create({
        data: {
          itemId: id,
          action: 'delete_record',
          fromFolderId: after?.folderId ?? null,
          toFolderId: null,
        },
      })

      const item = await tx.item.findUnique({ where: { id } })
      if (!item) throw new HttpError(500, 'Item disappeared after update')
      return item
    })

    return NextResponse.json({ item: result }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    console.error('[POST /api/items/[id]/trash]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
