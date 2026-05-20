import Link from 'next/link'
import { ManageView } from '@/components/manage/ManageView'

export default function ManagePage() {
  return (
    <div>
      <header className="cx-topbar">
        <div>
          <div className="cx-topbar-eyebrow">Cortex / Manage</div>
          <div className="cx-topbar-sub">Filed items, most recent first. Click a row to edit.</div>
        </div>
        <div className="cx-topbar-right">
          <Link className="cx-action cx-action-ghost" href="/triage">Triage →</Link>
          <Link className="cx-action cx-action-ghost" href="/ask">Ask →</Link>
        </div>
      </header>
      <ManageView />
    </div>
  )
}
