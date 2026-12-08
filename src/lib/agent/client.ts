import { connect } from 'node:net'
import { WalletError } from '../errors'
import { report } from '../progress'
import { type AgentRequest, type AgentResponse, agentSocketPath, socketDirReady } from './protocol'

/**
 * Sends one request to the ethnym agent. Resolves undefined when no agent is
 * running (no socket, or nothing listening on it). Throws AGENT_UNAVAILABLE
 * when the socket's folder isn't private, without connecting.
 */
export async function agentRequest(
  request: AgentRequest,
  { socketPath, timeoutMs = 5_000 }: { socketPath?: string; timeoutMs?: number } = {},
): Promise<AgentResponse | undefined> {
  let path: string
  try {
    path = socketPath ?? agentSocketPath()
  } catch {
    return undefined
  }
  if (!(await socketDirReady(path))) return undefined
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let buffer = ''
    let settled = false
    const finish = (value: AgentResponse | undefined, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    // A signature with --confirm waits for the person at the desktop.
    const timer = setTimeout(
      () => finish(undefined, new WalletError('AGENT_UNAVAILABLE', "The ethnym agent didn't answer", { retryable: true })),
      timeoutMs,
    )
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline >= 0) finish(JSON.parse(buffer.slice(0, newline)) as AgentResponse)
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') finish(undefined)
      else finish(undefined, error)
    })
  })
}

/**
 * Throws the agent's coded error, or returns the successful response. `gone`
 * is the error when no agent answers: by default, that nothing is unlocked.
 */
export function unwrap(
  response: AgentResponse | undefined,
  gone = () => new WalletError('AGENT_UNAVAILABLE', 'The ethnym agent is not running', { hint: 'Run `ethnym unlock` in a terminal.' }),
): Extract<AgentResponse, { ok: true }> {
  if (!response) throw gone()
  if (!response.ok) throw new WalletError(response.code, response.message)
  return response
}

/** What the agent keeps of the environment that starts it: where its home and socket are, and what a dialog needs to open. */
const AGENT_ENV = [
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'ETHNYM_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
] as const

/**
 * The agent's environment: only AGENT_ENV, and the system's PATH. Not the
 * caller's whole environment: a password in ETHNYM_PASSWORD would stay in a
 * long-lived process, and the caller's PATH could put another program in
 * place of a dialog's.
 */
export function agentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  for (const key of AGENT_ENV) {
    const value = env[key]
    if (value) out[key] = value
  }
  return out
}

/**
 * Starts the agent in the background if it isn't running: this same program
 * with `agent serve`, detached so it outlives the command that started it,
 * with only the environment it needs (agentEnv).
 */
export async function ensureAgent(): Promise<void> {
  if (await agentRequest({ type: 'status' })) return
  report('Starting the ethnym agent…')
  const embedded = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
  const command = embedded ? [process.execPath, 'agent', 'serve'] : [process.execPath, Bun.main, 'agent', 'serve']
  const child = Bun.spawn(command, { env: agentEnv(), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true } as Parameters<typeof Bun.spawn>[1])
  child.unref()
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100)
    if (await agentRequest({ type: 'status' })) return
  }
  throw new WalletError('AGENT_UNAVAILABLE', "The ethnym agent didn't start", { retryable: true })
}
