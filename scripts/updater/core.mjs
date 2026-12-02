import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const MAX_BYTES = 48 * 1024 * 1024
const ROOT_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'next.config.ts', 'tsconfig.json', 'postcss.config.mjs', 'ecosystem.config.js']
const ROOT_DIRS = ['src', 'public', 'scripts', 'migrations', 'prisma', 'drizzle']
export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
export const manifestId = release => sha256(JSON.stringify(release.manifest))
export const message = error => error instanceof Error ? error.message : String(error)
const fail = text => { throw new Error(text) }

export function validPath(name) {
  if (typeof name !== 'string' || name.length > 240 ||
      !/^[a-zA-Z0-9_@().[\]/-]+$/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..' || part.endsWith('.') ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part)) ||
      !(ROOT_FILES.includes(name) || ROOT_DIRS.some(dir => name.startsWith(`${dir}/`)))) {
    fail('Invalid or non-distributable release path')
  }
  return name
}

export function fileAt(root, name) {
  validPath(name)
  let current = root
  for (const part of name.split('/')) {
    current = path.join(current, part)
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail(`Symlink blocked: ${name}`)
  }
  return current
}

export function inventory(root) {
  const files = {}
  function visit(relative) {
    const absolute = fileAt(root, relative)
    const stat = fs.lstatSync(absolute)
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(absolute).sort()) visit(`${relative}/${entry}`)
    } else {
      if (!stat.isFile() || stat.nlink !== 1) fail(`Non-regular or hard-linked file: ${relative}`)
      files[relative] = fs.readFileSync(absolute)
    }
  }
  for (const dir of ROOT_DIRS) {
    const absolute = path.join(root, dir)
    if (!fs.existsSync(absolute)) continue
    if (fs.lstatSync(absolute).isSymbolicLink()) fail(`Symlink blocked: ${dir}`)
    for (const entry of fs.readdirSync(absolute).sort()) visit(`${dir}/${entry}`)
  }
  for (const name of ROOT_FILES) if (fs.existsSync(path.join(root, name))) visit(name)
  return files
}

export function validateRelease(release, publicKey) {
  if (!release || typeof release.signature !== 'string' || !release.manifest) fail('Missing signed release manifest')
  const key = crypto.createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' ||
      !crypto.verify(null, Buffer.from(JSON.stringify(release.manifest)), key, Buffer.from(release.signature, 'base64'))) {
    fail('Publisher signature verification failed')
  }
  const m = release.manifest
  if (m.schema !== 1 || m.product !== 'vynsap' || typeof m.version !== 'string' || typeof m.commit !== 'string' ||
      typeof m.date !== 'string' || !/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(m.version) ||
      !/^[a-f0-9]{40}$/.test(m.commit) || !Number.isFinite(Date.parse(m.date)) ||
      !m.files || typeof m.files !== 'object' || Array.isArray(m.files) ||
      Object.keys(m.files).length === 0 || Object.keys(m.files).length > 10000) fail('Invalid release metadata')
  const seen = new Set()
  for (const [name, hash] of Object.entries(m.files)) {
    validPath(name)
    if (seen.has(name.toLowerCase()) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) fail('Invalid file manifest')
    seen.add(name.toLowerCase())
  }
  for (const name of Object.keys(m.files)) {
    const parts = name.toLowerCase().split('/')
    parts.pop()
    while (parts.length) {
      if (seen.has(parts.join('/'))) fail('File/directory collision in manifest')
      parts.pop()
    }
  }
  for (const name of ['package.json', 'package-lock.json']) if (!m.files[name]) fail(`Missing ${name}`)
  return release
}

export function validateBundle(bundle, publicKey) {
  validateRelease(bundle?.release, publicKey)
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files) ||
      Object.keys(bundle.files).length !== Object.keys(bundle.release.manifest.files).length) fail('Package file list mismatch')
  let bytes = 0
  for (const [name, hash] of Object.entries(bundle.release.manifest.files)) {
    const encoded = bundle.files[name]
    if (typeof encoded !== 'string') fail(`Missing package file: ${name}`)
    const content = Buffer.from(encoded, 'base64')
    bytes += content.length
    if (bytes > MAX_BYTES || content.toString('base64') !== encoded || sha256(content) !== hash) fail(`Package hash/size mismatch: ${name}`)
  }
  return bundle
}

export function makeBundle(root, metadata, privateKey) {
  const files = inventory(root)
  const manifest = { schema: 1, product: 'vynsap', ...metadata,
    files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)])) }
  const key = crypto.createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') fail('An Ed25519 publisher key is required')
  const release = { manifest, signature: crypto.sign(null, Buffer.from(JSON.stringify(manifest)), key).toString('base64') }
  const bundle = { release, files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, data.toString('base64')])) }
  validateBundle(bundle, crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }))
  if (Buffer.byteLength(JSON.stringify(bundle)) > MAX_BYTES) fail('Release package exceeds 48 MiB limit')
  return bundle
}

export function readJson(file) {
  if (fs.statSync(file).size > MAX_BYTES) fail('JSON document exceeds size limit')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function atomicJson(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2))
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, file)
  const directory = fs.openSync(path.dirname(file), 'r')
  try { if (process.platform !== 'win32') fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
}

export function readConfig() {
  const configPath = process.env.VYNSAP_UPDATER_CONFIG
  if (!configPath || !path.isAbsolute(configPath)) fail('Updater unconfigured: absolute VYNSAP_UPDATER_CONFIG required')
  const config = readJson(configPath)
  for (const field of ['appDir', 'stateDir']) {
    if (typeof config[field] !== 'string' || !path.isAbsolute(config[field]) ||
        fs.realpathSync(config[field]) !== path.resolve(config[field])) fail(`Invalid or symlinked ${field}`)
  }
  const outside = (parent, child) => {
    const relative = path.relative(parent, child)
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  }
  if (!outside(config.appDir, config.stateDir) || !outside(config.stateDir, config.appDir) ||
      !outside(config.appDir, configPath)) fail('Updater config and state must be outside application directory')
  if (config.enabled === true) {
    if (process.platform !== 'linux' || process.getuid?.() === 0) fail('Enabled updater requires a non-root Linux service user')
    const state = fs.statSync(config.stateDir)
    if (state.uid !== process.getuid() || (state.mode & 0o077) !== 0) fail('Updater state must be private (0700) and owned by the service user')
    for (let current = configPath; ; current = path.dirname(current)) {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
        fail('Enabled updater config and its parent directories must be root-owned, non-symlinked and not group/world writable')
      }
      if (current === path.dirname(current)) break
    }
  }
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(config.repository) || typeof config.publicKey !== 'string') fail('Invalid repository or publisher key')
  if (config.processName !== 'vynsap') fail('Only the vynsap PM2 process is supported')
  const health = new URL(config.healthUrl)
  if (health.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(health.hostname) ||
      health.pathname !== '/api/updater/health' || health.search || health.username || health.password) fail('Health URL must be a loopback updater health endpoint')
  return config
}

export function baseline(config) {
  return validateRelease(readJson(path.join(config.stateDir, 'baseline.json')), config.publicKey)
}

export function protectedPath(name) {
  return !(name.startsWith('src/') || name.startsWith('public/')) ||
    /(^|\/)(migrations?|migrate|schema|prisma|drizzle)(\/|[._-])/i.test(name) ||
    /(^|\/)(config(?:uration)?|settings|secrets?)(\.(json|ya?ml|toml|ini|env)$|\/)/i.test(name) ||
    /^src\/(proxy\.ts|instrumentation\.ts|lib\/(auth|jwt-edge|runtime-secrets|user-store)\.ts)/.test(name) ||
    name.startsWith('src/app/api/updater/') || name.startsWith('src/components/settings/')
}

export function inspect(config, target) {
  const installed = baseline(config)
  validateRelease(target, config.publicKey)
  const before = installed.manifest.files
  const after = target.manifest.files
  const added = Object.keys(after).filter(name => !(name in before))
  const changed = Object.keys(after).filter(name => name in before && before[name] !== after[name])
  const deleted = Object.keys(before).filter(name => !(name in after))
  const affected = [...added, ...changed, ...deleted].sort()
  const blockers = []
  const actual = inventory(config.appDir)
  for (const [name, hash] of Object.entries(before)) {
    if (!actual[name] || sha256(actual[name]) !== hash) blockers.push(`Local conflict: ${name}`)
  }
  for (const name of Object.keys(actual)) if (!(name in before)) blockers.push(`Untracked application file: ${name}`)
  for (const name of affected) if (protectedPath(name)) blockers.push(`Protected/dependency/migration path: ${name}`)
  const sameRelease = manifestId(target) === manifestId(installed)
  const compatibility = target.manifest.dataCompatibility
  if (!sameRelease && (compatibility?.confirmed !== true || !Array.isArray(compatibility.compatibleBaselines) ||
      !compatibility.compatibleBaselines.includes(manifestId(installed)) ||
      typeof compatibility.statement !== 'string' || !compatibility.statement.trim())) {
    blockers.push('Publisher has not confirmed data compatibility with this exact baseline')
  }
  const upToDate = sameRelease && blockers.length === 0
  if (target.manifest.version === installed.manifest.version || sameRelease) blockers.push('Release is already installed or reuses the installed version')
  if (!sameRelease && Date.parse(target.manifest.date) <= Date.parse(installed.manifest.date)) blockers.push('Release is not newer than the installed baseline')
  return { installed: installed.manifest, latest: target.manifest, baselineId: manifestId(installed),
    releaseId: manifestId(target), added, changed, deleted, blockers, upToDate, verified: blockers.length === 0 }
}

async function githubJson(url, accept = 'application/vnd.github+json') {
  const response = await fetch(url, { headers: { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(30000), redirect: 'error' })
  if (!response.ok) fail(`GitHub release check failed (HTTP ${response.status})`)
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_BYTES) fail('GitHub response exceeds size limit')
  const reader = response.body?.getReader()
  if (!reader) fail('Empty GitHub response')
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_BYTES) { await reader.cancel(); fail('GitHub response exceeds size limit') }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function latestBundle(config) {
  const release = await githubJson(`https://api.github.com/repos/${config.repository}/releases/latest`)
  if (release.draft || release.prerelease || !Array.isArray(release.assets)) fail('No eligible published release')
  const asset = release.assets.find(item => item.name === 'vynsap-release.json')
  if (!asset || asset.size > MAX_BYTES || typeof asset.browser_download_url !== 'string') fail('Published package missing or oversized')
  const url = new URL(asset.browser_download_url)
  const prefix = `https://github.com/${config.repository}/releases/download/`
  if (!url.href.startsWith(prefix)) fail('Unexpected release asset origin')
  // GitHub assets redirect to a CDN. Fetch the redirect only after restricting its destination.
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) })
  let bundle
  if (response.status === 302) {
    const location = new URL(response.headers.get('location') ?? '')
    if (location.protocol !== 'https:' || location.hostname !== 'release-assets.githubusercontent.com') fail('Unexpected release CDN')
    bundle = await githubJson(location.href, 'application/octet-stream')
  } else {
    if (!response.ok) fail(`Package download failed (HTTP ${response.status})`)
    // The usual GitHub path is a CDN redirect; avoid an unbounded JSON read on alternative responses.
    await response.body?.cancel()
    bundle = await githubJson(url.href, 'application/octet-stream')
  }
  validateBundle(bundle, config.publicKey)
  if (bundle.release.manifest.version !== release.tag_name ||
      new Date(bundle.release.manifest.date) > new Date(release.published_at)) fail('GitHub tag/date and signed release metadata disagree')
  return bundle
}

export function withLock(config, operation) {
  const lock = path.join(config.stateDir, 'lock')
  fs.mkdirSync(lock, { mode: 0o700 })
  try { return operation() } finally { fs.rmdirSync(lock) }
}

export function readStatus(config) {
  const file = path.join(config.stateDir, 'status.json')
  const heartbeat = path.join(config.stateDir, 'heartbeat.json')
  const status = fs.existsSync(file) ? readJson(file) : { phase: 'idle' }
  const worker = fs.existsSync(heartbeat) ? readJson(heartbeat) : null
  return { ...status, locked: fs.existsSync(path.join(config.stateDir, 'lock')),
    worker: worker && Date.now() - Date.parse(worker.at) < 30000 ? 'responsive' : 'unknown or stale',
    workerAt: worker?.at ?? null }
}

export function approvalState(config) {
  const status = readStatus(config)
  return `${status.id ?? 'none'}:${status.phase}`
}

export function approve(config, bundle, receipt, actor, confirmation) {
  if (config.enabled !== true) fail('Installation is disabled by the operator')
  validateBundle(bundle, config.publicKey)
  return withLock(config, () => {
    const plan = inspect(config, bundle.release)
    if (!plan.verified) fail(`Installation blocked: ${plan.blockers.join('; ')}`)
    if (confirmation !== `INSTALL ${bundle.release.manifest.version}`) fail('Explicit release approval text required')
    if (!receipt || receipt.releaseId !== plan.releaseId || receipt.baselineId !== plan.baselineId ||
        receipt.actor !== actor || typeof receipt.at !== 'number' || !Number.isFinite(receipt.at) ||
        Date.now() - receipt.at > 10 * 60 * 1000 || receipt.at > Date.now()) fail('Read-only verification missing or expired; verify again')
    const status = readStatus(config)
    if (!['idle', 'succeeded', 'rolled_back', 'rejected'].includes(status.phase)) fail('An update is pending or requires operator recovery')
    if (receipt.approvalState !== approvalState(config)) fail('Verification predates another installation attempt; verify again')
    if (fs.existsSync(path.join(config.stateDir, 'pending.json'))) fail('An approved job already exists')
    if (status.worker !== 'responsive') fail('Independent worker heartbeat is missing or stale')
    const id = crypto.randomUUID()
    const job = { id, actor, approvedAt: new Date().toISOString(), baselineId: plan.baselineId,
      releaseId: plan.releaseId, confirmation, bundle }
    atomicJson(path.join(config.stateDir, 'status.json'), { id, phase: 'queued', actor, releaseId: plan.releaseId, at: job.approvedAt })
    // Queue creation commits the approval; an incomplete status-only queue needs operator review.
    atomicJson(path.join(config.stateDir, 'pending.json'), job)
    return { id, phase: 'queued' }
  })
}
