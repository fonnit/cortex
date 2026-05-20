import { redirect } from 'next/navigation'

// /manage was the original home for filed-item audit. It's now a tab inside
// /triage so the operator never leaves a single page. Redirect for any
// bookmarks, /ask citation links, or external pointers.

export default function ManagePage() {
  redirect('/triage?tab=filed')
}
