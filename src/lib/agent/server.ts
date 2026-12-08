import { rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { type Address, bytesToHex, getAddress, hexToBytes, parseTransaction, serializeSignature } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { addLog } from '../logs'
import { WalletError } from '../errors'
import { type ConfirmPrefs, confirmPrefs } from '../settings-store'
import { agentRequest } from './client'
import { type ConfirmAnswer, CONFIRM_TIMEOUT_SECONDS, confirmOnDesktop, type ConfirmVerb, SIGN } from './confirm'
import { safeTxFromJson, safeTxTypedData } from '../safe/safe-tx'
import { batchFromJson, batchProblems, signBatchWith } from '../batch'
import { authorizationProblems, delegationProblems, signAuthorizationWith, signDelegationWith, unsignedDelegation } from '../delegates'
import { withClearSigning } from '../clear-signing'
import { approvalProblems, describeAuthorization, describeBatchToSign, describeSafeTx, describeTransaction } from './describe'
import { type AgentKey, type AgentRequest, type AgentResponse, agentSocketPath, secureSocketDir, validLifetime } from './protocol'

/** What the agent answers when it won't do something. */
type Refusal = Extract<AgentResponse, { ok: false }>

type HeldKey = AgentKey & {
  key: Uint8Array
  timer?: ReturnType<typeof setTimeout>
  /**
   * How to ask (`ethnym settings confirm`), as set when the key was unlocked.
   * Fixed then, so changing the setting while it's unlocked (an MCP client
   * can) doesn't change how this key's signatures are approved.
   */
  prefs: ConfirmPrefs
}

export type AgentOptions = {
  socketPath?: string
  /** Shows a confirmation, the way `prefs` says, asking for `verb`; tests replace the desktop dialog. */
  confirm?: (title: string, lines: string[], prefs: ConfirmPrefs, verb: ConfirmVerb) => Promise<ConfirmAnswer>
  /** Called when the last key is gone and the agent stops. */
  onIdle?: () => void
  /** How long a fresh agent waits for its first key before stopping. */
  firstKeyTimeoutMs?: number
}

/**
 * Runs the ethnym agent until its last key is locked or expires: it holds no
 * keys on disk and has nothing to do without them, so it doesn't linger.
 */
export async function serveAgent(options: AgentOptions = {}): Promise<Server> {
  const socketPath = options.socketPath ?? agentSocketPath()
  const confirm = options.confirm ?? confirmOnDesktop
  await secureSocketDir(socketPath)
  if (await agentRequest({ type: 'status' }, { socketPath })) {
    throw new WalletError('AGENT_UNAVAILABLE', 'An ethnym agent is already running')
  }
  // A socket file left by an agent that crashed.
  await rm(socketPath, { force: true })

  const keys = new Map<string, HeldKey>()
  // One dialog at a time: a queue, so prompts never stack.
  let confirmQueue: Promise<unknown> = Promise.resolve()

  /** Logs a key being locked: the logs drop it when the wallet isn't saved here (a hidden wallet). */
  const logLock = (held: HeldKey, why: string) =>
    addLog({ action: 'agent.lock', text: `${why} ${held.label} in the agent: ${held.address}`, wallets: [held.address], via: 'agent' })

  /**
   * Drops a key, and stops the agent when it was the last one. Unlocking a
   * wallet again replaces its key without stopping: stopping in between took
   * the socket away, so the unlock failed, and the agent lived on holding the
   * new key where nothing could reach it, until it expired.
   */
  const forget = (address: string, { replacing = false }: { replacing?: boolean } = {}) => {
    const held = keys.get(address.toLowerCase())
    if (!held) return
    held.key.fill(0)
    if (held.timer) clearTimeout(held.timer)
    keys.delete(address.toLowerCase())
    if (keys.size === 0 && !replacing) stop()
  }

  /** Locks a key whose time is up. */
  const expire = (held: HeldKey) => {
    void logLock(held, 'The unlock expired: locked')
    forget(held.address)
  }

  /**
   * The key for an address, unless its time is up by the clock: then it's
   * locked now, whatever the timer. Every signature goes through this.
   */
  const live = (address: string): HeldKey | undefined => {
    const held = keys.get(address.toLowerCase())
    if (held?.expiresAt != null && Date.now() >= held.expiresAt) {
      expire(held)
      return undefined
    }
    return held
  }

  /**
   * Locks a key when its time is up, looking at the clock at least once a
   * minute: a timer alone runs late after the computer sleeps, and Bun can't
   * set one past about 24.8 days (it fires at once instead).
   */
  const watchExpiry = (held: HeldKey) => {
    if (held.expiresAt === null) return
    const left = held.expiresAt - Date.now()
    if (left <= 0) return expire(held)
    held.timer = setTimeout(() => watchExpiry(held), Math.min(left, 60_000))
  }

  async function handle(request: AgentRequest): Promise<AgentResponse> {
    switch (request.type) {
      case 'status': {
        const held = [...keys.keys()].map(live).filter((k) => k !== undefined)
        return { ok: true, pid: process.pid, keys: held.map((k) => ({ address: k.address, label: k.label, expiresAt: k.expiresAt, confirm: k.confirm })) }
      }
      case 'add': {
        // Null means until locked; a zero (or anything else) must never be read as that.
        if (!validLifetime(request.lifetimeSeconds)) {
          return { ok: false, code: 'INVALID_INPUT', message: 'The lifetime must be null (until locked) or a whole number of seconds, above zero and at most a year' }
        }
        const key = hexToBytes(request.privateKey)
        const address = getAddress(request.address)
        if (privateKeyToAccount(bytesToHex(key)).address !== address) {
          key.fill(0)
          return { ok: false, code: 'INVALID_SECRET', message: "The key doesn't match the address" }
        }
        const asks = request.confirm
        // Unlocking again replaces the key. When that would stop asking before
        // each signature, the person at the desktop decides: otherwise anything
        // that can unlock it could quietly turn --confirm off.
        // Not live(): a key whose time is up is replaced below, and forgetting it here could stop the agent mid-add.
        const existing = keys.get(address.toLowerCase())
        const existingLive = existing !== undefined && (existing.expiresAt === null || Date.now() < existing.expiresAt)
        if (existingLive && existing.confirm && !asks) {
          const lifetime = request.lifetimeSeconds === null ? 'until you lock it' : `for ${lifetimeText(request.lifetimeSeconds)}`
          const refused = await askAtDesktop(
            existing,
            'ethnym: stop asking before each signature?',
            [
              `Account: ${existing.label}`,
              `       ${existing.address}`,
              'It is unlocked, and asks you before each signature.',
              'It is being unlocked again without --confirm.',
              `Allow, and agents sign with it without asking you, ${lifetime}.`,
            ],
            { button: 'Allow', touchId: `stop asking before each signature from ${existing.label}` },
            // Enter never allows this one.
            { ...existing.prefs, defaultButton: 'deny' },
          )
          if (refused) {
            key.fill(0)
            return { ...refused, message: `${refused.message}. ${existing.label} stays unlocked, asking before each signature` }
          }
        }
        const prefs = await confirmPrefs()
        forget(address, { replacing: true })
        const held: HeldKey = {
          address,
          label: request.label,
          expiresAt: request.lifetimeSeconds !== null ? Date.now() + request.lifetimeSeconds * 1000 : null,
          confirm: asks,
          key,
          prefs,
        }
        keys.set(address.toLowerCase(), held)
        watchExpiry(held)
        clearTimeout(firstKeyTimer)
        await addLog({
          action: 'agent.unlock',
          text: `Unlocked ${held.label} for agents, ${request.lifetimeSeconds !== null ? `for ${lifetimeText(request.lifetimeSeconds)}` : 'until locked'}${held.confirm ? ', asking at the desktop before each signature' : ''}: ${address}`,
          wallets: [address],
          via: 'agent',
        })
        return { ok: true }
      }
      case 'remove': {
        const held = keys.get(request.address.toLowerCase())
        if (held) await logLock(held, 'Locked')
        forget(request.address)
        return { ok: true }
      }
      case 'remove-all':
        // Deleting the entry being visited is safe while iterating a Map.
        for (const [address, held] of keys) {
          await logLock(held, 'Locked')
          forget(address)
        }
        return { ok: true }
      case 'sign-transaction': {
        const held = live(request.address)
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const transaction = parseTransaction(request.transaction)
        const problems = approvalProblems(transaction)
        if (problems.length) return { ok: false, code: 'UNSAFE_TRANSACTION', message: `The agent won't sign this Safe approval: ${problems.join('; ')}` }
        if (held.confirm) {
          const lines = [`From: ${held.label}`, `       ${held.address}`, ...(await withClearSigning((clear) => describeTransaction(transaction, request.hint, clear)))]
          const refused = await askAtDesktop(held, 'ethnym: sign this transaction?', lines)
          if (refused) return refused
        }
        const signed = await privateKeyToAccount(bytesToHex(held.key)).signTransaction(transaction)
        return { ok: true, signed }
      }
      case 'sign-safe-tx': {
        const held = live(request.address)
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const tx = safeTxFromJson(request.tx)
        const safe = getAddress(request.safe)
        // Described with clear signing only for the dialog: the problems don't depend on it.
        const { lines, problems } = held.confirm
          ? await withClearSigning((clear) => describeSafeTx(request.chainId, safe, tx, request.hint, clear))
          : describeSafeTx(request.chainId, safe, tx, request.hint)
        if (problems.length) return { ok: false, code: 'UNSAFE_TRANSACTION', message: `The agent won't sign this Safe transaction: ${problems.join('; ')}` }
        if (held.confirm) {
          const refused = await askAtDesktop(held, 'ethnym: sign this Safe transaction?', [`Signer: ${held.label}`, `       ${held.address}`, ...lines])
          if (refused) return refused
        }
        const signed = await privateKeyToAccount(bytesToHex(held.key)).signTypedData(safeTxTypedData(safe, request.chainId, tx))
        return { ok: true, signed }
      }
      case 'sign-delegation': {
        const held = live(request.address)
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const transaction = parseTransaction(request.transaction)
        const contract = getAddress(request.contract)
        const problems = delegationProblems(held.address, transaction, contract)
        if (problems.length || transaction.type !== 'eip1559' || !transaction.chainId || transaction.nonce === undefined) {
          return { ok: false, code: 'UNSAFE_TRANSACTION', message: `The agent won't sign this delegation: ${problems.join('; ')}` }
        }
        if (held.confirm) {
          const lines = [`Account: ${held.label}`, `       ${held.address}`, ...describeTransaction(unsignedDelegation({ ...transaction, chainId: transaction.chainId, nonce: transaction.nonce }, contract))]
          const refused = await askAtDesktop(held, "ethnym: change this account's delegation?", lines)
          if (refused) return refused
        }
        const signed = await signDelegationWith(privateKeyToAccount(bytesToHex(held.key)), transaction, contract)
        return { ok: true, signed }
      }
      case 'sign-authorization': {
        const held = live(request.address)
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const contract = getAddress(request.contract)
        const problems = authorizationProblems(contract, request.chainId)
        if (problems.length) return { ok: false, code: 'UNSAFE_TRANSACTION', message: `The agent won't sign this authorization: ${problems.join('; ')}` }
        if (held.confirm) {
          const lines = [
            `Account: ${held.label}`,
            `       ${held.address}`,
            ...describeAuthorization(request.chainId, { address: contract, chainId: request.chainId, nonce: request.nonce }, held.address),
            'Another wallet sends it, and pays the fee.',
          ]
          const refused = await askAtDesktop(held, "ethnym: change this account's delegation?", lines)
          if (refused) return refused
        }
        const signed = await signAuthorizationWith(privateKeyToAccount(bytesToHex(held.key)), { contract, chainId: request.chainId, nonce: request.nonce })
        return { ok: true, signed: serializeSignature(signed) }
      }
      case 'sign-batch': {
        const held = live(request.address)
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const batch = batchFromJson(request.batch)
        // Safe approvals inside a batch get the same check as on their own.
        const problems = [
          ...batchProblems(held.address, batch),
          ...batch.calls.flatMap((c) => approvalProblems({ type: 'eip1559', chainId: batch.chainId, to: c.to, value: c.value, data: c.data })),
        ]
        if (problems.length) return { ok: false, code: 'UNSAFE_TRANSACTION', message: `The agent won't sign this batch: ${problems.join('; ')}` }
        if (held.confirm) {
          const refused = await askAtDesktop(held, 'ethnym: sign this batch?', [`Account: ${held.label}`, `       ${held.address}`, ...(await withClearSigning((clear) => describeBatchToSign(batch, request.hint, clear)))])
          if (refused) return refused
        }
        const signed = await signBatchWith(privateKeyToAccount(bytesToHex(held.key)), batch)
        return { ok: true, signed }
      }
      default:
        // Requests arrive as JSON from other processes, so the type is only a promise.
        throw new Error("The agent doesn't know this request")
    }
  }

  /**
   * Asks at the desktop about `held`, one dialog at a time: to sign, unless
   * `verb` says otherwise, the way the key was unlocked to ask, unless `prefs`
   * says otherwise. Undefined when approved; otherwise the refusal to send back.
   */
  async function askAtDesktop(held: HeldKey, title: string, lines: string[], verb: ConfirmVerb = SIGN, prefs: ConfirmPrefs = held.prefs): Promise<Refusal | undefined> {
    const approved = confirmQueue.then(() => confirm(title, lines, prefs, verb))
    confirmQueue = approved.catch(() => undefined)
    let answer: ConfirmAnswer
    try {
      answer = await approved
    } catch (error) {
      const e = error as WalletError
      return { ok: false, code: e.code ?? 'CONFIRM_UNAVAILABLE', message: e.message }
    }
    if (answer === 'deny') return { ok: false, code: 'CONFIRM_DENIED', message: 'Refused at the desktop: Deny or Cancel was clicked' }
    if (answer === 'timeout') {
      return { ok: false, code: 'CONFIRM_TIMEOUT', message: `Nobody answered the desktop dialog within ${CONFIRM_TIMEOUT_SECONDS / 60} minutes` }
    }
    // The key may have been locked, have expired, or been unlocked again (its bytes zeroed) while the dialog was open.
    if (live(held.address) !== held) return { ok: false, code: 'PASSWORD_REQUIRED', message: 'The wallet was locked, or its unlock expired, while the dialog was open' }
    return undefined
  }

  const server = createServer((socket: Socket) => {
    let buffer = ''
    /** Answers each complete line in the buffer, one request per line. */
    const answerLines = async () => {
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let response: AgentResponse
        try {
          response = await handle(JSON.parse(line) as AgentRequest)
        } catch (error) {
          response = { ok: false, code: 'INVALID_INPUT', message: error instanceof Error ? error.message : String(error) }
        }
        if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`)
        newline = buffer.indexOf('\n')
      }
    }
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      // handle() answers its own failures; one here means the answer can't be
      // sent, so drop the connection rather than the agent and its keys.
      answerLines().catch(() => socket.destroy())
    })
    socket.on('error', () => {})
  })

  let stopped = false
  const idle = () => options.onIdle?.()
  function stop() {
    if (stopped) return
    stopped = true
    server.close()
    // A socket file that can't be removed is harmless: the next agent removes
    // it before listening (above), so stopping goes on either way.
    rm(socketPath, { force: true }).then(idle, idle)
  }
  // Started for an unlock that then failed: don't wait around.
  const firstKeyTimer = setTimeout(() => keys.size === 0 && stop(), options.firstKeyTimeoutMs ?? 30_000)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return server
}

/** "90 minutes", "2 hours", "1 day". */
function lifetimeText(seconds: number): string {
  const [n, unit] = seconds % 86_400 === 0 ? [seconds / 86_400, 'day'] : seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

/** For tests: the address type the agent keys by. */
export type { Address }
