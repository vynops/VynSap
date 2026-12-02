'use client'

import useSWR from 'swr'
import { useState } from 'react'
import { ClipboardList, CheckCircle2, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { AuditEntry } from '@/lib/audit-store'

const fetcher = async (url: string): Promise<AuditEntry[]> => {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Audit log unavailable (HTTP ${response.status}).`)
  const entries: unknown = await response.json()
  if (!Array.isArray(entries)) throw new Error('Audit log returned an invalid response.')
  return entries
}

const ACTION_COLOR: Record<string, string> = {
  approve_proposal: 'text-emerald-400', reject_proposal: 'text-red-400',
  apply_proposal: 'text-purple-400', delete_proposal: 'text-slate-400',
  generate_proposals: 'text-blue-400', create_rule: 'text-blue-400',
  run_rule: 'text-yellow-400', delete_rule: 'text-red-400',
  create_incident: 'text-orange-400', update_incident: 'text-yellow-400',
  delete_incident: 'text-red-400', approve_transport: 'text-emerald-400',
  reject_transport: 'text-red-400', apply_transport: 'text-purple-400',
  create_transport: 'text-blue-400', copilot_query: 'text-sky-400',
  scheduler_fire: 'text-teal-400', update_settings: 'text-slate-400',
}

export default function AuditPage() {
  const { data, error, isLoading, mutate } = useSWR<AuditEntry[]>('/api/audit?limit=200', fetcher, { refreshInterval: 30000 })
  const [filter, setFilter] = useState('')
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'success' | 'failure'>('all')

  const entries = Array.isArray(data) ? data : []
  const search = filter.trim().toLowerCase()
  const filtered = entries.filter(e =>
    (outcomeFilter === 'all' || e.outcome === outcomeFilter) &&
    (!search || [e.action, e.action.replaceAll('_', ' '), e.actor, e.actorRole, e.resource, e.resourceId, e.ipAddress, e.id, e.detail]
      .some(value => value?.toLowerCase().includes(search)))
  )
  const successCount = entries.filter(e => e.outcome === 'success').length
  const failureCount = entries.filter(e => e.outcome === 'failure').length

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-base font-semibold text-white">Audit Log</h1>
        <p className="text-sm text-slate-400 mt-0.5">Recorded account activity and operational actions. Showing the latest 200 events.</p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[{ label: 'Loaded Events', value: entries.length, color: 'text-white', Icon: ClipboardList },
          { label: 'Successful', value: successCount, color: 'text-emerald-400', Icon: CheckCircle2 },
          { label: 'Failures', value: failureCount, color: 'text-red-400', Icon: XCircle },
          { label: 'Actors', value: new Set(entries.map(e => e.actor)).size, color: 'text-blue-400', Icon: ClipboardList }].map(({ label, value, color, Icon }) => {
          const targetOutcome = label === 'Successful' ? 'success' : label === 'Failures' ? 'failure' : 'all'
          return label === 'Actors' ? <div key={label} className="rounded-2xl bg-[#0f1629] border border-slate-800 p-5">
            <Icon className={cn('w-5 h-5 mb-3', color)} />
            <div className={cn('text-2xl font-black', color)}>{!data ? '—' : value}</div>
            <div className="text-xs text-slate-500 mt-0.5 font-medium">{label}</div>
          </div> : <button key={label} type="button" onClick={() => setOutcomeFilter(targetOutcome)} aria-pressed={outcomeFilter === targetOutcome} aria-label={label === 'Loaded Events' ? 'Show all audit events' : `Filter to ${label.toLowerCase()} audit events`} className={`block w-full text-left rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400 ${outcomeFilter === targetOutcome ? 'ring-1 ring-blue-500/60' : ''}`}><div className="rounded-2xl bg-[#0f1629] border border-slate-800 p-5 transition-colors hover:border-blue-500/50">
            <Icon className={cn('w-5 h-5 mb-3', color)} />
            <div className={cn('text-2xl font-black', color)}>{!data ? '—' : value}</div>
            <div className="text-xs text-slate-500 mt-0.5 font-medium">{label}</div>
          </div></button>
        })}
      </div>

      {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">
        {error instanceof Error ? error.message : 'Audit log unavailable.'} {data ? 'Showing previously loaded events. ' : ''}
        <button type="button" onClick={() => void mutate()} className="underline">Retry</button>
      </div>}

      <div className="space-y-2">
        <input aria-label="Filter audit events" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter by actor, action, resource or IP…" className="w-full max-w-sm bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500" />
        <p className="text-xs text-slate-500">Times are local; expand Details for UTC and event ID. Client IP is request-reported. Unknown means unavailable or not recorded. System events have no client IP.</p>
      </div>

      <div id="audit-entries" className="rounded-2xl bg-[#0f1629] border border-slate-800 overflow-hidden scroll-mt-6">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800">
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Time (local)</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Actor</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium whitespace-nowrap">Client IP</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Action</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Resource</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Details</th>
                <th className="px-4 py-3 text-left text-slate-500 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">{isLoading ? 'Loading audit events…' : error && !data ? 'Audit events could not be loaded.' : `No ${outcomeFilter === 'all' ? '' : `${outcomeFilter} `}audit entries match.`}</td></tr>
              )}
              {filtered.map(e => (
                <tr key={e.id} className="border-b border-slate-800/50 hover:bg-slate-800/30">
                  <td className="px-4 py-2.5 text-slate-400 whitespace-nowrap"><time dateTime={e.ts} title={e.ts}>{new Date(e.ts).toLocaleString()}</time></td>
                  <td className="px-4 py-2.5 text-white font-medium whitespace-nowrap">{e.actor}<span className="text-slate-500 font-normal ml-1">({e.actorRole})</span></td>
                  <td className="px-4 py-2.5 text-slate-400 font-mono whitespace-nowrap">{e.source === 'system' ? 'System' : e.ipAddress ?? 'Unknown'}</td>
                  <td className={cn('px-4 py-2.5 font-mono whitespace-nowrap', ACTION_COLOR[e.action] ?? 'text-slate-400')}>{e.action}</td>
                  <td className="px-4 py-2.5 text-slate-400">{e.resource}{e.resourceId ? <span className="text-slate-500 block text-[11px] break-all">{e.resourceId}</span> : null}</td>
                  <td className="px-4 py-2.5 text-slate-400 min-w-40 max-w-sm">
                    <details>
                      <summary className="cursor-pointer text-blue-400 focus-visible:outline focus-visible:outline-cyan-400">View details</summary>
                      <div className="mt-2 space-y-1 break-words">
                        <p className="whitespace-pre-wrap">{e.detail || 'No additional detail recorded.'}</p>
                        <p>UTC: {e.ts}</p>
                        <p className="break-all">Event: {e.id}</p>
                        {e.method && <p className="break-all">Request: {e.method} {e.requestPath}</p>}
                      </div>
                    </details>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={cn('px-2 py-0.5 rounded-full', e.outcome === 'success' ? 'bg-emerald-500/20 text-emerald-400' : 'bg-red-500/20 text-red-400')}>{e.outcome}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
