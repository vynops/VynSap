'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { version } from '../../../package.json'

type Release = { version: string; commit: string; date: string; dataCompatibility?: { statement?: string } }
type Status = { phase: string; error?: string; recoveryError?: string; at?: string; worker: string; locked: boolean }
type Overview = {
  configured: boolean; enabled: boolean; installed: Release | null; repository?: string
  status?: Status; error?: string
}
type Plan = {
  latest: Release; releaseId: string; baselineId: string; added: string[]; changed: string[]
  deleted: string[]; blockers: string[]; verified: boolean; checkedAt: string; upToDate: boolean
}

async function overview(url: string): Promise<Overview> {
  const response = await fetch(url, { cache: 'no-store' })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Updater status check failed')
  return payload
}

export default function AboutUpdater() {
  const { data, error, mutate } = useSWR('/api/updater', overview, { refreshInterval: 5000 })
  const { data: me } = useSWR<{ superAdmin?: boolean }>('/api/auth/me', (url: string) => fetch(url).then(r => r.ok ? r.json() : {}))
  const superAdmin = me?.superAdmin === true
  const [plan, setPlan] = useState<Plan | null>(null)
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [approved, setApproved] = useState(false)
  const terminal = ['idle', 'succeeded', 'rolled_back', 'rejected']
  const canInstall = Boolean(superAdmin && data?.enabled && plan?.verified && data.status &&
    terminal.includes(data.status.phase) && !data.status.locked && data.status.worker === 'responsive' &&
    approved && confirmation === `INSTALL ${plan.latest.version}` &&
    Date.now() - Date.parse(plan.checkedAt) < 600000)
  async function act(action: 'verify' | 'install') {
    setBusy(true); setFailure(''); setNotice('')
    if (action === 'verify') { setPlan(null); setConfirmation(''); setApproved(false) }
    try {
      const response = await fetch('/api/updater', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, confirmation }) })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error ?? 'Update check failed')
      if (action === 'verify') setPlan(payload)
      else { setPlan(null); setConfirmation(''); setApproved(false); setNotice(`Installation queued (${payload.id}). Watch durable status below.`) }
      await mutate()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Update operation failed')
      setPlan(null)
    } finally { setBusy(false) }
  }
  const button = 'rounded-lg border border-slate-700 px-3 py-2 text-sm text-white disabled:opacity-40'
  return (
    <section className="space-y-5 rounded-2xl border border-slate-800 bg-[#0f1629] p-5" aria-labelledby="about-heading">
      <h3 id="about-heading" className="text-sm font-semibold text-white">About VynSAP</h3>
      <dl className="space-y-2 break-all text-sm text-slate-300">
        <div><dt className="text-slate-500">Application package</dt><dd>{version} (not proof of installed release)</dd></div>
        <div><dt className="text-slate-500">Trusted installed release</dt><dd>{data?.installed
          ? `${data.installed.version} · ${data.installed.commit} · ${data.installed.date}`
          : 'Unknown — trusted baseline unavailable'}</dd></div>
        <div><dt className="text-slate-500">Release source</dt><dd>{data?.repository ?? 'Not configured'}</dd></div>
        <div><dt className="text-slate-500">Installation</dt><dd>{data?.enabled ? 'Operator-enabled; per-release super-admin approval required' : 'Disabled'}</dd></div>
        <div><dt className="text-slate-500">Durable worker status</dt><dd>{data?.status?.phase ?? 'Unknown'}{data?.status?.at ? ` · ${data.status.at}` : ''}</dd></div>
        <div><dt className="text-slate-500">Independent worker</dt><dd>{data?.status?.worker ?? 'Unknown'}{data?.status?.locked ? ' · locked (active job or recovery required)' : ''}</dd></div>
      </dl>
      {(error || data?.error || data?.status?.error || data?.status?.recoveryError || failure) && (
        <div role="alert" className="space-y-2 text-sm text-red-400">
          {[error?.message, data?.error, data?.status?.error, data?.status?.recoveryError, failure].filter(Boolean).map((text, index) => <p key={index}>{text}</p>)}
        </div>
      )}
      {notice && <p role="status" className="text-sm text-emerald-400">{notice}</p>}
      <p className="text-xs text-slate-400">Verification is read-only. Installation stops the app, preserves client data and settings, builds, restarts and checks health. A failure may require manual recovery.</p>
      {me && !superAdmin && <p className="text-xs text-slate-500">Only one designated admin (the super-admin) can verify and approve installation. A server operator designates it with <code className="font-mono">node scripts/designate-super-admin.mjs &lt;admin-email&gt;</code>.</p>}
      <button type="button" className={button} disabled={busy || !data?.configured || !superAdmin} onClick={() => act('verify')}>
        {busy ? 'Working...' : 'Check latest release & verify (read-only)'}
      </button>
      {!plan && <p className="text-xs text-slate-500">Latest release and file comparison: not checked / unknown.</p>}
      {plan && <div className="space-y-4 text-sm">
        <p className="break-all text-slate-200">Latest: {plan.latest.version} · {plan.latest.commit} · {plan.latest.date}</p>
        <p className="text-slate-400">Publisher compatibility: {plan.latest.dataCompatibility?.statement || 'Unknown / not declared'}</p>
        <p className="text-xs text-slate-500">Verified at {plan.checkedAt}; approval expires after 10 minutes.</p>
        {(['added', 'changed', 'deleted'] as const).map(kind => <details key={kind}>
          <summary className="cursor-pointer capitalize text-slate-300">{kind} ({plan[kind].length})</summary>
          <ul className="mt-2 space-y-1 break-all font-mono text-xs text-slate-400">{plan[kind].map(file => <li key={file}>{file}</li>)}</ul>
        </details>)}
        {plan.upToDate ? <p className="text-emerald-400">Up to date. Installed application files match the latest signed release.</p>
          : plan.blockers.length > 0 ? <ul role="alert" className="space-y-1 text-red-400">{plan.blockers.map(item => <li key={item}>{item}</li>)}</ul>
          : <p className="text-emerald-400">Verification passed. No installation has been performed.</p>}
        <label className="flex items-start gap-2 text-slate-300">
          <input type="checkbox" checked={approved} onChange={event => setApproved(event.target.checked)} />
          I am the super-admin and approve this exact release, its compatibility declaration and the maintenance interruption.
        </label>
        <label className="block text-slate-400">Type INSTALL {plan.latest.version}
          <input className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-900 p-2 text-white" value={confirmation}
            autoComplete="off" onChange={event => setConfirmation(event.target.value)} />
        </label>
        <button type="button" className={button} disabled={busy || !canInstall} onClick={() => act('install')}>Approve & queue installation</button>
      </div>}
    </section>
  )
}
