// GET /api/items/[id] — full item detail for the /manage modal + /ask citation linkback.
//
// Returns: { item, decisions, folder }
//   - item: full Item row including extractedText (the modal shows a preview)
//   - decisions: Decision history sorted by createdAt DESC, with from/to/created
//     folder paths expanded for display
//   - folder: { id, name, path } | null for the item's current folder

import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/require-auth'
import { isHttpError } from '@/lib/http-error'

export const runtime = 'nodejs'

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await requireAuth(['user'])
    const { id } = await ctx.params

    const item = await prisma.item.findUnique({
      where: { id },
      include: {
        folder: { select: { id: true, name: true, path: true } },
        decisions: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            action: true,
            fromFolderId: true,
            toFolderId: true,
            folderCreatedId: true,
            chosenProposalRank: true,
            rationale: true,
            createdAt: true,
            fromFolder: { select: { path: true } },
            toFolder: { select: { path: true } },
            folderCreated: { select: { path: true } },
          },
        },
      },
    })

    if (!item) return NextResponse.json({ error: 'not found' }, { status: 404 })

    return NextResponse.json({ item }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    console.error('[GET /api/items/[id]]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
