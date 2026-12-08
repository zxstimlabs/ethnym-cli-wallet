import { createHash } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Address, Hex } from 'viem'
import type { WalletErrorCode } from '../errors'
import type { BatchJson } from '../batch'
import type { SafeTxJson } from '../safe/safe-tx'
import { WalletError } from '../errors'
import { ethnymHome } from '../store'

// The ethnym agent, modeled on ssh-agent: a background process that holds
// unlocked account keys in memory and signs with them. Clients talk to it over
// a Unix socket in a folder only this user can open, one JSON line per message.

/** An unlocked account, as the agent reports it. Never the key itself. */
export type AgentKey = {
  address: Address
  label: string
  /** When the agent forgets it (ms since the epoch), or null for "until locked". */
  expiresAt: number | null
  /** Each signature needs a click in a desktop dialog. */
  confirm: boolean
}

export type AgentRequest =
  | { type: 'status' }
  | { type: 'add'; address: Address; label: string; privateKey: Hex; lifetimeSeconds: number | null; confirm: boolean }
  | { type: 'remove'; address: Address }
  | { type: 'remove-all' }
  | {
      type: 'sign-transaction'
      address: Address
      /** The unsigned serialized transaction. The agent parses and describes it itself. */
      transaction: Hex
      /** The token's symbol and decimals, for the dialog only. Labeled as the caller's. */
      hint?: { symbol?: string | undefined; decimals?: number | undefined }
    }
  | {
      /**
       * An owner's signature on a Safe transaction. The agent gets the whole
       * transaction, never a hash: it works out the hash and describes it
       * itself, and refuses delegatecalls and gas refunds.
       */
      type: 'sign-safe-tx'
      address: Address
      chainId: number
      safe: Address
      tx: SafeTxJson
      hint?: { symbol?: string | undefined; decimals?: number | undefined }
    }
  | {
      /**
       * A change to the account's delegation (EIP-7702). The agent gets the
       * account's transaction to itself and the contract, never a bare
       * authorization: it signs one only for that transaction's chain and
       * next nonce, only to one of ethnym's contracts (or the zero address,
       * to remove it), and returns the signed transaction carrying it.
       */
      type: 'sign-delegation'
      address: Address
      /** The unsigned serialized EIP-1559 transaction: to the account itself, no value, no data. */
      transaction: Hex
      contract: Address
    }
  | {
      /**
       * An authorization on its own, for another wallet's transaction to carry
       * (the gas station's): only to one of ethnym's contracts or the zero
       * address, and only for one chain. Returns the signature (r, s, v).
       */
      type: 'sign-authorization'
      address: Address
      contract: Address
      chainId: number
      nonce: number
    }
  | {
      /**
       * A batch of calls for the account's delegation to run, sent by the gas
       * station. The agent gets the whole batch, never a hash: it works out
       * the typed data and describes the calls itself, and refuses other
       * contracts and Calibur batches that anyone could send or that never expire.
       */
      type: 'sign-batch'
      address: Address
      batch: BatchJson
      hint?: { symbol?: string | undefined; decimals?: number | undefined }
    }

export type AgentResponse =
  | { ok: true; pid?: number; keys?: AgentKey[]; signed?: Hex }
  | { ok: false; code: WalletErrorCode; message: string }

/**
 * The socket's path. A short folder under $XDG_RUNTIME_DIR or /tmp, because
 * socket paths are limited to about 100 bytes, named per user and per ethnym
 * home so separate homes (and tests) get separate agents.
 */
export function agentSocketPath(): string {
  if (process.platform === 'win32') {
    throw new WalletError('AGENT_UNAVAILABLE', "The ethnym agent isn't available on Windows yet", {
      hint: 'Use ETHNYM_PASSWORD or --password-file instead.',
    })
  }
  const home = createHash('sha256').update(ethnymHome()).digest('hex').slice(0, 10)
  const base = process.env.XDG_RUNTIME_DIR || '/tmp'
  return join(base, `ethnym-${process.getuid?.() ?? 0}-${home}`, 'agent.sock')
}

/**
 * Whether a folder (from lstat) is private: a real folder, not a link, owned
 * by this user, that no one else can open. The socket's folder must be, or
 * another user could have made it first and be listening there for keys:
 * /tmp is shared, and the folder's name is easy to guess.
 */
export function isPrivateFolder(info: { uid: number; mode: number; isDirectory(): boolean; isSymbolicLink(): boolean }, uid = process.getuid?.()): boolean {
  return info.isDirectory() && !info.isSymbolicLink() && info.uid === uid && (info.mode & 0o077) === 0
}

function notPrivate(dir: string, who: string): WalletError {
  return new WalletError('AGENT_UNAVAILABLE', `${dir} isn't a private folder owned by you, so ${who}`, {
    hint: 'Remove it, or set XDG_RUNTIME_DIR to a private folder.',
  })
}

/** Creates the socket's folder, or checks an existing one (isPrivateFolder), for the agent to listen in. */
export async function secureSocketDir(socketPath: string): Promise<void> {
  const dir = dirname(socketPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!isPrivateFolder(await lstat(dir))) throw notPrivate(dir, "the agent won't use it")
}

/**
 * Checks the socket's folder before a client connects: false when there's
 * none (so no agent), and throws when it isn't private (isPrivateFolder),
 * since whoever listens there would get what the client sends, keys included.
 */
export async function socketDirReady(socketPath: string): Promise<boolean> {
  const dir = dirname(socketPath)
  let info
  try {
    info = await lstat(dir)
  } catch {
    return false
  }
  if (!isPrivateFolder(info)) throw notPrivate(dir, "ethnym won't talk to an agent there")
  return true
}

/**
 * Parses "30s", "15m", "1h", "1h30m", "2d". Only "0" and "forever" mean until
 * `ethnym lock`: a zero with a unit ("0s") is refused, so a typo can't unlock
 * a wallet for good.
 */
export function parseDuration(input: string): number | null {
  const text = input.trim().toLowerCase()
  if (text === '0' || text === 'forever') return null
  const parts = [...text.matchAll(/(\d+)\s*([smhd])/g)]
  if (!parts.length || parts.map((p) => p[0]).join('') !== text.replace(/\s/g, '')) {
    throw new WalletError('INVALID_INPUT', `"${input}" isn't a duration: write it like 30m, 1h or 1h30m`)
  }
  const unit = { s: 1, m: 60, h: 3600, d: 86400 } as const
  const seconds = parts.reduce((sum, [, n, u]) => sum + Number(n) * unit[u as keyof typeof unit], 0)
  if (seconds === 0) {
    throw new WalletError('INVALID_INPUT', `"${input}" is no time at all: write a duration like 30m or 1h, or 0 to stay unlocked until \`ethnym lock\``)
  }
  if (seconds > MAX_LIFETIME_SECONDS) {
    throw new WalletError('INVALID_INPUT', `"${input}" is longer than a year: write 0 to stay unlocked until \`ethnym lock\``)
  }
  return seconds
}

/** "90 minutes", "2 hours", "1 day". */
export function lifetimeText(seconds: number): string {
  const [n, unit] = seconds % 86_400 === 0 ? [seconds / 86_400, 'day'] : seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

/** The longest an unlock can be timed: a year. Longer is 0, until `ethnym lock`. */
export const MAX_LIFETIME_SECONDS = 365 * 86_400

/** A lifetime from another process is null (until locked) or a whole number of seconds, above zero and at most a year. */
export function validLifetime(seconds: unknown): seconds is number | null {
  return seconds === null || (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_LIFETIME_SECONDS)
}
