import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fromBase64, toBase64 } from '@/lib/crypto'
import { ensureHome, ethnymHome } from './store'
import { TOUCHID_RESULT, type TouchIdBackend } from './touchid'
import embedded, { type TouchIdHelperFiles } from './touchid-helper-files'

// ETHnym.app, the Touch ID helper (native/macos/touchid.swift). macOS puts the
// asking app's name and icon on a Touch ID prompt, and finds them from the
// asking process's path, so Touch ID runs in a helper inside a real app bundle:
// "ETHnym is trying to unlock Main", with the logo. A compiled binary carries
// the bundle's files and writes them to ~/.ethnym/ETHnym.app, again whenever
// they differ (after an update). From source it runs the one in native/macos/build.

const EXECUTABLE = 'Contents/MacOS/ethnym-touchid'

let helper: TouchIdHelperFiles = embedded

/** For tests: helper files in place of the build's (a stand-in that never shows a prompt). null puts the build's back. */
export function setHelperFiles(files: TouchIdHelperFiles | null): void {
  helper = files ?? embedded
}

// One install at a time: two at once in one process would share a temp folder.
let installing: Promise<unknown> = Promise.resolve()

/**
 * The bundle's path, written out first if it's embedded. Compared with the
 * embedded files before every run, not once per process: the agent runs for
 * hours, and anything running as this user can write ~/.ethnym/ETHnym.app.
 * That narrows the window for a swapped helper; it doesn't close it.
 */
function appPath(): Promise<string> | undefined {
  if (!helper) return undefined
  if ('app' in helper) return Promise.resolve(helper.app)
  const { files } = helper
  const app = installing.then(() => installApp(files))
  installing = app.catch(() => undefined)
  return app
}

async function installApp(files: Record<string, string>): Promise<string> {
  const app = join(ethnymHome(), 'ETHnym.app')
  const wanted = await Promise.all(Object.entries(files).map(async ([path, source]) => [path, Buffer.from(await Bun.file(source).arrayBuffer())] as const))
  const current = await Promise.all(wanted.map(([path]) => readFile(join(app, path)).catch(() => undefined)))
  if (wanted.every(([, bytes], i) => current[i]?.equals(bytes))) return app

  // Written next to it, then swapped in, so a half-written bundle never runs.
  // Byte for byte, so its signature stays valid.
  await ensureHome()
  const temp = `${app}.${process.pid}.tmp`
  await rm(temp, { recursive: true, force: true })
  for (const [path, bytes] of wanted) {
    await mkdir(dirname(join(temp, path)), { recursive: true })
    await writeFile(join(temp, path), bytes, { mode: path === EXECUTABLE ? 0o755 : 0o644 })
  }
  await rm(app, { recursive: true, force: true })
  try {
    await rename(temp, app)
  } catch (error) {
    // Another ethnym process (the agent, say) got there first with the same files.
    await rm(temp, { recursive: true, force: true })
    if (!existsSync(join(app, EXECUTABLE))) throw error
  }
  return app
}

/** Runs one helper command. Aborting closes its prompt, which then answers TIMED_OUT. */
async function run(command: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const app = await appPath()
  if (!app || signal?.aborted) return { code: signal?.aborted ? TOUCHID_RESULT.TIMED_OUT : TOUCHID_RESULT.UNAVAILABLE }
  const proc = Bun.spawn([join(app, EXECUTABLE), command], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  await proc.stdin.write(JSON.stringify(request))
  await proc.stdin.end()
  let kill: ReturnType<typeof setTimeout> | undefined
  const close = () => {
    proc.kill('SIGTERM')
    kill = setTimeout(() => proc.kill('SIGKILL'), 3000)
  }
  signal?.addEventListener('abort', close, { once: true })
  try {
    const text = await new Response(proc.stdout).text()
    await proc.exited
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { code: signal?.aborted ? TOUCHID_RESULT.TIMED_OUT : TOUCHID_RESULT.OTHER }
  } finally {
    signal?.removeEventListener('abort', close)
    clearTimeout(kill)
  }
}

/** The helper, or undefined where there is none (not macOS, or not built when running from source). */
export function touchIdHelper(): TouchIdBackend | undefined {
  if (process.platform !== 'darwin' || !helper) return undefined
  if ('app' in helper && !existsSync(join(helper.app, EXECUTABLE))) return undefined
  return {
    async capabilities() {
      const reply = await run('capabilities', {})
      if (reply.code !== TOUCHID_RESULT.OK || typeof reply.bits !== 'number') throw new Error(`it answered code ${String(reply.code)}`)
      return reply.bits
    },
    async createKey(allowPassword) {
      const reply = await run('create-key', { allowPassword })
      return reply.code === TOUCHID_RESULT.OK && typeof reply.handle === 'string' && typeof reply.publicKey === 'string'
        ? { code: TOUCHID_RESULT.OK, handle: fromBase64(reply.handle), publicKey: fromBase64(reply.publicKey) }
        : { code: Number(reply.code) }
    },
    async agree({ handle, peer, allowPassword, reason }, signal) {
      const reply = await run('agree', { handle: toBase64(handle), peer: toBase64(peer), allowPassword, reason }, signal)
      return reply.code === TOUCHID_RESULT.OK && typeof reply.secret === 'string'
        ? { code: TOUCHID_RESULT.OK, secret: fromBase64(reply.secret) }
        : { code: Number(reply.code) }
    },
    async approve(reason, signal) {
      return Number((await run('approve', { reason }, signal)).code)
    },
  }
}
