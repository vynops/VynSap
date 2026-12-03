import fs from 'node:fs'
import path from 'node:path'
import { makeBundle, validateBundle, inventory, sha256, manifestId, atomicJson, readJson, readConfig } from './core.mjs'

const [action, ...args] = process.argv.slice(2)
try {
  if (action === 'pack') {
    const [root, output, version, commit, date, compatibleBaseline, statement] = args
    if (!root || !output || !version || !commit || !date || !process.env.VYNSAP_RELEASE_PRIVATE_KEY) {
      throw new Error('pack ROOT OUTPUT VERSION COMMIT ISO_DATE BASELINE_SHA256[,SHA256...] COMPATIBILITY_STATEMENT; signing key required in VYNSAP_RELEASE_PRIVATE_KEY')
    }
    const bundle = makeBundle(path.resolve(root), { version, commit, date,
      dataCompatibility: { confirmed: Boolean(compatibleBaseline && statement),
        compatibleBaselines: compatibleBaseline ? compatibleBaseline.split(',').filter(Boolean) : [], statement: statement ?? '' } },
    process.env.VYNSAP_RELEASE_PRIVATE_KEY)
    fs.writeFileSync(output, JSON.stringify(bundle), { flag: 'wx', mode: 0o600 })
    fs.writeFileSync(`${output}.manifest.json`, JSON.stringify(bundle.release, null, 2), { flag: 'wx', mode: 0o600 })
    console.log(`Packaged ${version}; manifest SHA-256 ${manifestId(bundle.release)}`)
  } else if (action === 'unpack') {
    const [packageFile, keyFile, destination] = args
    const bundle = validateBundle(readJson(packageFile), fs.readFileSync(keyFile, 'utf8'))
    const root = path.resolve(destination)
    if (fs.existsSync(root)) throw new Error('Initial installation requires a new, empty destination')
    fs.mkdirSync(root, { mode: 0o700 })
    for (const [name, encoded] of Object.entries(bundle.files)) {
      const file = path.join(root, ...name.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, Buffer.from(encoded, 'base64'), { flag: 'wx', mode: 0o600 })
    }
    console.log('Verified application files unpacked. Dependencies, baseline enrollment and service setup are operator steps; no service was started.')
  } else if (action === 'enroll') {
    if (args[1] !== 'TRUST-BASELINE') throw new Error('enroll PACKAGE TRUST-BASELINE requires explicit operator approval')
    const config = readConfig()
    const bundle = validateBundle(readJson(args[0]), config.publicKey)
    const actual = inventory(config.appDir)
    const expected = bundle.release.manifest.files
    if (Object.keys(actual).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([name, hash]) => !actual[name] || sha256(actual[name]) !== hash)) {
      throw new Error('Installed files do not exactly match the publisher-signed baseline; resolve differences manually')
    }
    const baseline = path.join(config.stateDir, 'baseline.json')
    if (fs.existsSync(baseline)) throw new Error('Baseline already enrolled; replacing trust requires manual recovery')
    atomicJson(baseline, bundle.release)
    console.log(`Trusted baseline enrolled: ${manifestId(bundle.release)}`)
  } else {
    throw new Error('Expected pack, unpack or enroll')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Release operation failed')
  process.exitCode = 1
}
