// POST /api/items/[id]/rename — in-place filename change on a filed item.
// Body: { finalFilename }
//
// The worker treats this exactly like a refile: status flips to
// approved_pending_move, the move loop picks it up, renames the file on disk
// from item.finalPath to a new basename in the same folder, then POSTs /moved.
//
// IMPORTANT: this route preserves Item.finalPath. The worker uses it as the
// source path for the next move. Clearing it would null out the only source
// the worker has, since sourcePath is gone after the first move.

import { NextResponse } from 'next/server'
import { z } from 'zod'
import { extname } from 'node:path'
import { transitionItem } from '@/lib/transition-item'
import { requireAuth } from '@/lib/require-auth'
import { isHttpError } from '@/lib/http-error'
import { prisma } from '@/lib/prisma'
import { FinalFilenameSchema } from '@/lib/final-filename'
import { checkFilenameCollision } from '@/lib/collision-check'

export const runtime = 'nodejs'

const Body = z.object({
  finalFilename: FinalFilenameSchema,
})

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireAuth(['user'])
    const { id } = await ctx.params
    const body = Body.parse(await req.json())

    // Load the current item to determine folderId and source extension. The
    // collision check needs to know the file's actual extension on disk.
    const current = await prisma.item.findUnique({
      where: { id },
      select: {
        folderId: true,
        finalPath: true,
        sourcePath: true,
        finalFilename: true,
      },
    })
    if (!current) return NextResponse.json({ error: 'not found' }, { status: 404 })
    if (!current.folderId) {
      return NextResponse.json(
        { error: 'item has no folder; cannot rename' },
        { status: 409 },
      )
    }

    // No-op rename: bail early so we don't create a Decision row for nothing.
    if (current.finalFilename === body.finalFilename) {
      return NextResponse.json({ ok: true, noop: true }, { status: 200 })
    }

    const selfExt = extname(current.finalPath ?? current.sourcePath)
    const collision = await checkFilenameCollision({
      selfId: id,
      selfExt,
      targetFolderId: current.folderId,
      targetFinalFilename: body.finalFilename,
    })
    if (collision) {
      return NextResponse.json(
        {
          error: 'filename_collision',
          existingId: collision.existingId,
          existingFilename: collision.existingFilename,
        },
        { status: 409 },
      )
    }

    // Status-guarded mutation. transitionItem uses updateMany with status
    // predicate, so a concurrent rename/refile/trash that already moved the
    // item out of 'filed' will return 409.
    const item = await transitionItem({
      itemId: id,
      allowedFrom: 'filed',
      decision: {
        action: 'rename',
        fromFolderId: current.folderId,
        toFolderId: current.folderId,
      },
      itemUpdate: {
        finalFilename: body.finalFilename,
        status: 'approved_pending_move',
        leasedAt: null,
        attempts: 0,
        // finalPath preserved — worker uses it as fromPath for the next move.
      },
    })

    return NextResponse.json({ item }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    if (e instanceof z.ZodError) {
      return NextResponse.json({ error: 'invalid body', issues: e.issues }, { status: 400 })
    }
    console.error('[POST /api/items/[id]/rename]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
