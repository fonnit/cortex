// Filename collision check for /manage mutation routes (rename, refile, restore).
//
// Disk collisions on macOS HFS+/APFS are case-insensitive and consider the full
// filename including extension. The check fetches candidate rows in the target
// folder and compares (lower(finalFilename), lower(ext)) in TypeScript — the
// SQL stays plain (no LOWER() in WHERE clauses; domain logic lives in code).
//
// Items with the same `finalFilename` but different extensions do NOT collide
// (e.g. `invoice.pdf` and `invoice.jpg` can coexist in one folder).

import { extname } from 'node:path'
import { prisma } from './prisma'

export type CollisionCheckInput = {
  selfId: string                    // exclude the row that's mutating
  selfExt: string                   // ".pdf" (from item.finalPath ?? item.sourcePath)
  targetFolderId: string
  targetFinalFilename: string       // bare, no extension (validated upstream)
}

export type CollisionResult = { existingId: string; existingFilename: string } | null

export async function checkFilenameCollision(input: CollisionCheckInput): Promise<CollisionResult> {
  const candidates = await prisma.item.findMany({
    where: {
      folderId: input.targetFolderId,
      deletedAt: null,
      id: { not: input.selfId },
      finalFilename: { not: null },
    },
    select: { id: true, finalFilename: true, finalPath: true, sourcePath: true },
  })

  const targetLower = input.targetFinalFilename.toLowerCase()
  const selfExtLower = input.selfExt.toLowerCase()

  for (const c of candidates) {
    if (!c.finalFilename) continue
    if (c.finalFilename.toLowerCase() !== targetLower) continue
    const candidateExt = extname(c.finalPath ?? c.sourcePath).toLowerCase()
    if (candidateExt === selfExtLower) {
      return { existingId: c.id, existingFilename: c.finalFilename }
    }
  }
  return null
}
