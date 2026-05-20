'use client'

// /manage — recency-sorted list of filed items + Trash tab.
// Click a row to open the shared ItemDetailModal (rename / refile / trash /
// restore + extracted text + decision history).
//
// Pagination: cursor on Item.id. Initial page is 50.

import { useState, useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ItemDetailModal } from './ItemDetailModal'

type ExtractionKind =
  | 'plain_text' | 'docx' | 'pdf_text' | 'ocr_image' | 'ocr_pdf'
  | 'text' | 'image' | 'pdf_native' | 'unsupported'

type FiledItem = {
  id: string
  finalFilename: string | null
  suggestedFilename: string | null
  folderId: string | null
  folder: { id: string; name: string; path: string } | null
  classifiedAt: string | null
  capturedAt: string
  confidence: number | null
  deletedAt: string | null
  sourcePath: string
  finalPath: string | null
  mimeType: string | null
  extractionKind: ExtractionKind | null
  extractedCharCount: number | null
}

type FiledResponse = {
  items: FiledItem[]
  nextCursor: string | null
}

type Tab = 'filed' | 'trash'

async function fetchFiledPage(tab: Tab, cursor: string | null, limit: number): Promise<FiledResponse> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  if (tab === 'trash') params.set('trash', '1')
  const r = await fetch(`/api/items/filed?${params}`)
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  return r.json()
}

const PAGE_SIZE = 50

function basenameOnly(p: string): string {
  return p.split('/').pop() ?? p
}

export function ManageView() {
  const [tab, setTab] = useState<Tab>('filed')
  const [cursor, setCursor] = useState<string | null>(null)
  const [openItemId, setOpenItemId] = useState<string | null>(null)

  const query = useQuery({
    queryKey: ['filed-items', tab, cursor],
    queryFn: () => fetchFiledPage(tab, cursor, PAGE_SIZE),
  })

  const onRowClick = useCallback((id: string) => setOpenItemId(id), [])
  const onModalClose = useCallback(() => setOpenItemId(null), [])

  const items = query.data?.items ?? []
  const nextCursor = query.data?.nextCursor ?? null

  return (
    <div className="cx-manage-main">
      <div className="cx-tabs">
        <button
          className={'cx-tab' + (tab === 'filed' ? ' is-active' : '')}
          onClick={() => {
            setTab('filed')
            setCursor(null)
          }}
        >
          Filed
        </button>
        <button
          className={'cx-tab' + (tab === 'trash' ? ' is-active' : '')}
          onClick={() => {
            setTab('trash')
            setCursor(null)
          }}
        >
          Trash
        </button>
      </div>

      {query.isLoading && <div className="cx-card-sub cx-muted">Loading…</div>}
      {query.isError && (
        <div className="cx-axis-status" style={{ color: '#c33' }}>
          Failed to load: {(query.error as Error).message.slice(0, 200)}
        </div>
      )}

      {query.data && items.length === 0 && (
        <div className="cx-empty">
          <div className="cx-empty-title">
            {tab === 'filed' ? 'No filed items yet.' : 'Trash is empty.'}
          </div>
          <div>
            {tab === 'filed'
              ? 'Run cortex add <file> and approve it in /triage.'
              : 'Soft-deleted items show up here.'}
          </div>
        </div>
      )}

      {items.length > 0 && (
        <ul className="cx-manage-list">
          {items.map((it) => {
            const name = it.finalFilename ?? it.suggestedFilename ?? basenameOnly(it.sourcePath)
            const folderPath = it.folder?.path ?? '(unfiled)'
            const when = it.classifiedAt
              ? new Date(it.classifiedAt).toLocaleString()
              : new Date(it.capturedAt).toLocaleString()
            return (
              <li key={it.id} className="cx-manage-row">
                <button className="cx-manage-row-button" onClick={() => onRowClick(it.id)}>
                  <span className="cx-mono cx-manage-row-name">{name}</span>
                  <span className="cx-mono cx-muted cx-manage-row-folder">{folderPath}</span>
                  <span className="cx-mono cx-muted cx-manage-row-when">{when}</span>
                  {typeof it.confidence === 'number' && (
                    <span className="cx-mono cx-muted cx-manage-row-confidence">
                      c={it.confidence.toFixed(2)}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {(nextCursor || cursor) && (
        <div className="cx-manage-pagination">
          {cursor && (
            <button
              className="cx-action cx-action-ghost"
              onClick={() => setCursor(null)}
              disabled={query.isLoading}
            >
              ← First page
            </button>
          )}
          {nextCursor && (
            <button
              className="cx-action cx-action-ghost"
              onClick={() => setCursor(nextCursor)}
              disabled={query.isLoading}
            >
              Next →
            </button>
          )}
        </div>
      )}

      {openItemId && <ItemDetailModal itemId={openItemId} onClose={onModalClose} />}
    </div>
  )
}
