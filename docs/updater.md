# Client-approved releases and updates

## Status and approval boundary

Installation is **disabled by default**. No GitHub release has been published and
no publisher signing key or updater configuration has been installed. Deploying
application code does not configure or enable updater installation. Only the
designated **super-admin** (an active `admin` with
`superAdmin: true` in `data/users.json`, shown with a badge on Team) can verify
and approve updates; other admins can view status only. A fresh install's
bootstrap admin is designated automatically; existing installs must run
`node scripts/designate-super-admin.mjs <admin-email>` as the app user from the
app directory (audited; one super-admin only; it cannot be demoted, deactivated
or deleted via UI/API). This does not grant SSH,
sudo, publishing, baseline-enrollment or updater-enablement rights.

Settings is grouped into General, Alerts, AI Copilot, Notifications and About.
About shows the package version separately from the publisher-signed installed
baseline, commit/date, durable job status, and worker availability. The super-admin can
check the latest GitHub release without installing. Failed/unconfigured checks
are errors, not "up to date." Other roles cannot use updater APIs.

**Validation limitation:** real product packaging, SHA-256/signature verification,
no-Git installation, the real app API, PM2 worker, production build and health
check, plus rollback after an injected build failure, were exercised in a
disposable x86_64 Ubuntu 20.04 WSL guest with a mocked release source. This does
not certify ARM64 production or the exact client host. Do not enable installation
until the isolated-target checklist below has passed on a matching target platform
and the client has separately approved enablement.

The VynDC reference required authentication; its private About implementation was
not accessed or copied.

## Publisher setup (no deployment)

Repository: `vynops/vynsap` (public). Public visibility and TLS do not establish
publisher identity. Every package uses an Ed25519-signed manifest. An operator
must obtain and pin the publisher public key **out of band**. Compromise of the
signing key is compromise of the application; there is no automatic trust-on-first-use.

Generate an Ed25519 key pair on a secure publisher machine, not a client server.
Keep the private PEM only in the GitHub environment secret
`VYNSAP_RELEASE_PRIVATE_KEY`, in the protected `release-publisher` environment.
Require publisher reviewers on that environment, protect release branches and
tags, and restrict workflow modification. Do not commit keys or put the private
key in application settings/configuration.

The manually dispatched `.github/workflows/release.yml`:

1. Checks out the selected commit, installs locked dependencies, tests and builds.
2. Packages only `src/`, `public/`, `scripts/`, known migration directories
   (`migrations/`, `prisma/`, `drizzle/`) and the explicit root build manifests.
   Runtime `data/`, environment files, dependencies, `.next/`, Git and editor files
   are excluded. Review application/public source for accidentally embedded secrets
   before publishing; packaging is not a secret scanner.
3. Signs product/version, full commit SHA, commit date, file SHA-256 values and the
   publisher's exact-baseline compatibility declaration.
4. Creates a GitHub release with `vynsap-release.json` (signed manifest plus
   base64 application files) and `vynsap-release.json.manifest.json` (signed
   per-file manifest). This workflow never installs or deploys.

Dispatch with a new `vX.Y.Z` tag, the previous release manifest's SHA-256 identity,
and a meaningful compatibility statement. Confirm that existing data, runtime
settings/secrets, persisted formats and the old code remain compatible. The
baseline identity is SHA-256 of `JSON.stringify(release.manifest)`, printed by
the package/enrollment CLI, **not** the SHA of the outer asset. The initial
release may have a blank compatible baseline; subsequent updates cannot.
Tags must be unique; the release date must be newer than the installed baseline.
The installed release tag is authoritative; changing `package.json` merely to
bump its version is intentionally blocked as a dependency-manifest change.

The package format is bounded to 48 MiB and 10,000 files, has no archive extraction,
and rejects invalid/traversal paths, Windows device names, symlinks, hard links and
case collisions. This is a source package; native modules are not transferred.

## Initial installation without Git

These are **manual operator instructions**, not authorization to execute them:

1. Download the release JSON and obtain the public PEM through the trusted channel.
2. Obtain the reviewed `scripts/updater/core.mjs` and `release.mjs` tools through
   that channel as well. Never execute an unverified script from an untrusted
   downloaded package to "verify" that same package.
3. On the isolated Linux target, with Node 20+ available, run:

   ```sh
   node /trusted/tools/release.mjs unpack /staging/vynsap-release.json /trusted/publisher.pem /new/app/path
   ```

   `core.mjs` must be beside `release.mjs`. The destination must not exist. This
   verifies the signature and every byte before creating application files.
   It does not install dependencies, configure secrets or start a service.
4. As the non-root application user, run `npm ci` in the new application, provision
   environment/runtime configuration independently, build with
   `VYNSAP_MONITOR_ENABLED=false npm run build`, then configure the approved PM2 app.
   Do not copy client data or credentials into the release package.
5. After setup and before any auto-update, enroll the exact signed baseline.
   Builds must not alter distributed source/build-manifest files. Generated
   `next-env.d.ts` and `.next/` are not baseline application files.

An existing Git checkout can also enroll, but every distributed file must match
the signed release exactly. Locally modified, missing or additional distributed
files block enrollment. Do not silently adopt a live directory's hashes as trust.
Existing customized installations require manual reconciliation and a matching
publisher-signed baseline before any automatic update is possible.

## Operator configuration (still disabled)

Keep the JSON config root-owned in a root-owned, non-group/world-writable directory
outside the application, for example `/etc/vynsap/updater.json`. Every ancestor
must satisfy that ownership/permission rule when enabled. Create a private state
directory outside the application, owned by the application user, mode `0700`, with enough disk
for the complete old build, changed-file backups and queued package.

```json
{
  "enabled": false,
  "repository": "vynops/vynsap",
  "appDir": "/opt/vynsap/app",
  "stateDir": "/var/lib/vynsap-updater",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<OUT-OF-BAND ED25519 PUBLIC KEY>\n-----END PUBLIC KEY-----\n",
  "processName": "vynsap",
  "healthUrl": "http://127.0.0.1:3080/api/updater/health"
}
```

Set `VYNSAP_UPDATER_CONFIG` to the absolute config path in the web and worker
environments. No setting or API enables installation. The app/config/state roots
cannot be symlink aliases; state and config must be outside the application.
The only supported process name is `vynsap`. The health URL must be a loopback
HTTP updater-health endpoint. Do not point test instances at a production PM2
daemon, port, data directory or updater state.

Enroll from the trusted tools with the config environment set:

```sh
node /trusted/tools/release.mjs enroll /staging/vynsap-release.json TRUST-BASELINE
```

This is an explicit operator trust operation, checks all current application
bytes and refuses to replace an existing baseline. Do not bypass mismatch errors.
State includes the signed baseline, approval-bearing jobs, status, lock ownership,
heartbeat, backups and recovery journals. Keep it private, backed up and on durable
local storage; it is not immutable compliance storage.

## Independent worker and per-install approval

After isolated validation and separate client approval, an operator may enable
the root-owned config. The worker must run as the same **non-root** application
user, on a single Linux host, with Node/npm and that user's PM2 on PATH. It needs
no sudo. Run it under a separate supervisor entry, for example:

```sh
pm2 start /trusted/tools/worker.mjs --name vynsap-updater --interpreter node
```

Keep reviewed `core.mjs` beside the worker, outside the mutable app. Supply its
config environment explicitly through the supervisor. Restarting `vynsap` must
not restart the worker. Saving PM2 configuration and starting/enabling either
process are operator deployment actions requiring approval.

For **every** installation, the super-admin must:

1. Run the read-only latest-release check in Settings > About.
2. Review commit/date, added/changed/deleted application paths and all blockers.
3. Tick approval and type `INSTALL vX.Y.Z`, then queue that exact release.

Verification creates only a short-lived, HTTP-only, signed browser receipt, not
an application/state write. It is actor/baseline/release-bound and expires in
10 minutes and is invalidated by any intervening installation attempt, including
one that rolls back. Approval requires same-origin POST, current super-admin authorization,
operator enablement and a recent independent-worker heartbeat. Approval downloads
again, revalidates and queues under an exclusive lock; a new release, actor,
baseline or source conflict invalidates it. A queued job expires after 15 minutes.
Queue/status are durable files, not request-bound background tasks.

The worker locks with atomic directory creation, rechecks approval/signatures/
compatibility/current bytes, verifies changed/deleted-file backups, stops only
the app, revalidates, saves the old `.next` build by same-filesystem rename,
applies only the approved application delta, runs `npm run build`, restarts,
verifies a single online PM2 instance, checks the expected build identity over
loopback, and saves PM2 state. It never runs dependency
installation or migrations. Only then does it advance the trusted baseline.
Configuration/enablement are checked again before applying and restarting.

Any distributed file modified locally, missing baseline file, untracked
distributed file, dependency/root build-manifest/script change, migration/schema
path, auth/bootstrap/updater-code change, missing compatibility declaration, bad
signature, failed GitHub check or unknown baseline blocks installation. Such
changes require a separate reviewed manual release. Updater self-update is
deliberately unsupported. Client `data/`, settings, secrets, environment and
non-distributed files are never packaged, backed up by this worker, or overwritten.
Back those up through the client's own data-backup process.

## Failure and manual recovery

The service is interrupted during apply/build. A normal failed build, restart
or health check triggers rollback only after stopping the app and proving that
the application still has the expected known bytes and that backups are intact.
Rollback restores changed/deleted files, removes added files, restores the old
build, restarts and health-checks the old build, then restores its baseline.
It does not reverse client-data writes; publisher-confirmed backward compatibility
is mandatory for that reason.

A timeout, ambiguous stop, unexpected application edit, corrupted backup, failed
rollback, process kill or machine crash must not lead to a blind retry. Locks are
never aged out or stolen automatically. `manual_recovery` retains the pending job
and lock. A crash may leave an intermediate status and lock instead; stale worker
heartbeat is **not** proof that a lock can be removed. Heartbeat is also stale
during long builds; inspect status and supervisor before drawing conclusions.

Operator recovery, with separate approval:

1. Prevent new approvals; disable config and stop the worker. Establish whether
   any npm/Next/PM2 child process or application is still running. Do not remove a
   lock while another operation may write.
2. Inspect status, lock owner, pending/archived approved job and backup journal.
   The journal records affected paths and the saved `.updater-build-<job-id>`
   directory. Failed builds are retained as `.updater-failed-<job-id>`.
3. Check signed baseline/package and backup hashes; resolve external edits
   manually. Restore only affected application files and the known old build,
   never copy an entire project or restore over client data/settings/secrets.
4. Verify old baseline bytes, restart and health-check as the application user.
   Fixing a corrupted baseline requires an explicit reviewed trust operation,
   never automatic hash enrollment.
5. Archive the job/evidence, set a reviewed terminal status, then remove only
   that job's lock once no process can still write. A subsequent installation
   requires a new read-only verification and explicit super-admin approval.

Backups, old/failed builds and archived jobs are retained without automatic
deletion. After successful recovery/installation and the agreed retention period,
an operator may remove exact reviewed job-specific paths. Monitor disk space.

## Required isolated Linux acceptance checklist

Do **not** enable on a client until these steps have real recorded results:

- Use a disposable Linux VM/container matching production Node/OS/PM2/native
  modules, with separate ports, PM2 home, fixture credentials, data and state.
- Publish/download actual signed baseline and target GitHub release assets.
  Bootstrap without Git, install locked dependencies, enroll and run the real app.
- Confirm About and role checks, disabled install, read-only verification,
  admin/release-bound approval, and added/changed/deleted-file reporting.
- Install an allowed application-only delta through the independent worker;
  observe stop/build/restart/build-identity health, committed baseline and
  preserved fixture data/settings/secrets. Close the browser while it runs.
- Exercise missing baseline, untrusted key, tampered bytes, local/unknown-file
  conflicts, dependency/migration/protected paths, missing compatibility,
  stale approval, unavailable GitHub, stale heartbeat and concurrent approvals.
- Force actual build failure, restart failure and unhealthy target. Verify
  safe rollback of additions/changes/deletions and the prior `.next` build.
- Kill worker during backup/apply/build and simulate reboot. Verify durable
  evidence, retained lock, no automatic retry and approved manual recovery.
- Force backup corruption/external source mutation and verify rollback refuses
  unsafe overwrites. Test insufficient space and command timeouts.

Use `npm run test:updater` for focused packaging and fixture-worker regression
tests, followed by typecheck and production build. After building, run
`npm run test:updater:http` for real HTTP role/origin, disabled-state, explicit
failure and health-route checks against a temporary-data local Next server.
The optional `-- --serve` holds that fixture for browser checks and prints a
loopback-only fixture-session URL and stop URL. Never deploy this test runner
as a service or expose its fixture-session endpoint beyond loopback. These
checks complement, not replace, the isolated-target acceptance above.

Limitations: a complete source-tree installation is required (Next standalone
and edge deployments are unsupported), one local JSON-store instance,
cooperative filesystem lock (not a
distributed lock), public GitHub releases only, latest stable release only,
no automatic key rotation/revocation or anti-replay ledger beyond the installed
baseline, no arbitrary dependency/schema upgrades, no data snapshots, no atomic
zero-downtime switchover, no ERP/integration readiness proof from HTTP health,
and no protection from malicious signed code or a compromised local service
account. The publisher must review semantic migrations embedded in otherwise
ordinary source changes; filename policy cannot establish semantic compatibility.
