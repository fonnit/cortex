import Link from 'next/link'
import { TriageView } from '@/components/triage/TriageView'

type Tab = 'pending' | 'failed' | 'filed' | 'trash'
const TABS: ReadonlySet<Tab> = new Set(['pending', 'failed', 'filed', 'trash'])

export default async function TriagePage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>
}) {
  const sp = await searchParams
  const initial: Tab = sp.tab && TABS.has(sp.tab as Tab) ? (sp.tab as Tab) : 'pending'

  return (
    <div>
      <header className="cx-topbar">
        <div className="cx-topbar-inner">
          <div>
            <div className="cx-topbar-eyebrow">Cortex / Triage</div>
            <div className="cx-topbar-sub">One card at a time. Press 1-5 to approve a proposal.</div>
          </div>
          <div className="cx-topbar-right">
            <Link className="cx-action cx-action-ghost" href="/ask">Ask →</Link>
          </div>
        </div>
      </header>
      <TriageView initialTab={initial} />
    </div>
  )
}
