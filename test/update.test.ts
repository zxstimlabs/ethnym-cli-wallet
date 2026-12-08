import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'incur'
import { loadLogs } from '../src/lib/logs'
import { setLogs, setOfflineMode, setUpdateCheck } from '../src/lib/settings-store'
import { ethnymHome } from '../src/lib/store'
import {
  applyUpdate,
  availableUpdate,
  checkForUpdate,
  currentInstall,
  ghTooOld,
  installUpdate,
  isNewer,
  latestRelease,
  platformAsset,
  setProvenanceCheck,
  setReleaseSource,
  updateChecksOn,
  updateNotice,
} from '../src/lib/update'
import { VERSION } from '../src/version'
import { runCli, useTempHome } from './helpers'
import { stringContaining } from './matchers'

const home = useTempHome()
const unix = process.platform !== 'win32'

// A stand-in for github.com/<repo>/releases: /latest redirects to the latest
// tag (or to the list, with none), and the release's files download from /download/<tag>/.
const release = { status: 302, tag: 'v9.9.9', binary: '', sums: undefined as string | undefined, missing: [] as string[] }
const server: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  fetch(request): Response {
    const { pathname } = new URL(request.url)
    const base: string = `http://localhost:${server.port}/releases`
    if (pathname === '/releases/latest') {
      if (release.status === 404) return Response.redirect(base, 302)
      if (release.status !== 302) return new Response('slow down', { status: release.status })
      return Response.redirect(`${base}/tag/${release.tag}`, 302)
    }
    const file = /^\/releases\/download\/([^/]+)\/(.+)$/.exec(pathname)
    if (file?.[1] === release.tag && !release.missing.includes(file[2]!)) {
      if (file[2] === platformAsset()) return new Response(release.binary)
      if (file[2] === 'SHA256SUMS') return new Response(release.sums ?? `${sha256(release.binary)}  ${platformAsset()}\n`)
    }
    return new Response('not found', { status: 404 })
  },
})
afterAll(() => server.stop(true))

const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
const script = (body: string) => `#!/bin/sh\n${body}\n`

let checked: string[]
beforeEach(() => {
  release.status = 302
  release.tag = 'v9.9.9'
  release.missing = []
  release.binary = script('echo 9.9.9')
  release.sums = undefined
  checked = []
  setReleaseSource(`http://localhost:${server.port}/releases`)
  setProvenanceCheck(async (file) => {
    checked.push(file)
    return 'unavailable'
  })
})
afterEach(() => {
  setReleaseSource(null)
  setProvenanceCheck(null)
})

/** An installed ethnym to update: a script printing an old version, in a folder of its own. */
function installedBinary(): string {
  const dir = join(home.path(), '..', 'bin')
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'ethnym')
  writeFileSync(target, script('echo 0.0.1'))
  chmodSync(target, 0o755)
  return target
}

describe('versions and installs', () => {
  test('compares versions, betas before their release', () => {
    expect(isNewer('9.9.9')).toBe(true)
    expect(isNewer(VERSION)).toBe(false)
    expect(isNewer('0.2.0', '0.2.0-beta.7')).toBe(true)
    expect(isNewer('0.2.0-beta.7', '0.2.0')).toBe(false)
    expect(isNewer('0.10.0', '0.9.1')).toBe(true)
  })

  test('tells a release binary from npm and from source', () => {
    expect(currentInstall('/Users/me/.bun/bin/bun', true)).toEqual({ kind: 'source' })
    expect(currentInstall('/usr/lib/node_modules/@ethnym/cli-linux-x64/bin/ethnym', true)).toMatchObject({ kind: 'npm' })
    expect(currentInstall('/Users/me/.ethnym/bin/ethnym', true)).toEqual({ kind: 'binary', path: '/Users/me/.ethnym/bin/ethnym' })
  })

  test('a dev build (`bun run build`) updates like source: it never turns itself into a release', () => {
    expect(currentInstall('/Users/me/dev/ethnym-cli/dist/ethnym', false)).toEqual({ kind: 'source' })
    expect(currentInstall('/Users/me/dev/ethnym-cli/dist/ethnym')).toEqual({ kind: 'source' })
  })

  test("a dev build keeps its data in ~/.ethnym-dev, apart from an installed ethnym's", () => {
    const testHome = process.env.ETHNYM_HOME
    try {
      delete process.env.ETHNYM_HOME
      expect(ethnymHome()).toBe(join(homedir(), '.ethnym-dev'))
    } finally {
      process.env.ETHNYM_HOME = testHome
    }
    expect(ethnymHome()).toBe(testHome!)
  })

  test('picks the build for this machine, as the installer does', () => {
    expect(platformAsset()).toMatch(/^ethnym-(darwin|linux)-(arm64|x64)$|^ethnym-windows-x64\.exe$/)
  })
})

describe('checking', () => {
  test('finds a newer release and remembers it for the notice', async () => {
    expect(await latestRelease()).toEqual({ tag: 'v9.9.9', version: '9.9.9', files: `http://localhost:${server.port}/releases/download/v9.9.9` })
    const check = await checkForUpdate()
    expect(check).toMatchObject({ current: VERSION, newer: true, latest: { version: '9.9.9' } })
    expect(availableUpdate()).toBe('9.9.9')
    expect(updateNotice()).toBe(`ethnym 9.9.9 is out (this is ${VERSION}). Update with \`ethnym update\`.`)
  })

  test('no release yet, or the same version: nothing to do, no notice', async () => {
    release.status = 404
    expect(await checkForUpdate()).toMatchObject({ latest: null, newer: false })
    release.status = 302
    release.tag = `v${VERSION}`
    expect(await checkForUpdate()).toMatchObject({ newer: false })
    expect(updateNotice()).toBeUndefined()
  })

  test('offline mode refuses to check; GitHub errors are coded', async () => {
    await setOfflineMode(true)
    await expect(checkForUpdate()).rejects.toMatchObject({ code: 'OFFLINE' })
    await setOfflineMode(false)
    release.status = 503
    await expect(checkForUpdate()).rejects.toMatchObject({ code: 'UPDATE_FAILED', retryable: true })
  })

  test('the daily check is off from source, with ETHNYM_NO_UPDATE_CHECK, in offline mode, or when turned off', async () => {
    // `bun test` runs from source.
    expect(await updateChecksOn()).toBe(false)
    await setUpdateCheck(false)
    const { data } = await runCli(['settings', 'show'], z.object({ updateCheck: z.unknown() }))
    expect(data.updateCheck).toBe(false)
  })
})

test('gh below 2.68.0, the first whose attestation verify takes --source-ref, is too old', () => {
  expect(['2.64.0', '2.67.9', '1.99.0'].map(ghTooOld)).toEqual([true, true, true])
  expect(['2.68.0', '2.68.1', '2.105.0', '3.0.0'].map(ghTooOld)).toEqual([false, false, false, false])
})

describe.skipIf(!unix)('installing', () => {
  test('checks the download, runs it, and swaps it in', async () => {
    const target = installedBinary()
    const check = await checkForUpdate()
    const done = await installUpdate(check.latest!, { target })
    expect(done).toEqual({
      from: VERSION,
      to: '9.9.9',
      path: target,
      provenance: 'not-checked',
      provenanceNote: 'Provenance not checked: install the GitHub CLI (gh) and log in to check it.',
    })
    expect(readFileSync(target, 'utf8')).toBe(release.binary)
    expect(statSync(target).mode & 0o777).toBe(0o755)
    expect(checked).toHaveLength(1)
    expect(readdirSync(join(target, '..'))).toEqual(['ethnym'])
  })

  test('a release without a build for this machine, or without SHA256SUMS, changes nothing', async () => {
    const target = installedBinary()
    release.missing = [platformAsset()]
    await expect(installUpdate((await checkForUpdate()).latest!, { target })).rejects.toMatchObject({ message: `v9.9.9 has no build for this machine (${platformAsset()})` })
    release.missing = ['SHA256SUMS']
    await expect(installUpdate((await checkForUpdate()).latest!, { target })).rejects.toMatchObject({ message: stringContaining('has no SHA256SUMS') })
    expect(readFileSync(target, 'utf8')).toBe(script('echo 0.0.1'))
    expect(readdirSync(join(target, '..'))).toEqual(['ethnym'])
  })

  test("a download that doesn't match SHA256SUMS changes nothing", async () => {
    const target = installedBinary()
    release.sums = `${'0'.repeat(64)}  ${platformAsset()}\n`
    const check = await checkForUpdate()
    await expect(installUpdate(check.latest!, { target })).rejects.toMatchObject({ code: 'UPDATE_FAILED', message: stringContaining("doesn't match SHA256SUMS") })
    expect(readFileSync(target, 'utf8')).toBe(script('echo 0.0.1'))
    expect(readdirSync(join(target, '..'))).toEqual(['ethnym'])
  })

  test('provenance: a failed check, or none under strict, changes nothing', async () => {
    const target = installedBinary()
    const check = await checkForUpdate()
    await expect(installUpdate(check.latest!, { target, strict: true })).rejects.toMatchObject({ code: 'UPDATE_FAILED', message: stringContaining('ETHNYM_VERIFY=strict') })
    setProvenanceCheck(async () => {
      throw new Error('not from the release workflow')
    })
    await expect(installUpdate(check.latest!, { target })).rejects.toThrow('not from the release workflow')
    expect(readFileSync(target, 'utf8')).toBe(script('echo 0.0.1'))
    setProvenanceCheck(async () => 'verified')
    expect(await installUpdate(check.latest!, { target, strict: true })).toMatchObject({ provenance: 'verified', provenanceNote: null })
  })

  test('a GitHub CLI too old to check is skipped with a note, not taken for a failed check', async () => {
    const target = installedBinary()
    const check = await checkForUpdate()
    setProvenanceCheck(async () => ({ ghTooOld: '2.64.0' }))
    const done = await installUpdate(check.latest!, { target })
    expect(done.provenance).toBe('not-checked')
    expect(done.provenanceNote).toBe(
      'Provenance not checked: the GitHub CLI here (gh 2.64.0) is too old to check the build provenance, so that check was skipped. Update gh to 2.68.0 or later to check it.',
    )
    expect(readFileSync(target, 'utf8')).toBe(release.binary)
    // Strict still refuses: it asked for the check.
    await expect(installUpdate(check.latest!, { target: installedBinary(), strict: true })).rejects.toMatchObject({
      code: 'UPDATE_FAILED',
      message: 'ETHNYM_VERIFY=strict needs GitHub CLI 2.68.0 or later to check the build provenance, and this one is 2.64.0',
    })
  })

  test("a build that doesn't start, or says another version, changes nothing", async () => {
    const target = installedBinary()
    release.binary = script('exit 3')
    await expect(installUpdate((await checkForUpdate()).latest!, { target })).rejects.toMatchObject({ code: 'UPDATE_FAILED', message: stringContaining("didn't start") })
    release.binary = script('echo 1.2.3')
    await expect(installUpdate((await checkForUpdate()).latest!, { target })).rejects.toMatchObject({ code: 'UPDATE_FAILED' })
    expect(readFileSync(target, 'utf8')).toBe(script('echo 0.0.1'))
  })

  test("the trial run never sees this device's home", async () => {
    const target = installedBinary()
    const seen = join(home.path(), '..', 'seen-home')
    release.binary = script(`echo "$ETHNYM_HOME" > '${seen}'\necho 9.9.9`)
    await installUpdate((await checkForUpdate()).latest!, { target })
    const used = readFileSync(seen, 'utf8').trim()
    expect(used).not.toBe(process.env.ETHNYM_HOME)
    expect(existsSync(used)).toBe(false)
  })

  test('updates are logged; npm and source installs are told how instead', async () => {
    await setLogs(true)
    const target = installedBinary()
    const check = await checkForUpdate()
    await expect(applyUpdate({ ...check, install: { kind: 'npm', path: target } })).rejects.toMatchObject({ code: 'UPDATE_FAILED', hint: stringContaining('npm i -g @ethnym/cli@latest') })
    await expect(applyUpdate({ ...check, install: { kind: 'source' } })).rejects.toMatchObject({ code: 'UPDATE_FAILED' })
    const done = await applyUpdate({ ...check, install: { kind: 'binary', path: target } })
    expect(done).toMatchObject({ to: '9.9.9', agentRunning: false })
    expect((await loadLogs())[0]).toMatchObject({ action: 'update', text: `Updated ethnym from ${VERSION} to 9.9.9 (provenance not checked)` })
  })
})

describe('ethnym update', () => {
  test('--check says what is out; installing needs --yes without a terminal', async () => {
    expect((await runCli(['update', '--check'])).data).toMatchObject({ current: VERSION, latest: '9.9.9', updateAvailable: true, updated: false, install: 'source' })
    expect((await runCli(['update'])).data).toMatchObject({ code: 'TTY_REQUIRED' })
    // From source, even --yes only says how.
    expect((await runCli(['update', '--yes'])).data).toMatchObject({ code: 'UPDATE_FAILED', message: 'This is a dev build of ethnym' })
    release.tag = `v${VERSION}`
    expect((await runCli(['update'])).data).toMatchObject({ updateAvailable: false, note: `ethnym ${VERSION} is the latest release` })
  })
})
