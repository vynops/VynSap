import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  readConfig, readJson, atomicJson, baseline, manifestId, validateBundle, inspect,
  fileAt, sha256, message, inventory, readStatus,
} from './core.mjs'

function command(program, args, cwd, env = process.env, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, shell: false, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] })
    const chunks = []
    let size = 0
    child.stdout?.on('data', chunk => {
      size += chunk.length
      if (size <= 8 * 1024 * 1024) chunks.push(chunk)
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      const error = new Error(`${program} timed out; operator must verify child processes before recovery`)
      error.manualRecovery = true
      reject(error)
    }, 10 * 60 * 1000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`${program} failed (${signal ?? code})`))
      else if (size > 8 * 1024 * 1024) reject(new Error(`${program} response too large`))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

export const productionRuntime = {
  platform: process.platform,
  revalidate(config) {
    const current = readConfig()
    if (current.enabled !== true || sha256(JSON.stringify(current)) !== sha256(JSON.stringify(config))) {
      throw new Error('Operator configuration changed or installation was disabled')
    }
  },
  stop: config => command('pm2', ['stop', config.processName], config.appDir),
  build: config => command('npm', ['run', 'build'], config.appDir, { ...process.env, VYNSAP_MONITOR_ENABLED: 'false' }),
  async restart(config) {
    await command('pm2', ['restart', config.processName], config.appDir)
    const processes = JSON.parse(await command('pm2', ['jlist'], config.appDir, process.env, true))
    const apps = processes.filter(app => app.name === config.processName)
    if (apps.length !== 1 || apps[0].pm2_env?.status !== 'online') throw new Error('PM2 app is not a single online instance')
  },
  finalize: config => command('pm2', ['save'], config.appDir),
  async health(config, expectedBuild) {
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const response = await fetch(config.healthUrl, { signal: AbortSignal.timeout(2000), redirect: 'error', cache: 'no-store' })
        if (response.ok && (await response.json()).buildId === expectedBuild) return
      } catch (error) {
        if (attempt === 29) throw new Error(`Health check failed: ${message(error)}`)
      }
      await sleep(2000)
    }
    throw new Error('Health check failed: running build identity did not match')
  },
}

function replaceFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.updater-tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try { fs.writeFileSync(fd, content); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, file)
}

function assertTree(config, expected) {
  const actual = inventory(config.appDir)
  if (Object.keys(actual).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([name, hash]) => !actual[name] || sha256(actual[name]) !== hash)) {
    throw new Error('Application changed during installation; manual recovery required')
  }
}

export async function runOnce(config, runtime = productionRuntime) {
  const pending = path.join(config.stateDir, 'pending.json')
  if (!fs.existsSync(pending)) return false
  const lock = path.join(config.stateDir, 'lock')
  fs.mkdirSync(lock, { mode: 0o700 })
  let holdLock = true
  let queueValidated = false
  let mutated = false
  let stopped = false
  let backupReady = false
  let job, installed, plan, backupDir, previousBuild, previousBuildId
  const applied = new Set()
  const writeStatus = (phase, extra = {}) => atomicJson(path.join(config.stateDir, 'status.json'), {
    id: job?.id, actor: job?.actor, approvedAt: job?.approvedAt, releaseId: job?.releaseId,
    phase, at: new Date().toISOString(), ...extra,
  })
  const finish = phase => {
    fs.renameSync(pending, path.join(config.stateDir, `job-${job.id}.json`))
    writeStatus(phase, { backupDir })
  }
  try {
    atomicJson(path.join(lock, 'owner.json'), { pid: process.pid, at: new Date().toISOString() })
    job = readJson(pending)
    if (!/^[a-f0-9-]{36}$/.test(job.id) || !job.actor || !job.approvedAt) throw new Error('Invalid approved job')
    const status = readStatus(config)
    if (status.phase !== 'queued' || status.id !== job.id) {
      writeStatus('manual_recovery', { error: 'Job was already started or its durable queue status is inconsistent; do not retry' })
      return true
    }
    queueValidated = true
    if (runtime.platform !== 'linux') throw new Error('Installation supported only on Linux; target-platform validation required')
    if (config.enabled !== true) throw new Error('Installation disabled by operator')
    runtime.revalidate?.(config)
    if (Date.now() - Date.parse(job.approvedAt) > 15 * 60 * 1000 || !Number.isFinite(Date.parse(job.approvedAt)) ||
        Date.parse(job.approvedAt) > Date.now()) throw new Error('Approval expired')
    validateBundle(job.bundle, config.publicKey)
    installed = baseline(config)
    plan = inspect(config, job.bundle.release)
    if (!plan.verified || job.baselineId !== manifestId(installed) ||
        job.releaseId !== plan.releaseId || job.confirmation !== `INSTALL ${plan.latest.version}`) {
      throw new Error('Approved release or installed baseline no longer passes verification')
    }
    previousBuild = path.join(config.appDir, `.updater-build-${job.id}`)
    previousBuildId = fs.readFileSync(path.join(config.appDir, '.next', 'BUILD_ID'), 'utf8').trim()
    if (!previousBuildId || fs.existsSync(previousBuild) || fs.lstatSync(path.join(config.appDir, '.next')).isSymbolicLink()) {
      throw new Error('A regular existing production build is required')
    }
    backupDir = path.join(config.stateDir, `backup-${job.id}`)
    fs.mkdirSync(backupDir, { mode: 0o700 })
    writeStatus('backing_up', { backupDir, previousBuild })
    const affected = [...plan.added, ...plan.changed, ...plan.deleted]
    for (const name of [...plan.changed, ...plan.deleted]) {
      const content = fs.readFileSync(fileAt(config.appDir, name))
      if (sha256(content) !== installed.manifest.files[name]) throw new Error(`Backup conflict: ${name}`)
      const destination = fileAt(backupDir, name)
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, content, { flag: 'wx', mode: 0o600 })
      if (sha256(fs.readFileSync(destination)) !== installed.manifest.files[name]) throw new Error(`Backup verification failed: ${name}`)
    }
    atomicJson(path.join(backupDir, 'baseline.json'), installed)
    atomicJson(path.join(backupDir, 'journal.json'), { id: job.id, affected, previousBuild, baselineId: job.baselineId })
    backupReady = true
    writeStatus('stopping', { backupDir, previousBuild })
    runtime.revalidate?.(config)
    // A failed/ambiguous stop is not evidence that it is safe to mutate or restart.
    await runtime.stop(config)
    stopped = true
    if (manifestId(baseline(config)) !== job.baselineId) throw new Error('Baseline changed after approval')
    const recheck = inspect(config, job.bundle.release)
    if (!recheck.verified) throw new Error('Application changed before application phase')
    runtime.revalidate?.(config)
    fs.renameSync(path.join(config.appDir, '.next'), previousBuild)
    mutated = true
    writeStatus('applying', { backupDir, previousBuild })
    for (const name of affected) {
      const destination = fileAt(config.appDir, name)
      if (name in job.bundle.files) replaceFile(destination, Buffer.from(job.bundle.files[name], 'base64'))
      else fs.unlinkSync(destination)
      applied.add(name)
    }
    assertTree(config, job.bundle.release.manifest.files)
    writeStatus('building', { backupDir, previousBuild })
    await runtime.build(config)
    const buildId = fs.readFileSync(path.join(config.appDir, '.next', 'BUILD_ID'), 'utf8').trim()
    if (!buildId || buildId === previousBuildId) throw new Error('Build did not produce a new production identity')
    assertTree(config, job.bundle.release.manifest.files)
    runtime.revalidate?.(config)
    writeStatus('restarting', { backupDir, previousBuild })
    await runtime.restart(config)
    writeStatus('health_check', { backupDir, previousBuild })
    await runtime.health(config, buildId)
    assertTree(config, job.bundle.release.manifest.files)
    await runtime.finalize?.(config)
    atomicJson(path.join(config.stateDir, 'baseline.json'), job.bundle.release)
    finish('succeeded')
    holdLock = false
    return true
  } catch (error) {
    const failure = message(error)
    if (!queueValidated || error?.manualRecovery) {
      holdLock = true
      writeStatus('manual_recovery', { error: failure, backupDir, previousBuild })
    } else if (!mutated && !stopped) {
      // Stop errors can leave process state uncertain. Preserve the job and lock for review.
      if (backupReady) { holdLock = true; writeStatus('manual_recovery', { error: failure, backupDir, previousBuild }) }
      else {
        writeStatus('rejected', { error: failure })
        if (job?.id && /^[a-f0-9-]{36}$/.test(job.id)) {
          fs.renameSync(pending, path.join(config.stateDir, `job-${job.id}.json`))
          holdLock = false
        }
      }
    } else {
      try {
        writeStatus('rolling_back', { error: failure, backupDir, previousBuild })
        await runtime.stop(config)
        const expected = { ...installed.manifest.files }
        for (const name of applied) {
          if (name in job.bundle.release.manifest.files) expected[name] = job.bundle.release.manifest.files[name]
          else delete expected[name]
        }
        assertTree(config, expected)
        for (const name of [...plan.changed, ...plan.deleted]) {
          if (sha256(fs.readFileSync(fileAt(backupDir, name))) !== installed.manifest.files[name]) throw new Error('Backup integrity failure')
        }
        for (const name of applied) {
          const destination = fileAt(config.appDir, name)
          if (name in installed.manifest.files) replaceFile(destination, fs.readFileSync(fileAt(backupDir, name)))
          else fs.unlinkSync(destination)
        }
        if (mutated) {
          const failedBuild = path.join(config.appDir, '.next')
          if (fs.existsSync(failedBuild)) {
            if (fs.lstatSync(failedBuild).isSymbolicLink()) throw new Error('Unexpected build symlink')
            fs.renameSync(failedBuild, path.join(config.appDir, `.updater-failed-${job.id}`))
          }
          fs.renameSync(previousBuild, path.join(config.appDir, '.next'))
        }
        assertTree(config, installed.manifest.files)
        await runtime.restart(config)
        await runtime.health(config, previousBuildId)
        await runtime.finalize?.(config)
        atomicJson(path.join(config.stateDir, 'baseline.json'), installed)
        fs.renameSync(pending, path.join(config.stateDir, `job-${job.id}.json`))
        writeStatus('rolled_back', { error: failure, backupDir })
        holdLock = false
      } catch (rollbackError) {
        holdLock = true
        writeStatus('manual_recovery', { error: failure, recoveryError: message(rollbackError), backupDir, previousBuild })
      }
    }
    return true
  } finally {
    if (!holdLock) {
      const owner = path.join(lock, 'owner.json')
      if (fs.existsSync(owner)) fs.unlinkSync(owner)
      fs.rmdirSync(lock)
    }
  }
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Worker requires Linux')
  for (;;) {
    try {
      const config = readConfig()
      atomicJson(path.join(config.stateDir, 'heartbeat.json'), { pid: process.pid, at: new Date().toISOString() })
      await runOnce(config)
    } catch (error) {
      console.error(`Updater worker blocked: ${message(error)}`)
    }
    if (process.argv.includes('--once')) break
    await sleep(5000)
  }
}

// PM2 runs scripts through its own container (argv[1]); it exposes the real entry as pm_exec_path.
const entry = process.env.pm_exec_path || process.argv[1]
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main().catch(error => { console.error(message(error)); process.exitCode = 1 })
}
