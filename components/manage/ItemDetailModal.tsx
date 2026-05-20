'use client'

// ItemDetailModal — shared between /manage (row click) and /ask (citation click).
//
// Renders:
//   - filename + folder breadcrumb
//   - inline rename input (with the same sanitize rules as triage)
//   - refile via FolderCombobox
//   - trash / restore button
//   - extracted text preview (first 1000 chars, expandable)
//   - decision history sorted by createdAt desc
//
// On a successful mutation: invalidates the parent's filed-list query (via
// onMutationSuccess), then either closes the modal (for rename/refile/trash)
// or refetches the item (for restore — keeps the modal open on the same item).

import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { FolderCombobox } from '@/components/triage/FolderCombobox'

type FolderRow = {
  id: string
  parentId: string | null
  name: string
  path: string
  isSeed: boolean
}

type Decision = {
  id: string
  action: string
  fromFolderId: string | null
  toFolderId: string | null
  folderCreatedId: string | null
  chosenProposalRank: number | null
  rationale: string | null
  createdAt: string
  fromFolder: { path: string } | null
  toFolder: { path: string } | null
  folderCreated: { path: string } | null
}

type ItemDetail = {
  id: string
  sourcePath: string
  finalPath: string | null
  finalFilename: string | null
  suggestedFilename: string | null
  folderId: string | null
  folder: { id: string; name: string; path: string } | null
  classifiedAt: string | null
  capturedAt: string
  confidence: number | null
  deletedAt: string | null
  extractedText: string | null
  decisions: Decision[]
}

type ApiResponse = { item: ItemDetail }

export type CitationContext = {
  chunkId: string
  ord: number
  snippet: string
}

type Props = {
  itemId: string
  onClose: () => void
  citationContext?: CitationContext
}

const PREVIEW_CHARS = 1000

// Mirror of lib/final-filename.ts (same rules as triage's inline sanitizer).
function sanitizeFilenameDraft(raw: string): { value: string; valid: boolean; reason?: string } {
  const stripped = raw.replace(/\.[^.]+$/, '').replace(/\s+/g, ' ').trim()
  if (stripped.length === 0) return { value: '', valid: false, reason: 'required' }
  if (stripped.length > 60) return { value: stripped, valid: false, reason: 'max 60 chars' }
  if (!/^[A-Za-z0-9 _-]+$/.test(stripped)) {
    return { value: stripped, valid: false, reason: 'letters / digits / space / - / _ only' }
  }
  return { value: stripped, valid: true }
}

async function fetchItem(id: string): Promise<ItemDetail> {
  const r = await fetch(`/api/items/${id}`)
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  const data = (await r.json()) as ApiResponse
  return data.item
}

async function fetchFolders(): Promise<FolderRow[]> {
  const r = await fetch('/api/taxonomy')
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  const data = (await r.json()) as { folders: FolderRow[] }
  return data.folders
}

type ApiErrorShape = {
  error?: string
  existingFilename?: string
  existingId?: string
  suggestion?: string
}

async function postAction(
  itemId: string,
  action: 'rename' | 'refile' | 'trash' | 'restore',
  body: object,
): Promise<void> {
  const r = await fetch(`/api/items/${itemId}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) {
    let parsed: ApiErrorShape = {}
    try {
      parsed = (await r.json()) as ApiErrorShape
    } catch {}
    const err = new Error(parsed.error ?? `${r.status}`) as Error & ApiErrorShape
    err.existingFilename = parsed.existingFilename
    err.existingId = parsed.existingId
    err.suggestion = parsed.suggestion
    throw err
  }
}

function formatDecisionAction(d: Decision): string {
  switch (d.action) {
    case 'approve':
      return `approved → ${d.toFolder?.path ?? '(unknown)'}`
    case 'move':
      return `moved ${d.fromFolder?.path ?? '?'} → ${d.toFolder?.path ?? '?'}`
    case 'rename':
      return `renamed in ${d.toFolder?.path ?? '(unknown)'}`
    case 'create_folder':
      return `created ${d.folderCreated?.path ?? '?'} → filed there`
    case 'reject':
      return 'rejected'
    case 'retry':
      return 'retry'
    case 'readd':
      return 're-added'
    case 'delete_record':
      return `soft-deleted from ${d.fromFolder?.path ?? '?'}`
    case 'restore':
      return `restored → ${d.toFolder?.path ?? '?'}`
    default:
      return d.action
  }
}

export function ItemDetailModal({ itemId, onClose, citationContext }: Props) {
  const qc = useQueryClient()
  const [renameDraft, setRenameDraft] = useState<string | null>(null)
  const [refileDraft, setRefileDraft] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [showFullText, setShowFullText] = useState(false)

  const item = useQuery({
    queryKey: ['item', itemId],
    queryFn: () => fetchItem(itemId),
  })

  const folders = useQuery({
    queryKey: ['folders'],
    queryFn: fetchFolders,
  })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['item', itemId] })
    qc.invalidateQueries({ queryKey: ['filed-items'] })
  }

  const rename = useMutation({
    mutationFn: async (finalFilename: string) => postAction(itemId, 'rename', { finalFilename }),
    onSuccess: () => {
      setRenameDraft(null)
      setActionError(null)
      invalidate()
    },
    onError: (e: Error & ApiErrorShape) => {
      setActionError(
        e.error === 'filename_collision' || e.message === 'filename_collision'
          ? `A file named "${e.existingFilename}" already exists in this folder.`
          : e.message,
      )
    },
  })

  const refile = useMutation({
    mutationFn: async (folderId: string) => postAction(itemId, 'refile', { folderId }),
    onSuccess: () => {
      setRefileDraft(null)
      setActionError(null)
      invalidate()
    },
    onError: (e: Error & ApiErrorShape) => {
      setActionError(
        e.error === 'filename_collision' || e.message === 'filename_collision'
          ? `A file named "${e.existingFilename}" already exists in that folder.`
          : e.message,
      )
    },
  })

  const trash = useMutation({
    mutationFn: async () => postAction(itemId, 'trash', {}),
    onSuccess: () => {
      setActionError(null)
      invalidate()
      // Trashing typically means "I'm done with this item" — close the modal.
      onClose()
    },
    onError: (e: Error) => setActionError(e.message),
  })

  const restore = useMutation({
    mutationFn: async () => postAction(itemId, 'restore', {}),
    onSuccess: () => {
      setActionError(null)
      invalidate()
    },
    onError: (e: Error & ApiErrorShape) => {
      setActionError(
        e.error === 'filename_collision' || e.message === 'filename_collision'
          ? `Cannot restore — a file named "${e.existingFilename}" now exists in that folder. Rename or refile it first.`
          : e.message,
      )
    },
  })

  const d = item.data
  const isLoading = item.isLoading || folders.isLoading
  const isTrashed = !!d?.deletedAt

  return (
    <div className="cx-modal-backdrop" onClick={onClose}>
      <div className="cx-modal" onClick={(e) => e.stopPropagation()}>
        <button className="cx-modal-close" onClick={onClose} aria-label="Close">×</button>

        {isLoading && <div className="cx-card-sub cx-muted">Loading…</div>}
        {item.isError && (
          <div className="cx-axis-status" style={{ color: 'var(--cx-bad)' }}>
            Failed to load: {(item.error as Error).message.slice(0, 200)}
          </div>
        )}

        {d && (
          <>
            <div className="cx-modal-header">
              <div className="cx-modal-filename">
                {d.finalFilename ?? d.suggestedFilename ?? '(unnamed)'}
              </div>
              <div className="cx-modal-folder">
                {d.folder?.path ?? '(unfiled)'}
                {isTrashed && <span style={{ marginLeft: 8, color: 'var(--cx-bad)' }}>· trashed</span>}
              </div>
              <div className="cx-card-sub cx-muted" style={{ marginTop: 6 }}>
                <span className="cx-mono">
                  {d.classifiedAt ? new Date(d.classifiedAt).toLocaleString() : '(unclassified)'}
                </span>
                {typeof d.confidence === 'number' && (
                  <>
                    <span className="cx-meta-sep">·</span>
                    <span className="cx-mono">confidence {d.confidence.toFixed(2)}</span>
                  </>
                )}
              </div>
            </div>

            {citationContext && (
              <div className="cx-modal-citation">
                <div className="cx-axis-name" style={{ marginBottom: 4 }}>
                  From chunk #{citationContext.ord}
                </div>
                <pre className="cx-citation-snippet">{citationContext.snippet}</pre>
              </div>
            )}

            {actionError && (
              <div
                className="cx-axis-status"
                style={{ color: 'var(--cx-bad)', margin: '12px 0' }}
              >
                {actionError}
              </div>
            )}

            <div className="cx-modal-actions">
              {!isTrashed && (
                <>
                  <div className="cx-modal-action">
                    <div className="cx-axis-name">Rename</div>
                    {renameDraft === null ? (
                      <button
                        className="cx-action cx-action-ghost"
                        onClick={() => setRenameDraft(d.finalFilename ?? d.suggestedFilename ?? '')}
                      >
                        Rename…
                      </button>
                    ) : (
                      <RenameRow
                        initial={renameDraft}
                        onCancel={() => setRenameDraft(null)}
                        onSave={(v) => rename.mutate(v)}
                        pending={rename.isPending}
                      />
                    )}
                  </div>

                  <div className="cx-modal-action">
                    <div className="cx-axis-name">Move to folder</div>
                    {refileDraft === null ? (
                      <button
                        className="cx-action cx-action-ghost"
                        onClick={() => setRefileDraft(d.folderId ?? '')}
                      >
                        Refile…
                      </button>
                    ) : (
                      <RefileRow
                        currentFolderId={d.folderId ?? ''}
                        folders={folders.data ?? []}
                        onCancel={() => setRefileDraft(null)}
                        onSave={(folderId) => refile.mutate(folderId)}
                        pending={refile.isPending}
                      />
                    )}
                  </div>

                  <div className="cx-modal-action">
                    <div className="cx-axis-name">Soft delete</div>
                    <button
                      className="cx-action cx-action-ghost"
                      onClick={() => trash.mutate()}
                      disabled={trash.isPending}
                      style={{ color: 'var(--cx-bad)' }}
                    >
                      {trash.isPending ? 'trashing…' : 'Trash'}
                    </button>
                  </div>
                </>
              )}

              {isTrashed && (
                <div className="cx-modal-action">
                  <div className="cx-axis-name">Restore</div>
                  <button
                    className="cx-action cx-action-primary"
                    onClick={() => restore.mutate()}
                    disabled={restore.isPending}
                  >
                    {restore.isPending ? 'restoring…' : `Restore to ${d.folder?.path ?? 'original folder'}`}
                  </button>
                </div>
              )}
            </div>

            {d.extractedText && d.extractedText.length > 0 && (
              <div className="cx-modal-section">
                <div className="cx-axis-name">Extracted text</div>
                <pre className="cx-modal-text">
                  {showFullText || d.extractedText.length <= PREVIEW_CHARS
                    ? d.extractedText
                    : d.extractedText.slice(0, PREVIEW_CHARS) + '…'}
                </pre>
                {d.extractedText.length > PREVIEW_CHARS && (
                  <button
                    className="cx-action cx-action-ghost"
                    onClick={() => setShowFullText(!showFullText)}
                  >
                    {showFullText ? 'Show preview' : `Show full (${d.extractedText.length.toLocaleString()} chars)`}
                  </button>
                )}
              </div>
            )}

            {d.decisions.length > 0 && (
              <div className="cx-modal-section">
                <div className="cx-axis-name">History</div>
                <ul className="cx-decision-list">
                  {d.decisions.map((dec) => (
                    <li key={dec.id} className="cx-decision-row">
                      <span className="cx-mono cx-muted">
                        {new Date(dec.createdAt).toLocaleString()}
                      </span>
                      <span style={{ marginLeft: 12 }}>{formatDecisionAction(dec)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function RenameRow({
  initial,
  onCancel,
  onSave,
  pending,
}: {
  initial: string
  onCancel: () => void
  onSave: (v: string) => void
  pending: boolean
}) {
  const [draft, setDraft] = useState(initial)
  const sanitized = sanitizeFilenameDraft(draft)
  return (
    <div className="cx-modal-rename-row">
      <input
        className="cx-filename-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        autoFocus
        placeholder="filename (no extension)"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && sanitized.valid && !pending) onSave(sanitized.value)
          if (e.key === 'Escape') onCancel()
        }}
      />
      {sanitized.reason && (
        <span className="cx-mono cx-muted" style={{ color: '#c33', marginLeft: 8 }}>
          {sanitized.reason}
        </span>
      )}
      <button
        className="cx-action cx-action-primary"
        disabled={!sanitized.valid || pending}
        onClick={() => onSave(sanitized.value)}
      >
        {pending ? 'saving…' : 'Save'}
      </button>
      <button className="cx-action cx-action-ghost" onClick={onCancel}>
        Cancel
      </button>
    </div>
  )
}

function RefileRow({
  currentFolderId,
  folders,
  onCancel,
  onSave,
  pending,
}: {
  currentFolderId: string
  folders: FolderRow[]
  onCancel: () => void
  onSave: (folderId: string) => void
  pending: boolean
}) {
  const [selected, setSelected] = useState<string | null>(currentFolderId || null)
  const changed = !!selected && selected !== currentFolderId
  return (
    <div className="cx-modal-refile-row">
      <FolderCombobox
        value={selected}
        onChange={setSelected}
        folders={folders.map((f) => ({ id: f.id, path: f.path }))}
        placeholder="Pick a folder…"
        onEscape={onCancel}
      />
      <button
        className="cx-action cx-action-primary"
        disabled={!changed || !selected || pending}
        onClick={() => selected && onSave(selected)}
      >
        {pending ? 'moving…' : 'Move'}
      </button>
      <button className="cx-action cx-action-ghost" onClick={onCancel}>
        Cancel
      </button>
    </div>
  )
}
