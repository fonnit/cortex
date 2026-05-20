// GET /api/items/filed — paginated list of filed items for the /manage screen.
//
// Query:
//   - cursor (string, optional) — Item.id to resume from. The list ordering is
//     (classifiedAt DESC, id DESC); id is the tiebreaker so the cursor by id
//     is stable even when classifiedAt has ties.
//   - limit (1..200, default 50)
//   - trash (string, optional) — '1' / 'true' shows soft-deleted items
//     (deletedAt IS NOT NULL); default shows only deletedAt IS NULL.
//
// Returns: { items, nextCursor }
//
// The list intentionally does NOT include extractedText — the heavy field is
// fetched lazily by the modal via GET /api/items/[id]. Keeps the list payload
// small even when the archive holds long OCR'd documents.

import { NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/require-auth'
import { isHttpError } from '@/lib/http-error'

export const runtime = 'nodejs'

const Query = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  trash: z
    .union([z.literal('1'), z.literal('true'), z.literal('0'), z.literal('false')])
    .optional(),
})

export async function GET(req: Request) {
  try {
    await requireAuth(['user'])
    const url = new URL(req.url)
    const params = Query.parse({
      cursor: url.searchParams.get('cursor') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      trash: url.searchParams.get('trash') ?? undefined,
    })

    const showTrash = params.trash === '1' || params.trash === 'true'

    // Fetch limit+1 to detect whether a next page exists without a separate count.
    const rows = await prisma.item.findMany({
      where: {
        status: 'filed',
        deletedAt: showTrash ? { not: null } : null,
      },
      select: {
        id: true,
        finalFilename: true,
        suggestedFilename: true,
        folderId: true,
        folder: { select: { id: true, name: true, path: true } },
        classifiedAt: true,
        capturedAt: true,
        confidence: true,
        deletedAt: true,
        sourcePath: true,
        finalPath: true,
        mimeType: true,
        extractionKind: true,
        extractedCharCount: true,
      },
      orderBy: [{ classifiedAt: 'desc' }, { id: 'desc' }],
      take: params.limit + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    })

    const hasMore = rows.length > params.limit
    const items = hasMore ? rows.slice(0, params.limit) : rows
    const nextCursor = hasMore ? items[items.length - 1].id : null

    return NextResponse.json({ items, nextCursor }, { status: 200 })
  } catch (e) {
    if (isHttpError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
    if (e instanceof z.ZodError) {
      return NextResponse.json({ error: 'invalid query', issues: e.issues }, { status: 400 })
    }
    console.error('[GET /api/items/filed]', e)
    return NextResponse.json({ error: 'internal' }, { status: 500 })
  }
}
