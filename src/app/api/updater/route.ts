import { NextRequest, NextResponse } from 'next/server'
import { SignJWT, jwtVerify } from 'jose'
import { requireRole, requireSuperAdmin } from '@/lib/auth'
import { getRuntimeSecrets } from '@/lib/runtime-secrets'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const receiptKey = () => new TextEncoder().encode(getRuntimeSecrets().jwtSecret)
const cookieName = 'vs_update_verification'
const receiptOptions = { httpOnly: true, sameSite: 'strict' as const, path: '/api/updater', maxAge: 600 }
async function updater(): Promise<typeof import('../../../../scripts/updater/core.mjs')> {
  // Keep runtime release inventory out of Next's build-time filesystem tracing.
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */
    pathToFileURL(path.join(process.cwd(), 'scripts', 'updater', 'core.mjs')).href)
}
function appConfig(core: Awaited<ReturnType<typeof updater>>) {
  const config = core.readConfig()
  if (config.appDir !== fs.realpathSync(process.cwd())) throw new Error('Updater config does not match this running application')
  return config
}

function sameOrigin(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!origin) return false
  try {
    const parsed = new URL(origin)
    const protocol = req.headers.get('x-forwarded-proto')?.split(',')[0].trim() ?? req.nextUrl.protocol.slice(0, -1)
    return parsed.origin === origin && parsed.host === req.headers.get('host') && parsed.protocol === `${protocol}:`
  } catch {
    return false
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  try {
    const core = await updater()
    const config = appConfig(core)
    const installed = core.baseline(config).manifest
    return NextResponse.json({ configured: true, enabled: config.enabled === true, installed,
      repository: config.repository, status: core.readStatus(config) }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return NextResponse.json({ configured: false, enabled: false, installed: null, error: error instanceof Error ? error.message : 'Updater status failed' },
      { headers: { 'Cache-Control': 'no-store' } })
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin(req)
  if (auth instanceof NextResponse) return auth
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: 'Same-origin approval required' }, { status: 403 })
  }
  try {
    const body: unknown = await req.json()
    if (!body || typeof body !== 'object' || !('action' in body) ||
        !['verify', 'install'].includes(String(body.action))) {
      return NextResponse.json({ error: 'Invalid updater action' }, { status: 400 })
    }
    const core = await updater()
    const config = appConfig(core)
    const bundle = await core.latestBundle(config)
    if (body.action === 'verify') {
      const plan = core.inspect(config, bundle.release)
      const at = Date.now()
      const receipt = await new SignJWT({ releaseId: plan.releaseId, baselineId: plan.baselineId, actor: auth.id, at,
        approvalState: core.approvalState(config) })
        .setProtectedHeader({ alg: 'HS256' }).setAudience('vynsap-updater').setIssuedAt().setExpirationTime('10m').sign(receiptKey())
      const response = NextResponse.json({ ...plan, checkedAt: new Date(at).toISOString() })
      response.cookies.set(cookieName, receipt, { ...receiptOptions, secure: req.headers.get('origin')?.startsWith('https://') === true })
      return response
    }
    const token = req.cookies.get(cookieName)?.value
    if (!token) return NextResponse.json({ error: 'Read-only verification required before approval' }, { status: 409 })
    const { payload } = await jwtVerify(token, receiptKey(), { algorithms: ['HS256'], audience: 'vynsap-updater' })
    const receipt = { releaseId: payload.releaseId, baselineId: payload.baselineId, actor: payload.actor, at: payload.at,
      approvalState: payload.approvalState }
    const result = core.approve(config, bundle, receipt, auth.id, 'confirmation' in body ? body.confirmation : undefined)
    const response = NextResponse.json(result, { status: 202 })
    response.cookies.set(cookieName, '', { ...receiptOptions, maxAge: 0 })
    return response
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Updater operation failed', check: 'failed' }, { status: 409 })
  }
}
