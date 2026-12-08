// Words for people, shared by the CLI, the app and the menus, so each says
// what happened the same way. Each mode adds where to go next in its own
// terms: a command, a page, a menu.

import { formatGwei, formatUnits } from 'viem'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { chains } from './chains'
import type { DelegationResult, PreparedDelegation } from './delegation'
import type { PreparedSend, SendResult } from './send'
import type { Attester } from './settings-store'

/** "3 wallets", "1 wallet". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** "a, b and c". */
export function andList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const dayAndTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** A time on this computer's clock: "14:05" today, "Tue 8 Dec, 14:05" on another day. */
export function clockTime(time: number | string | Date, now = Date.now()): string {
  const date = new Date(time)
  return date.toDateString() === new Date(now).toDateString() ? timeOfDay.format(date) : dayAndTime.format(date)
}

/** "in 59 minutes", "in 2 hours", "3 days ago", "just now". */
export function fromNow(time: number | string | Date, now = Date.now()): string {
  const seconds = Math.round((new Date(time).getTime() - now) / 1000)
  const abs = Math.abs(seconds)
  if (abs < 5) return 'just now'
  const [n, unit] =
    abs < 90 ? [abs, 'second'] : abs < 90 * 60 ? [Math.round(abs / 60), 'minute'] : abs < 36 * 3600 ? [Math.round(abs / 3600), 'hour'] : [Math.round(abs / 86400), 'day']
  const span = count(n, unit)
  return seconds >= 0 ? `in ${span}` : `${span} ago`
}

/** Lines of columns, padded to line up: for lists a person reads. */
export function columns(rows: readonly (readonly string[])[], indent = '  '): string {
  const widths = rows.reduce<number[]>((w, row) => row.map((cell, i) => Math.max(w[i] ?? 0, cell.length)), [])
  return rows.map((row) => `${indent}${row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  ')}`.trimEnd()).join('\n')
}

/** The link to a transaction on the chain's explorer, as a sentence, or nothing without one. */
export function explorerLine(url: string | null | undefined): string {
  return url ? `\nOn the explorer: ${url}` : ''
}

/** An address with the name it goes by, when it has one: "Main (0x…)". Always the full address. */
export function named(address: string, name?: string | null): string {
  return name ? `${name} (${address})` : address
}

/** Names addresses after the wallets here that have them: "Main (0x…)", or the bare address. */
export function walletNamer(wallets: readonly Wallet[]): (address: string) => string {
  return (address) => {
    const wallet = wallets.find((w) => w.address.toLowerCase() === address.toLowerCase())
    return named(address, wallet ? walletLabel(wallet) : null)
  }
}

/** "Main and Backup approved it on-chain, paying for those approvals." */
export function approvedText(approvers: readonly string[]): string {
  return `${andList(approvers)} approved it on-chain, paying for ${approvers.length === 1 ? 'that approval' : 'those approvals'}.`
}

/** What a backup file is, once written: encrypted, or plain JSON. */
export function backupHow(plain: boolean): string {
  return plain
    ? 'It is plain JSON: wallet keys stay encrypted with their own passwords, but anyone with the file sees your addresses, contacts, transactions and Safes.'
    : 'It is encrypted with the backup password: without the password the file is useless, so keep them apart, and away from this device.'
}

/** A sent transaction, as far as a person needs to know: broadcast is false for one signed offline. */
export type Outcome = {
  hash: string
  status: 'success' | 'reverted' | null
  replacedBy: string | null
  explorerUrl: string | null
  broadcast?: boolean
  signedTransaction?: string
}

/**
 * What became of a transaction, for a person: mined, failed, waiting, replaced
 * or signed offline. `whileWaiting` says where to watch one that waits, and
 * how to hurry it, in the terms of the mode showing it.
 */
export function outcome(r: Outcome, whileWaiting: string, { replacing = false }: { replacing?: boolean } = {}): string {
  if (r.broadcast === false) {
    return `It is signed but not sent (offline mode). To send it, run this where there is a network:\n  ethnym broadcast ${r.signedTransaction ?? r.hash}`
  }
  const state = r.replacedBy
    ? `It wasn't mined: ${r.replacedBy}, sent with the same nonce, was mined instead.`
    : r.status === 'success'
      ? 'It was mined, and succeeded.'
      : r.status === 'reverted'
        ? 'It was mined but failed (reverted): it changed nothing, and the network fee was paid anyway.'
        : replacing
          ? 'It is waiting to be mined. Only one of it and the transaction it replaces can be.'
          : `It is waiting to be mined: ${whileWaiting}`
  return `${state}\nTransaction: ${r.hash}${explorerLine(r.explorerUrl)}`
}

/** "The ethnym agent signed it", when it did: why no password was asked. */
export const agentSigned = (signedWith: 'agent' | 'password', label: string) => (signedWith === 'agent' ? ` The ethnym agent signed it, as ${label} is unlocked.` : '')

/**
 * What a send did: what went from whom to whom on which network, or which
 * pending transaction it sped up or cancelled, and who paid and signed. The
 * outcome (mined, waiting…) comes after it.
 */
export function sentText(prepared: PreparedSend, result: SendResult): string {
  const label = walletLabel(prepared.wallet)
  const { nativeCurrency, name: network } = chains[prepared.chain]
  const { transaction, replaces, asset, message, sponsorship } = prepared
  const signed = agentSigned(result.signedWith, label)
  const late = replaces && result.replacedBy === replaces.hash ? '\nToo late: the original was mined first, so it went through as it was.' : ''
  if (replaces && replaces.kind !== 'replace') {
    const fee = `up to ${formatGwei(transaction.maxFeePerGas ?? 0n)} gwei per gas, with a ${formatGwei(transaction.maxPriorityFeePerGas ?? 0n)} gwei tip`
    const did =
      replaces.kind === 'speed-up'
        ? `Sent ${replaces.hash} from ${label} again, with its nonce (${transaction.nonce}) and a higher fee: ${fee}.`
        : `Sent 0 ${nativeCurrency.symbol} from ${label} to itself in place of ${replaces.hash}, with its nonce (${transaction.nonce}) and a higher fee (${fee}), so the original can't be mined.`
    return `${did}${signed}${late}`
  }
  const amount = `${formatUnits(prepared.value, asset.kind === 'erc20' ? asset.token.decimals : 18)} ${asset.kind === 'erc20' ? asset.token.symbol : nativeCurrency.symbol}`
  const call = !sponsorship && asset.kind === 'native' && !message && transaction.data && transaction.data !== '0x'
  const what =
    asset.kind === 'erc721'
      ? `the NFT with token id ${asset.tokenId}`
      : message && asset.kind === 'native' && prepared.value === 0n
        ? `the message ${JSON.stringify(message)}`
        : call
          ? `a contract call${prepared.value > 0n ? ` with ${amount}` : ''}`
          : `${amount}${message ? ` with the message ${JSON.stringify(message)}` : ''}`
  const recipient = named(prepared.recipient.address, prepared.recipient.ensName ?? prepared.recipient.walletLabel)
  const station = sponsorship ? ` The gas station, ${named(sponsorship.gasStation.address, walletLabel(sponsorship.gasStation))}, sent it and paid the network fee.` : ''
  const instead = replaces ? ` It takes the place of ${replaces.hash}, which can no longer be mined if this one is.` : ''
  return `${result.broadcast ? 'Sent' : 'Signed'} ${what} from ${label} to ${recipient} on ${network}.${station}${instead}${signed}${late}`
}

/** What a delegation (EIP-7702) did: to which contract, or removed, and what that means for the account. */
export function delegationText(prepared: PreparedDelegation, result: DelegationResult): string {
  const { wallet, delegate, current, gasStation } = prepared
  const label = walletLabel(wallet)
  const where = chains[prepared.chain].name
  const before = current.kind === 'delegated' ? ` It delegated to ${current.contract} before.` : ''
  const did = delegate
    ? `Delegated ${label} (${wallet.address}) to ${delegate.name} on ${where} (EIP-7702): the account keeps its key and address, and runs ${delegate.name}'s code when called. ${delegate.summary}${before}`
    : `Removed ${label}'s delegation on ${where}: it is a plain account again, with its key and address unchanged.${before}`
  const station = gasStation ? ` The gas station, ${named(gasStation.address, walletLabel(gasStation))}, sent it and paid the network fee.` : ''
  return `${did}${station}${agentSigned(result.signedWith, label)}`
}

/** What became of a Safe transaction that ran, for a person: mined, failed or waiting. */
export function ranText(status: 'success' | 'reverted' | null, hash: string | null, explorerUrl: string | null): string {
  const state = status === 'success' ? 'It was mined, and succeeded.' : status === 'reverted' ? 'It was mined but failed (reverted): nothing moved.' : 'It is waiting to be mined.'
  return `${state}${hash ? `\nTransaction: ${hash}` : ''}${explorerLine(explorerUrl)}`
}

/**
 * A wallet just unlocked in the ethnym agent: until when, and what that lets
 * happen. `confirmHow` says how to have each signature confirmed, in the terms
 * of the mode showing it.
 */
export function unlockedText(label: string, key: { address: string; expiresAt: number | string | null; confirm: boolean }, confirmHow: string): string {
  const until = key.expiresAt === null ? 'until you lock it, or this computer restarts' : `until ${clockTime(key.expiresAt)} (${fromNow(key.expiresAt)})`
  return [
    `${label} is unlocked ${until}.`,
    'Meanwhile ethnym signs with it without asking for its password: here, in scripts, and for agents and MCP clients on this computer.',
    key.confirm ? 'Each signature first waits for your click in a desktop dialog.' : `Signatures happen without asking you first. ${confirmHow}`,
    `Its address: ${key.address}`,
  ].join('\n')
}

/** After `settings confirm` changes: the agent fixes how to ask when a wallet is unlocked. */
export const CONFIRM_SETTINGS_LATER = 'Wallets unlocked already keep asking the way they did when they were unlocked: lock and unlock one to use this.'

/** Whose reviews of clear-signing descriptions count (settings-store.ts), in a sentence. */
export function reviewersText(reviewers: readonly Attester[]): string {
  if (!reviewers.length) return 'Clear signing trusts no reviewers: every description from the registry shows as unreviewed.'
  return `Clear signing trusts reviews by ${andList(reviewers.map((r) => `${r.name} (${r.address})`))}: descriptions they reviewed show as reviewed.`
}
