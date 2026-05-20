// Shared mutation helper for triage routes (approve, move, reject,
// create-folder, rename, refile) and Failed-tab actions (retry, readd).
//
// Runs inside one $transaction:
//   1) updateMany(where: {id, status ∈ allowedFrom}) — status-guarded UPDATE
//      that protects against concurrent transitions. count===0 → look up the
//      current state to distinguish 404 (item gone) from 409 (status changed).
//   2) Write Decision row.
//   3) Read back the updated Item to return.
//
// The status guard on the UPDATE is the actual race protection. The earlier
// pattern (findUnique then update by id) allowed two concurrent callers to
// both pass the status check, both write Decisions, then last-update-wins.
//
// No userId scoping — Cortex v1 is single-operator.

import type { ItemStatus, DecisionAction, Prisma } from '@prisma/client'
import { prisma } from './prisma'
import { HttpError } from './http-error'

export type TransitionInput = {
  itemId: string
  allowedFrom: ItemStatus | ItemStatus[]

  decision: {
    action: DecisionAction
    fromFolderId?: string | null
    toFolderId?: string | null
    folderCreatedId?: string | null
    chosenProposalRank?: number | null
    rationale?: string | null
  }

  itemUpdate: Partial<{
    status: ItemStatus
    folderId: string | null
    finalPath: string | null
    finalFilename: string | null
    leasedAt: Date | null
    attempts: number
    deletedAt: Date | null
    supersededByItemId: string | null
  }>
}

export async function transitionItem(input: TransitionInput) {
  const allowed = Array.isArray(input.allowedFrom) ? input.allowedFrom : [input.allowedFrom]

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const result = await tx.item.updateMany({
      where: { id: input.itemId, status: { in: allowed } },
      data: input.itemUpdate,
    })

    if (result.count === 0) {
      const existing = await tx.item.findUnique({
        where: { id: input.itemId },
        select: { status: true },
      })
      if (!existing) throw new HttpError(404, 'Item not found')
      throw new HttpError(
        409,
        `Item is ${existing.status}; expected one of: ${allowed.join(', ')}`,
      )
    }

    await tx.decision.create({
      data: {
        itemId: input.itemId,
        action: input.decision.action,
        fromFolderId: input.decision.fromFolderId ?? null,
        toFolderId: input.decision.toFolderId ?? null,
        folderCreatedId: input.decision.folderCreatedId ?? null,
        chosenProposalRank: input.decision.chosenProposalRank ?? null,
        rationale: input.decision.rationale ?? null,
      },
    })

    const updated = await tx.item.findUnique({ where: { id: input.itemId } })
    if (!updated) throw new HttpError(500, 'Item disappeared after update')
    return updated
  })
}
