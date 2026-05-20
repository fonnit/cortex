// POST /api/items/[id]/restore — undo soft-delete on a trashed item.
// Body: {}
//
// Symmetric to /trash. Requires status='filed' AND deletedAt IS NOT NULL.
// Runs a collision check against the original folder before clearing
// deletedAt — between trash and restore another item may have taken the
// freed-up filename. Worker moves the file out of _trash back to the
// breadcrumbed folder.
//
// Owns its own $transaction (matches /trash; explicit over force-DRY).

import { NextResponse } from 'next/server'
import { extname } from 'node:path'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/require-auth'
import { isHttpError, HttpError } from '@/lib/http-error'
import { checkFilenameCollision } from '@/lib/collision-check'
import type { Prisma } from '@prisma/client'

export const runtime = 'nodejs'

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireAuth(['user'])
    const { id } = await ctx.params

    // Pre-flight: read current state to determine whether a collision could
    // happen before we acquire any lock. If a collision exists, we'd rather
    // return 409 to the client immediately than start a transaction that
    // will roll back.
    const current = await prisma.item.findUnique({
      where: { id },
      select: {
        status: true,
        deletedAt: true,
        folderId: true,
        finalFilename: true,
        finalPath: true,
        sourcePath: true,
      },
    })
    if (!current) return NextResponse.json({ error: 'not found' }, { status: 404 })
    if (current.status !== 'filed') {
      return NextResponse.json(
        { error: `Item is ${current.status}; expected filed` },
        { status: 409 },
      )
    }
    if (!current.deletedAt) {
      return NextResponse.json({ error: 'Item is not trashed' }, { status: 409 })
    }
    if (!current.folderId) {
      return NextResponse.json(
        { error: 'Item has no folder breadcrumb; cannot restore' },
        { status: 409 },
      )
    }
    if (!current.finalFilename) {
      return NextResponse.json(
        { error: 'Item has no filename; cannot restore' },
        { status: 409 },
      )
    }

    const selfExt = extname(current.finalPath ?? current.sourcePath)
    const collision = await checkFilenameCollision({
      selfId: id,
      selfExt,
      targetFolderId: current.folderId,
      targetFinalFilename: current.finalFilename,
    })
    if (collision) {
      return NextResponse.json(
        {
          error: 'filename_collision',
          existingId: collision.existingId,
          existingFilename: collision.existingFilename,
          suggestion: 'rename_or_refile_first',
        },
        { status: 409 },
      )
    }

    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const updated = await tx.item.updateMany({
        where: { id, status: 'filed', deletedAt: { not: null } },
        data: {
          deletedAt: null,
          status: 'approved_pending_move',
          leasedAt: null,
          attempts: 0,
          // finalPath preserved — worker reads it (= current _trash location)
          // as the source for the move back to the original folder.
        },
      })

      if (updated.count === 0) {
        const existing = await tx.item.findUnique({
          where: { id },
          select: { status: true, deletedAt: true },
        })
        if (!existing) throw new HttpError(404, 'Item not found')
        if (!existing.deletedAt) throw new HttpError(409, 'Item is not trashed')
        throw new HttpError(409, `Item is ${existing.status}; expected filed`)
      }

      await tx.decision.create({
        data: {
          itemId: id,
          action: 'restore',
          fromFolderId: null,
          toFolderId: current.folderId,
        },
      })

      const item = await tx.item.findUnique({ where: { id } })
      if (!item) throw new HttpError(500, 'Item disappeared after update')
      return item
    })

    return NextResponse.json({ item: result }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    console.error('[POST /api/items/[id]/restore]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
