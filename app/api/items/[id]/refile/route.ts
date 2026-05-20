// POST /api/items/[id]/refile — change a filed item's folder, optionally rename in same call.
// Body: { folderId, finalFilename? }
//
// Reuses the move pipeline: status flips to approved_pending_move, worker
// claims it, moves the file from item.finalPath into the new folder (with the
// new or existing finalFilename), then POSTs /moved.
//
// IMPORTANT: finalPath is preserved on the Item row. Worker reads it as the
// source path for the move; /moved overwrites it with the new disk location.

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
  folderId: z.string().min(1),
  finalFilename: FinalFilenameSchema.optional(),
})

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireAuth(['user'])
    const { id } = await ctx.params
    const body = Body.parse(await req.json())

    const folder = await prisma.folder.findUnique({
      where: { id: body.folderId },
      select: { id: true },
    })
    if (!folder) return NextResponse.json({ error: 'folder not found' }, { status: 404 })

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

    // The filename used for the collision check: the new one if provided,
    // otherwise the existing finalFilename. If neither exists (legacy row),
    // skip the collision check and let the worker's idempotent-move check
    // catch any duplicate.
    const targetFilename = body.finalFilename ?? current.finalFilename
    if (targetFilename) {
      const selfExt = extname(current.finalPath ?? current.sourcePath)
      const collision = await checkFilenameCollision({
        selfId: id,
        selfExt,
        targetFolderId: body.folderId,
        targetFinalFilename: targetFilename,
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
    }

    // No-op: same folder, no filename change. Saves a worker round trip.
    if (
      current.folderId === body.folderId &&
      (body.finalFilename === undefined || body.finalFilename === current.finalFilename)
    ) {
      return NextResponse.json({ ok: true, noop: true }, { status: 200 })
    }

    const item = await transitionItem({
      itemId: id,
      allowedFrom: 'filed',
      decision: {
        action: 'move',
        fromFolderId: current.folderId ?? null,
        toFolderId: body.folderId,
      },
      itemUpdate: {
        folderId: body.folderId,
        ...(body.finalFilename ? { finalFilename: body.finalFilename } : {}),
        status: 'approved_pending_move',
        leasedAt: null,
        attempts: 0,
        // finalPath preserved.
      },
    })

    return NextResponse.json({ item }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    if (e instanceof z.ZodError) {
      return NextResponse.json({ error: 'invalid body', issues: e.issues }, { status: 400 })
    }
    console.error('[POST /api/items/[id]/refile]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
