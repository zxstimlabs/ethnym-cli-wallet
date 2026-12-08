import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { RELEASE_BUILD, VERSION } from '../version'
import { agentRequest } from './agent/client'
import { WalletError } from './errors'
import { addLog } from './logs'
import { envWithoutSecrets } from './password'
import { report } from './progress'
import { assertOnline, loadSettings } from './settings-store'
import { readDoc, writeDoc } from './store'

// Updating ethnym: the latest GitHub release, checked the way install/cli.sh
// checks it (the release's SHA256SUMS, and its build provenance when the GitHub
// CLI is logged in), run once to see that it starts, then moved over this
// binary in one step. And the notice that a newer release is out, from a check
// that runs at most once a day, in the background.

export const REPO = 'zxstimlabs/ethnym-cli-wallet'
const WORKFLOW = `${REPO}/.github/workflows/release.yml`
// github.com itself, as install/cli.sh uses it: api.github.com allows 60
// anonymous requests an hour per IP, which a shared IP (an office, a carrier's
// NAT) runs out of.
const RELEASES = `https://github.com/${REPO}/releases`
const DAY = 24 * 60 * 60 * 1000

/** How npm installs update. */
export const NPM_UPDATE = 'npm i -g @ethnym/cli@latest'

export type Release = {
  tag: string
  version: string
  /** Where its files download from: <files>/<name>. */
  files: string
}

export type Provenance = 'verified' | 'not-checked'

// ── Where releases come from, and the provenance check: tests use their own ──

let releases = RELEASES

/** For tests: a stand-in for github.com/<repo>/releases. null puts GitHub back. */
export function setReleaseSource(url: string | null): void {
  releases = url ?? RELEASES
}

/**
 * The first GitHub CLI whose `gh attestation verify` takes --source-ref. An
 * older one refuses the flag, which looked just like a download that failed
 * the check: a false tamper warning. install/cli.sh and cli.ps1 check it too.
 */
export const GH_MIN_VERSION = '2.68.0'

/**
 * 'verified'; 'unavailable' without a logged-in GitHub CLI; or the version of
 * one too old to check (below GH_MIN_VERSION). Throws when the check fails.
 */
export type ProvenanceResult = 'verified' | 'unavailable' | { ghTooOld: string }

export type ProvenanceCheck = (file: string, tag: string) => Promise<ProvenanceResult>

let provenanceCheck: ProvenanceCheck = ghAttestation

/** For tests: a stand-in for `gh attestation verify`. null puts gh back. */
export function setProvenanceCheck(check: ProvenanceCheck | null): void {
  provenanceCheck = check ?? ghAttestation
}

// ── Releases ─────────────────────────────────────────────────────────────────

/** Seconds to wait for an answer, and for the next bytes of a download. */
const WAIT_MS = 30_000

type Got = { response: Response; abort: () => void }

/** A request that waits WAIT_MS for an answer. Its body has no time limit: readBody() stops a download that stalls. */
async function get(url: string, redirect: 'follow' | 'manual' = 'follow'): Promise<Got> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WAIT_MS)
  let response: Response
  try {
    response = await fetch(url, { headers: { 'User-Agent': 'ethnym-cli' }, redirect, signal: controller.signal })
  } catch {
    throw new WalletError('UPDATE_FAILED', `Couldn't reach ${new URL(url).host}`, { retryable: true, hint: 'Check the connection and try again.' })
  } finally {
    clearTimeout(timer)
  }
  const got = { response, abort: () => controller.abort() }
  if (response.status === 404 || (redirect === 'manual' && response.status >= 300 && response.status < 400)) return got
  if (!response.ok) {
    throw new WalletError('UPDATE_FAILED', `${new URL(url).host} answered ${response.status} for ${url}`, {
      retryable: response.status >= 500 || response.status === 429,
      hint: 'Try again later.',
    })
  }
  return got
}

/**
 * Reads a download, saying how far along it is, and gives up when no bytes
 * come for WAIT_MS: a slow connection is fine, a stalled one isn't.
 */
async function readBody({ response, abort }: Got, name: string): Promise<Uint8Array> {
  const total = Number(response.headers.get('content-length')) || 0
  const chunks: Uint8Array[] = []
  let received = 0
  let shown = 0
  let stalled = false
  let timer = setTimeout(() => ((stalled = true), abort()), WAIT_MS)
  try {
    // A fetch body streams bytes, but its type leaves the chunks as any.
    const body: ReadableStream<Uint8Array> = response.body!
    const reader = body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      received += value.length
      clearTimeout(timer)
      timer = setTimeout(() => ((stalled = true), abort()), WAIT_MS)
      if (total > 1_000_000 && received - shown >= total / 100) {
        shown = received
        report(`Downloading ${name}: ${(received / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB…`)
      }
    }
  } catch {
    stalled = true
  } finally {
    clearTimeout(timer)
  }
  if (stalled) throw new WalletError('UPDATE_FAILED', `The download of ${name} stopped`, { retryable: true, hint: 'Nothing was changed. Check the connection and try again.' })
  return new Uint8Array(Buffer.concat(chunks))
}

/**
 * The latest published release (drafts and betas aren't), or null when none is
 * published yet. From where github.com redirects <repo>/releases/latest: to
 * the release's tag, or, with none published, to the list.
 */
export async function latestRelease(): Promise<Release | null> {
  report('Asking GitHub for the latest release…')
  const { response } = await get(`${releases}/latest`, 'manual')
  const location = response.headers.get('location') ?? ''
  const tag = /\/releases\/tag\/([^/?#]+)$/.exec(location)?.[1]
  if (!tag) {
    if (response.status === 404 || /\/releases\/?$/.test(location)) return null
    throw new WalletError('UPDATE_FAILED', "GitHub's answer about the latest release didn't make sense", { retryable: true })
  }
  const name = decodeURIComponent(tag)
  if (!/^v\d+\.\d+\.\d+/.test(name)) throw new WalletError('UPDATE_FAILED', `The latest release's tag, ${name}, isn't a version`)
  return { tag: name, version: name.slice(1), files: `${releases}/download/${tag}` }
}

/** Whether `version` comes after this ethnym's (a release after a beta of it does). */
export function isNewer(version: string, than: string = VERSION): boolean {
  return Bun.semver.order(version, than) === 1
}

/** The release file for this machine, picked as install/cli.sh picks it. */
export function platformAsset(): string {
  if (process.platform === 'win32') return 'ethnym-windows-x64.exe'
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new WalletError('UPDATE_FAILED', `There's no ethnym build for ${process.platform}`, { hint: `See https://github.com/${REPO}/releases` })
  }
  let arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  // An Intel build running under Rosetta on Apple silicon moves to the native one.
  if (process.platform === 'darwin' && arch === 'x64') {
    const translated = Bun.spawnSync(['sysctl', '-n', 'sysctl.proc_translated'], { stderr: 'ignore' }).stdout.toString().trim()
    if (translated === '1') arch = 'arm64'
  }
  return `ethnym-${process.platform}-${arch}`
}

export type Install = { kind: 'binary'; path: string } | { kind: 'npm'; path: string } | { kind: 'source' }

/**
 * How this ethnym was installed, which says how it updates: itself, with npm,
 * or not at all (run from source, or a dev build: see RELEASE_BUILD).
 */
export function currentInstall(execPath: string = process.execPath, release: boolean = RELEASE_BUILD): Install {
  const name = basename(execPath).replace(/\.exe$/i, '').toLowerCase()
  if (name === 'bun' || name === 'node' || !release) return { kind: 'source' }
  let path = execPath
  try {
    // Through a symlink to the file itself, which is what gets replaced.
    path = realpathSync(execPath)
  } catch {}
  return path.split(/[\\/]/).includes('node_modules') ? { kind: 'npm', path } : { kind: 'binary', path }
}

// ── Checking and updating, for the CLI, the app and the menus ───────────────

export type UpdateCheck = { current: string; latest: Release | null; newer: boolean; install: Install }

/**
 * Asks GitHub for the latest release, and remembers the answer for the notice.
 * Refused in offline mode. Works with a database from a newer ethnym, which
 * updating is the fix for.
 */
export async function checkForUpdate(): Promise<UpdateCheck> {
  try {
    await assertOnline()
  } catch (error) {
    if ((error as WalletError).code !== 'DATABASE_TOO_NEW') throw error
  }
  const latest = await latestRelease()
  try {
    rememberCheck(latest?.version ?? null)
  } catch {}
  return { current: VERSION, latest, newer: latest !== null && isNewer(latest.version), install: currentInstall() }
}

/**
 * Installs a release over this binary. npm installs update with npm, and ethnym
 * run from source with git, so those are refused with how. `agentRunning`: an
 * ethnym agent started before keeps running the old version until it stops.
 */
export async function applyUpdate(check: UpdateCheck): Promise<Installed & { agentRunning: boolean }> {
  if (!check.latest || !check.newer) throw new WalletError('UPDATE_FAILED', `ethnym ${VERSION} is the latest release`)
  if (check.install.kind === 'npm') throw new WalletError('UPDATE_FAILED', 'This ethnym was installed with npm, so npm updates it', { hint: `Run \`${NPM_UPDATE}\`.` })
  if (check.install.kind === 'source') throw new WalletError('UPDATE_FAILED', 'This is a dev build of ethnym', { hint: 'Pull and rebuild it, or install a release.' })
  const installed = await installUpdate(check.latest, { target: check.install.path })
  try {
    rememberCheck(installed.to)
  } catch {}
  await addLog({ action: 'update', text: `Updated ethnym from ${installed.from} to ${installed.to} (provenance ${installed.provenance === 'verified' ? 'verified' : 'not checked'})` })
  const agentRunning = (await agentRequest({ type: 'status' }).catch(() => undefined)) !== undefined
  return { ...installed, agentRunning }
}

// ── Installing ───────────────────────────────────────────────────────────────

export type Installed = {
  from: string
  to: string
  path: string
  provenance: Provenance
  /** Why the provenance wasn't checked, as a sentence for people; null when it was. */
  provenanceNote: string | null
}

/**
 * Downloads the release's build for this machine and replaces `target` with
 * it, after checking it against the release's SHA256SUMS, checking its build
 * provenance (required when `strict`, as with ETHNYM_VERIFY=strict), and
 * running it once. Any failure leaves `target` as it was.
 */
export async function installUpdate(
  release: Release,
  { target, strict = process.env.ETHNYM_VERIFY === 'strict' }: { target: string; strict?: boolean },
): Promise<Installed> {
  const asset = platformAsset()
  report(`Downloading ${asset} (${release.tag})…`)
  const [bytes, sums] = await Promise.all([
    get(`${release.files}/${asset}`).then(download(release, asset, `has no build for this machine (${asset})`)),
    get(`${release.files}/SHA256SUMS`)
      .then(download(release, 'SHA256SUMS', "has no SHA256SUMS, so its download can't be checked"))
      .then((b) => new TextDecoder().decode(b)),
  ])
  const expected = sums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === asset || name === `*${asset}`)?.[0]
    ?.toLowerCase()
  if (!expected) throw new WalletError('UPDATE_FAILED', `SHA256SUMS has no line for ${asset}`, { hint: 'Nothing was changed.' })
  const actual = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new WalletError('UPDATE_FAILED', `The download doesn't match SHA256SUMS: expected ${expected}, got ${actual}`, {
      hint: 'Nothing was changed. Try again; if it happens again, report it.',
    })
  }

  // Next to the binary, so moving it into place is one rename on the same disk.
  const temp = join(dirname(target), `.ethnym-update-${process.pid}${process.platform === 'win32' ? '.exe' : ''}`)
  try {
    await writeFile(temp, bytes, { mode: 0o755 })
  } catch (error) {
    throw cantReplace(dirname(target), error)
  }
  try {
    const { provenance, note } = await checkProvenance(temp, release.tag, strict)
    await checkItRuns(temp, release.version)
    await swapIn(temp, target)
    return { from: VERSION, to: release.version, path: target, provenance, provenanceNote: note }
  } finally {
    await rm(temp, { force: true })
  }
}

const download = (release: Release, name: string, missing: string) => async (got: Got) => {
  if (got.response.status === 404) throw new WalletError('UPDATE_FAILED', `${release.tag} ${missing}`, { hint: `Nothing was changed. See ${RELEASES}` })
  return readBody(got, name)
}

async function checkProvenance(file: string, tag: string, strict: boolean): Promise<{ provenance: Provenance; note: string | null }> {
  const result = await provenanceCheck(file, tag)
  if (result === 'verified') return { provenance: 'verified', note: null }
  if (result !== 'unavailable') {
    if (strict) {
      throw new WalletError('UPDATE_FAILED', `ETHNYM_VERIFY=strict needs GitHub CLI ${GH_MIN_VERSION} or later to check the build provenance, and this one is ${result.ghTooOld}`, {
        hint: 'Update gh, or update without ETHNYM_VERIFY=strict. Nothing was changed.',
      })
    }
    return {
      provenance: 'not-checked',
      note: `Provenance not checked: the GitHub CLI here (gh ${result.ghTooOld}) is too old to check the build provenance, so that check was skipped. Update gh to ${GH_MIN_VERSION} or later to check it.`,
    }
  }
  if (strict) {
    throw new WalletError('UPDATE_FAILED', 'ETHNYM_VERIFY=strict needs the GitHub CLI (gh), logged in, to check the build provenance', {
      hint: 'Install gh and run `gh auth login`, or update without ETHNYM_VERIFY=strict. Nothing was changed.',
    })
  }
  return { provenance: 'not-checked', note: 'Provenance not checked: install the GitHub CLI (gh) and log in to check it.' }
}

/** Whether a gh version ("2.64.0") is below GH_MIN_VERSION. */
export function ghTooOld(version: string): boolean {
  const have = version.split('.').map(Number)
  const need = GH_MIN_VERSION.split('.').map(Number)
  for (let i = 0; i < need.length; i++) {
    const a = have[i] ?? 0
    const b = need[i] ?? 0
    if (a !== b) return a < b
  }
  return false
}

/** The version `gh --version` reports ("2.64.0"), or undefined when it doesn't say (a dev build of gh). */
async function ghVersion(gh: string): Promise<string | undefined> {
  const proc = Bun.spawn([gh, '--version'], { stdout: 'pipe', stderr: 'ignore' })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return /gh version (\d+\.\d+\.\d+)/.exec(text)?.[1]
}

/** `gh attestation verify`, as install/cli.sh runs it: built by the release workflow, from this tag, on GitHub's runners. */
async function ghAttestation(file: string, tag: string): Promise<ProvenanceResult> {
  const gh = Bun.which('gh')
  if (!gh || (await Bun.spawn([gh, 'auth', 'status'], { stdout: 'ignore', stderr: 'ignore' }).exited) !== 0) return 'unavailable'
  // A version it doesn't report is tried: if it can't check, that fails safe.
  const version = await ghVersion(gh)
  if (version && ghTooOld(version)) return { ghTooOld: version }
  report('Checking its build provenance with the GitHub CLI…')
  const verify = Bun.spawn(
    [gh, 'attestation', 'verify', file, '--repo', REPO, '--signer-workflow', WORKFLOW, '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners'],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  if ((await verify.exited) !== 0) {
    throw new WalletError('UPDATE_FAILED', `The build provenance didn't check out: the download may not come from ${REPO}'s release workflow`, {
      hint: 'Nothing was changed.',
    })
  }
  return 'verified'
}

/**
 * Runs the new binary once (`--version`), so a download that can't start never
 * replaces a working ethnym. With an empty home of its own: it must not open,
 * and so upgrade, this device's database before it's the ethnym in use.
 */
async function checkItRuns(file: string, version: string): Promise<void> {
  report('Checking that it starts…')
  const home = await mkdtemp(join(tmpdir(), 'ethnym-update-'))
  try {
    const run = Bun.spawn([file, '--version'], {
      env: { ...envWithoutSecrets(), ETHNYM_HOME: home, ETHNYM_NO_UPDATE_CHECK: '1' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const timer = setTimeout(() => run.kill(), 30_000)
    const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited])
    clearTimeout(timer)
    if (code !== 0 || !out.includes(version)) {
      throw new WalletError('UPDATE_FAILED', `The new ethnym didn't start properly (it printed ${JSON.stringify(out.trim().slice(0, 80))})`, {
        hint: 'Nothing was changed.',
      })
    }
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw new WalletError('UPDATE_FAILED', `The new ethnym didn't start: ${error instanceof Error ? error.message : String(error)}`, { hint: 'Nothing was changed.' })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** Moves the new binary over the old in one step, so a running ethnym is never half-replaced. */
async function swapIn(temp: string, target: string): Promise<void> {
  try {
    if (process.platform === 'win32') {
      // Windows can't replace a running .exe, but it can rename it; the next run deletes it.
      const old = `${target}.old`
      await rm(old, { force: true })
      await rename(target, old)
      try {
        await rename(temp, target)
      } catch (error) {
        await rename(old, target)
        throw error
      }
    } else {
      await rename(temp, target)
    }
  } catch (error) {
    throw cantReplace(dirname(target), error)
  }
}

function cantReplace(dir: string, error: unknown): WalletError {
  if (error instanceof WalletError) return error
  const code = (error as { code?: string }).code
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new WalletError('UPDATE_FAILED', `ethnym can't write to ${dir}`, {
      hint: 'Nothing was changed. Install it again with the installer (to ~/.ethnym/bin), or update with the permissions that folder needs.',
    })
  }
  return new WalletError('UPDATE_FAILED', `Couldn't replace ethnym in ${dir}: ${error instanceof Error ? error.message : String(error)}`, { hint: 'Nothing was changed.' })
}

// ── The daily check and the notice ───────────────────────────────────────────

type LastCheck = { checkedAt: number; latest: string | null }

/** Remembers what a check found, for the notice. */
export function rememberCheck(latest: string | null): void {
  writeDoc('update-check', { checkedAt: Date.now(), latest } satisfies LastCheck)
}

/** The newer release the last check found, if any. Never throws: a database it can't open isn't the notice's business. */
export function availableUpdate(): string | undefined {
  try {
    const latest = readDoc<LastCheck | null>('update-check', null)?.latest
    return latest && isNewer(latest) ? latest : undefined
  } catch {
    return undefined
  }
}

/** How to update this install, for messages. */
export function updateCommand(): string {
  return currentInstall().kind === 'npm' ? NPM_UPDATE : 'ethnym update'
}

/** "ethnym 0.3.0 is out (this is 0.2.0). Update with `ethnym update`.", when the last check found one. */
export function updateNotice(): string | undefined {
  const latest = availableUpdate()
  return latest ? `ethnym ${latest} is out (this is ${VERSION}). Update with \`${updateCommand()}\`.` : undefined
}

/**
 * Whether the daily check runs: not turned off (`ethnym settings update-check
 * off`, or ETHNYM_NO_UPDATE_CHECK), not in offline mode, not in CI, and not
 * in a dev build.
 */
export async function updateChecksOn(): Promise<boolean> {
  if (process.env.ETHNYM_NO_UPDATE_CHECK || process.env.CI) return false
  if (currentInstall().kind === 'source') return false
  const settings = await loadSettings()
  return settings.updateCheck !== false && !settings.offlineMode
}

/**
 * Starts the daily check when one is due, in a process of its own that outlives
 * this one, so nothing waits for GitHub; what it finds shows from the next run.
 * Never throws.
 */
export async function checkInBackground(): Promise<void> {
  try {
    if (!(await updateChecksOn())) return
    const last = readDoc<LastCheck | null>('update-check', null)
    if (last && Date.now() - last.checkedAt < DAY) return
    // Noted first, so commands run at the same moment don't each start one.
    writeDoc('update-check', { checkedAt: Date.now(), latest: last?.latest ?? null } satisfies LastCheck)
    spawn(process.execPath, [], { detached: true, stdio: 'ignore', env: { ...envWithoutSecrets(), ETHNYM_UPDATE_CHECK_ONLY: '1' } }).unref()
  } catch {}
}

/** What the background process does: asks GitHub, and remembers the answer. */
export async function runBackgroundCheck(): Promise<void> {
  try {
    rememberCheck((await latestRelease())?.version ?? null)
  } catch {}
}
