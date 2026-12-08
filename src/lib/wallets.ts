import { readFile } from 'node:fs/promises'
import { validateMnemonic } from '@scure/bip39'
import { z } from 'incur'
import type { Keystore } from 'ox'
import { getAddress, type Hex, isAddress } from 'viem'
import { english, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts'
import type { Die } from '@/lib/dice-wallet'
import {
  addWalletAccount,
  checkWalletAccess,
  createWallet,
  createWalletFromDice,
  decryptSecret,
  encryptPrivateKey,
  importWallet,
  looksLikePrivateKey,
  type NewWalletKind,
  parsePrivateKey,
  revealWalletSecret,
  secretToString,
  sharesSecret,
} from '@/lib/ethnym-wallet'
import {
  DERIVATION_SCHEMES,
  type DerivationScheme,
  isPasskeyWallet,
  isShamirWallet,
  pathAccount,
  privateKeyMeta,
  secretPhraseMeta,
  upgradeWalletRecord,
  walletAccountIndex,
  walletLabel,
  walletPath,
  walletRecordStatus,
  walletType,
} from '@/lib/wallet-meta'
import type { Wallet, WalletKeystore } from '@/types/wallet'
import { addLog } from './logs'
import { WalletError } from './errors'
import { reportBeforeBlocking } from './progress'
import { readDoc, transact, writeDoc } from './store'
import { strengthenKeystore, strongerKeystore, weakKdf } from './keystore-kdf'
import { addNewWallets, allWallets, findWalletRecord, insertWallets, removeWalletRecord, rewriteWallets, savedAddresses, walletCount, walletsWithAddress, walletsWithId } from './wallet-table'

// Saved wallets: the web wallet's "wallets" list, as rows of the wallets table (wallet-table.ts).
// Records follow docs/wallet-format.md and are created and opened by the shared
// ethnym-wallet.ts. This file adds storage, lookup and the CLI's error codes.

export type WalletState = {
  /** The selected wallet. The web keeps a copy of the whole record; its id and address are enough here. */
  activeWallet: { id: string; address: string } | null
}

const EMPTY_STATE: WalletState = { activeWallet: null }

/** Every saved wallet, in the order added. */
export async function loadWallets(): Promise<Wallet[]> {
  return allWallets()
}

export async function loadState(): Promise<WalletState> {
  return readState()
}

function readState(): WalletState {
  return { ...EMPTY_STATE, ...readDoc<Partial<WalletState>>('state', {}) }
}

/** The selected wallet's record, if it's still saved. */
function selectedRecord(): Wallet | undefined {
  const { activeWallet } = readState()
  return activeWallet ? findWalletRecord(activeWallet.id, activeWallet.address) : undefined
}

/** Selects a wallet, or none. Keeps whatever else the state holds. */
function setActive(wallet: Wallet | null): void {
  transact(() => {
    writeDoc('state', { ...readDoc<Record<string, unknown>>('state', {}), activeWallet: wallet ? { id: wallet.id, address: wallet.address } : null })
  })
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const isRecord = (a: Wallet, b: Wallet) => a.id === b.id && sameAddress(a.address, b.address)

/** The selected saved wallet, if it's still in the list. */
export function selectedWallet(wallets: Wallet[], state: WalletState): Wallet | undefined {
  const active = state.activeWallet
  return active ? wallets.find((w) => w.id === active.id && sameAddress(w.address, active.address)) : undefined
}

function noWalletsError(): WalletError {
  return new WalletError('NO_WALLETS', 'There are no wallets yet', {
    hint: 'Create one with `ethnym wallet create`, or import one with `ethnym wallet import`.',
  })
}

/**
 * A wallet by id, address, or label ("Main", "Main · Account 2"; any case), or
 * the selected wallet when `query` is empty.
 */
export async function resolveWallet(query?: string): Promise<{ wallet: Wallet }> {
  if (!query?.trim()) {
    const wallet = selectedRecord()
    if (wallet) return { wallet }
    if (walletCount() === 0) throw noWalletsError()
    throw new WalletError('NO_WALLET_SELECTED', 'No wallet is selected', {
      hint: 'Pick one with `ethnym wallet use <name or address>`, or pass --wallet.',
    })
  }
  // By id or address from the table's indexes; only a label means reading them all.
  const q = query.trim().toLowerCase()
  let matches = walletsWithId(q)
  if (!matches.length) matches = walletsWithAddress(q)
  if (!matches.length) matches = allWallets().filter((w) => walletLabel(w).toLowerCase() === q)
  if (!matches.length && walletCount() === 0) throw noWalletsError()
  if (matches.length === 1) return { wallet: matches[0] as Wallet }
  if (matches.length > 1) {
    throw new WalletError('AMBIGUOUS_WALLET', `${matches.length} wallets match "${query}"`, {
      hint: `Use the address instead: ${matches.map((w) => w.address).join(', ')}`,
    })
  }
  throw new WalletError('WALLET_NOT_FOUND', `No wallet matches "${query}"`, {
    hint: 'Run `ethnym wallet list` to see names and addresses.',
  })
}

/** A saved wallet by its exact label, for using labels where an address goes. Undefined when none or several match. */
export async function findWalletByLabel(label: string): Promise<{ address: string; label: string } | undefined> {
  const q = label.trim().toLowerCase()
  const matches = (await loadWallets()).filter((w) => walletLabel(w).toLowerCase() === q)
  return matches.length === 1 ? { address: matches[0]!.address, label: walletLabel(matches[0]!) } : undefined
}

/** What commands and the UI show about a wallet. Always the full address. */
export type WalletSummary = {
  id: string
  name: string
  /** "Main", "Main · Account 2". */
  label: string
  address: string
  type: string
  /** 1 for a wallet's first account, as the label counts. Null without an account path. */
  account: number | null
  path: string | null
  /** "outdated": an older record that `wallet migrate` upgrades. "newer": from a newer app; left as it is. */
  status: 'current' | 'outdated' | 'newer'
  selected: boolean
  /** How it unlocks here. Passkey wallets need the web wallet. */
  unlock: 'password' | 'passkey' | 'unsupported'
}

export function summarize(wallet: Wallet, selected?: Wallet): WalletSummary {
  const status = walletRecordStatus(wallet)
  const index = walletAccountIndex(wallet)
  return {
    id: wallet.id,
    name: wallet.name,
    label: walletLabel(wallet),
    address: wallet.address,
    type: walletType(wallet) ?? wallet.meta?.type ?? 'unknown',
    account: index === undefined ? null : index + 1,
    path: walletPath(wallet) ?? null,
    status,
    selected: selected ? isRecord(wallet, selected) : false,
    unlock: status === 'newer' ? 'unsupported' : isPasskeyWallet(wallet) ? 'passkey' : 'password',
  }
}

export async function listWallets(): Promise<WalletSummary[]> {
  const selected = selectedRecord()
  return allWallets().map((w) => summarize(w, selected))
}

export async function selectWallet(query: string): Promise<WalletSummary> {
  const { wallet } = await resolveWallet(query)
  setActive(wallet)
  return summarize(wallet, wallet)
}

/** Clears the selection, like the web wallet's log-out ("o"). Wallets stay saved. */
export async function deselectWallet(): Promise<void> {
  setActive(null)
}

// ── Adding wallets ───────────────────────────────────────────────────────────

/** Throws DUPLICATE when the address is saved already. */
function refuseSaved(address: string): void {
  const existing = walletsWithAddress(address)[0]
  if (existing) throw new WalletError('DUPLICATE', `${address} is already saved as ${walletLabel(existing)}`)
}

/** Appends a record, refusing an address that's already saved, and selects it if nothing is. */
async function addRecord(record: Wallet): Promise<WalletSummary> {
  return transact(() => {
    refuseSaved(record.address)
    const selected = selectedRecord()
    insertWallets([record])
    if (!selected) setActive(record)
    return summarize(record, selected ?? record)
  })
}

export type CreateOptions = {
  kind: NewWalletKind
  name: string
  password: string
  /** Dice rolls (see dice-wallet.ts) instead of the system's randomness. */
  dice?: { die: Die; rolls: string }
  /** A private key from a vanity search (see vanity-search.ts). */
  vanityKey?: Hex
}

export async function createPasswordWallet({ kind, name, password, dice, vanityKey }: CreateOptions) {
  requireName(name)
  await reportBeforeBlocking('Encrypting the new wallet with your password…')
  const record = withWalletErrors(() => {
    const made = vanityKey ? encryptPrivateKey(vanityKey, password, name) : dice ? createWalletFromDice(kind, dice.die, dice.rolls, password, name) : createWallet(kind, password, name)
    // Saved with scrypt, not the shared file's PBKDF2 (keystore-kdf.ts).
    return strongerKeystore(made, password)
  })
  const added = await addRecord(record)
  const how = vanityKey ? 'a vanity private key' : kind === 'private-key' ? 'a new private key' : `a new ${kind.replace('-words', '-word')} secret phrase`
  await addLog({ action: 'wallet.create', text: `Created the wallet ${added.label} (${how}${dice ? ', from dice rolls' : ''}): ${added.address}`, wallets: [record] })
  return added
}

/**
 * A typed secret as the format stores it: a private key, or a phrase in
 * lowercase with single spaces. Refuses phrases that aren't valid BIP-39
 * English (wrong words or checksum), which the web wallet would save as a
 * wallet no other app can restore.
 */
export function normalizeSecret(input: string): { type: 'private-key'; secret: Hex } | { type: 'secret-phrase'; secret: string } {
  if (looksLikePrivateKey(input)) {
    const key = parsePrivateKey(input)
    if (!key) throw new WalletError('INVALID_SECRET', "That isn't a valid private key")
    return { type: 'private-key', secret: key }
  }
  const phrase = input.trim().toLowerCase().split(/\s+/).join(' ')
  const words = phrase.split(' ').length
  if (![12, 15, 18, 21, 24].includes(words)) {
    throw new WalletError('INVALID_SECRET', `A secret phrase has 12, 15, 18, 21 or 24 words, not ${words}`)
  }
  if (!validateMnemonic(phrase, english)) {
    throw new WalletError('INVALID_SECRET', "That isn't a valid secret phrase: a word is misspelled or the checksum is wrong")
  }
  return { type: 'secret-phrase', secret: phrase }
}

/**
 * A secret phrase or private key as a wallet record, encrypted with scrypt
 * (keystore-kdf.ts), not saved: for a file (`ethnym keystore encrypt`), or
 * for importSecretWallet to save.
 */
export async function encryptKeystore(secret: string, password: string, name: string): Promise<WalletKeystore> {
  const normalized = normalizeSecret(secret)
  await reportBeforeBlocking('Encrypting it with your password…')
  return withWalletErrors(() => strongerKeystore(importWallet(normalized.secret, password, name), password))
}

export async function importSecretWallet({ secret, name, password }: { secret: string; name: string; password: string }) {
  requireName(name)
  const normalized = normalizeSecret(secret)
  const record = await encryptKeystore(normalized.secret, password, name)
  const added = await addRecord(record)
  await addLog({ action: 'wallet.import', text: `Imported the wallet ${added.label} from a ${normalized.type === 'private-key' ? 'private key' : 'secret phrase'}: ${added.address}`, wallets: [record] })
  return added
}

export type KeystoreImport = { imported: WalletSummary[]; skipped: { address: string; reason: string }[] }

/**
 * Imports wallet records (one, or a list such as "Download all") or a plain v3
 * keystore from another Ethereum wallet. Records are kept exactly as they are,
 * unknown fields included. A plain keystore has no wallet metadata, so it's
 * opened with its password to learn what it holds and given a name.
 */
export async function importKeystores(
  json: unknown,
  { name, password }: { name?: string | undefined; password?: () => Promise<string> },
): Promise<KeystoreImport> {
  const items = Array.isArray(json) ? json : [json]
  const result: KeystoreImport = { imported: [], skipped: [] }
  for (const item of items) {
    const record = await toWalletRecord(item, { name, password })
    try {
      const added = await addRecord(record)
      result.imported.push(added)
      await addLog({ action: 'wallet.import', text: `Imported the wallet ${added.label} from a keystore file: ${added.address}`, wallets: [record] })
    } catch (error) {
      if (!(error instanceof WalletError) || error.code !== 'DUPLICATE') throw error
      result.skipped.push({ address: record.address, reason: error.message })
    }
  }
  return result
}

type PlainKeystore = Keystore.Keystore & { address?: string }

async function toWalletRecord(
  item: unknown,
  { name, password }: { name?: string | undefined; password?: () => Promise<string> },
): Promise<Wallet> {
  if (!item || typeof item !== 'object') throw new WalletError('INVALID_INPUT', 'A keystore must be a JSON object')
  const value = item as Record<string, unknown>

  if (value.meta && typeof value.meta === 'object') {
    // A wallet record: check it has what every record has, then keep it whole.
    if (typeof value.id !== 'string' || typeof value.name !== 'string' || !isAddress(String(value.address))) {
      throw new WalletError('INVALID_INPUT', 'This wallet record is missing its id, name or address')
    }
    const record = value as unknown as Wallet
    const type = walletType(record)
    if ((type === 'secret-phrase' || type === 'private-key') && !(record as WalletKeystore).crypto) {
      throw new WalletError('INVALID_INPUT', `${record.name} has no keystore to open`)
    }
    if (type === 'shamir-shares') throw new WalletError('INVALID_INPUT', 'Shamir wallets are never saved: their shares are the wallet')
    return record
  }

  if (!value.crypto || typeof value.crypto !== 'object') {
    throw new WalletError('INVALID_INPUT', "This isn't a wallet record or a v3 keystore")
  }
  if (!name) throw new WalletError('INVALID_INPUT', 'A keystore from another wallet needs a name: pass --name')
  if (!password) throw new WalletError('PASSWORD_REQUIRED', 'A keystore from another wallet needs its password')
  const keystore = value as unknown as PlainKeystore
  const typed = await password()
  await reportBeforeBlocking('Opening the keystore with its password…')
  const secret = withWalletErrors(() => decryptSecret(keystore, typed))
  const address =
    secret.type === 'private-key' ? privateKeyToAccount(secret.privateKey).address : mnemonicToAccount(secret.phrase).address
  if (keystore.address && !sameAddress(`0x${keystore.address.replace(/^0x/i, '')}`, address)) {
    throw new WalletError('INVALID_INPUT', "The keystore's address doesn't match its key")
  }
  const meta = secret.type === 'private-key' ? privateKeyMeta() : secretPhraseMeta()
  const record: WalletKeystore = { ...keystore, meta, name, address: getAddress(address) }
  // Another wallet's keystore brings its own protection: saved with scrypt when that's weaker (keystore-kdf.ts).
  if (!weakKdf(record)) return record
  await reportBeforeBlocking('Re-encrypting it with stronger protection (scrypt)…')
  return withWalletErrors(() => strongerKeystore(record, typed))
}

// A keystore file to decrypt: a v3 keystore, or a wallet record (which adds its
// meta). The shapes of Keystore.Keystore (ox) and of the metas in types/wallet.ts.
const keystoreFileSchema = z.object({
  crypto: z.intersection(
    z.object({ cipher: z.literal('aes-128-ctr'), ciphertext: z.string(), cipherparams: z.object({ iv: z.string() }), mac: z.string() }),
    z.discriminatedUnion('kdf', [
      z.object({ kdf: z.literal('pbkdf2'), kdfparams: z.object({ c: z.number(), dklen: z.number(), prf: z.literal('hmac-sha256'), salt: z.string() }) }),
      z.object({ kdf: z.literal('scrypt'), kdfparams: z.object({ dklen: z.number(), n: z.number(), p: z.number(), r: z.number(), salt: z.string() }) }),
    ]),
  ),
  id: z.string(),
  version: z.literal(3),
  meta: z
    .union([
      z.object({ walletVersion: z.number(), type: z.literal('secret-phrase'), path: z.string(), hasPassphrase: z.boolean(), note: z.string() }),
      z.object({ walletVersion: z.number(), type: z.literal('private-key'), note: z.string() }),
      z.object({ walletVersion: z.undefined().optional(), type: z.string(), note: z.string(), umVersion: z.string().optional() }),
    ])
    .optional(),
})

function keystoreFileError(why: string): WalletError {
  return new WalletError('INVALID_INPUT', "Can't read that file as a keystore", {
    hint: `${why}. Give a v3 keystore (.json), such as a file from \`ethnym keystore encrypt\` or \`ethnym wallet export\`.`,
  })
}

/** A keystore file for decryptSecret. Throws INVALID_INPUT when it can't be read, isn't JSON or isn't a keystore. */
export async function readKeystoreFile(path: string): Promise<Keystore.Keystore & Partial<Pick<WalletKeystore, 'meta'>>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw keystoreFileError(`${path} can't be read (${error instanceof Error ? error.message : String(error)})`)
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw keystoreFileError(`${path} isn't JSON`)
  }
  const parsed = keystoreFileSchema.safeParse(json)
  if (!parsed.success) throw keystoreFileError(`${path} isn't a keystore`)
  return parsed.data
}

function requireName(name: string) {
  if (!name.trim()) throw new WalletError('INVALID_INPUT', 'The wallet needs a name')
}

// ── Using saved wallets ──────────────────────────────────────────────────────

const SCHEME_ORDER = Object.keys(DERIVATION_SCHEMES) as DerivationScheme[]

/** Where an account sorts: standard accounts by number, then each Ledger scheme's, then other paths. */
function accountOrder(wallet: Wallet): [number, number, string] {
  const path = walletPath(wallet) ?? ''
  const account = pathAccount(path)
  return account ? [SCHEME_ORDER.indexOf(account.scheme), account.index, ''] : [SCHEME_ORDER.length, 0, path]
}

/** The records that share a wallet's secret: its accounts, in order. */
export function walletAccounts(wallet: Wallet, wallets: Wallet[]): Wallet[] {
  return wallets
    .filter((w) => sharesSecret(w, wallet))
    .toSorted((a, b) => {
      const [x, y] = [accountOrder(a), accountOrder(b)]
      return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2])
    })
}

/**
 * Saves account records made with accountRecord() (src/lib/accounts.ts),
 * skipping any whose address is already on this device, and selects the last
 * one saved. Returns what was saved.
 */
export async function saveAccountRecords(records: Wallet[]): Promise<WalletSummary[]> {
  const added = transact(() => {
    const { added: fresh } = addNewWallets(records)
    if (fresh.length) setActive(fresh[fresh.length - 1]!)
    return fresh
  })
  if (added.length === 0) return []
  const last = added[added.length - 1]!
  for (const record of added) await addLog({ action: 'wallet.add-account', text: `Added the account ${walletLabel(record)}: ${record.address}`, wallets: [record] })
  return added.map((record) => summarize(record, last))
}

/** Saves the next account of a phrase wallet and selects it. */
export async function addAccount(wallet: Wallet, password: string): Promise<WalletSummary> {
  const taken = savedAddresses()
  await reportBeforeBlocking('Decrypting the wallet to find its next account…')
  const added = await withWalletErrors(() => addWalletAccount(wallet, taken, password))
  transact(() => {
    refuseSaved(added.address)
    insertWallets([added])
    setActive(added)
  })
  // It shares the wallet's keystore: an older one is re-encrypted more strongly, for every account.
  await strengthenKeystore(added, password)
  await addLog({ action: 'wallet.add-account', text: `Added the account ${walletLabel(added)}: ${added.address}`, wallets: [added] })
  return summarize(added, added)
}

/**
 * Checks the password, then deletes only this record. A passkey record is only
 * a cache of its passkey (which can't be asked for here), so it needs no check.
 */
export async function deleteWallet(wallet: Wallet, password: string): Promise<void> {
  if (!isPasskeyWallet(wallet)) {
    await reportBeforeBlocking('Checking the password…')
    await withWalletErrors(() => checkWalletAccess(wallet, password))
  }
  transact(() => {
    removeWalletRecord(wallet)
    const { activeWallet } = readState()
    if (activeWallet && isRecord(wallet, activeWallet as Wallet)) setActive(null)
  })
  await addLog({ action: 'wallet.delete', text: `Deleted the wallet ${walletLabel(wallet)} from this device: ${wallet.address}`, wallets: [wallet] })
}

/** The secret phrase or private key, for backup. A hidden wallet's passphrase isn't part of it. */
export async function revealSecret(wallet: Wallet, password: string): Promise<string> {
  if (isShamirWallet(wallet)) throw new WalletError('INVALID_INPUT', "A Shamir wallet's backup is its shares")
  await reportBeforeBlocking('Decrypting…')
  const secret = await withWalletErrors(() => revealWalletSecret(wallet, password))
  await addLog({ action: 'wallet.reveal-secret', text: `Revealed the ${secret.type === 'private-key' ? 'private key' : 'secret phrase'} of ${walletLabel(wallet)}: ${wallet.address}`, wallets: [wallet] })
  return secretToString(secret)
}

/** The file name the web wallet gives an export: "Main-DO_NOT_DELETE.json", "Main-account-2-DO_NOT_DELETE.json". */
export function exportFileName(wallet: Wallet): string {
  const index = walletAccountIndex(wallet)
  return `${wallet.name.replace(/ /g, '-')}${index ? `-account-${index + 1}` : ''}-DO_NOT_DELETE.json`
}

export const EXPORT_ALL_FILE_NAME = 'ethnym-wallets-DO_NOT_DELETE.json'

/** Upgrades outdated records to the current walletVersion. Newer ones are left alone. */
export async function migrateWallets(): Promise<{ upgraded: number; newer: number }> {
  let newer = 0
  const upgraded = rewriteWallets((w) => {
    const status = walletRecordStatus(w)
    if (status === 'newer') newer++
    return status === 'outdated' ? upgradeWalletRecord(w) : undefined
  })
  return { upgraded, newer }
}

// ── Errors ───────────────────────────────────────────────────────────────────

const KNOWN_ERRORS: [RegExp, WalletError['code']][] = [
  [/^Wrong password/, 'WRONG_PASSWORD'],
  [/valid private key/, 'INVALID_SECRET'],
  [/doesn't support this wallet's type|Update the app/, 'UNSUPPORTED_WALLET'],
  [/needs its passphrase/, 'PASSWORD_REQUIRED'],
  [/passphrase opens a different wallet/, 'WRONG_PASSWORD'],
  [/already has \d+ accounts|Only a saved secret phrase|Only a secret phrase|exactly one account/, 'INVALID_INPUT'],
  [/rolls|roll again|Add one more roll/i, 'INVALID_INPUT'],
]

/**
 * Runs code from the shared wallet files, which throw plain errors with
 * sentences meant for people, and gives those errors the CLI's stable codes.
 */
export function withWalletErrors<T>(run: () => T): T {
  try {
    const result = run()
    return result instanceof Promise ? (result.catch(toWalletError) as T) : result
  } catch (error) {
    return toWalletError(error)
  }
}

/** Throws a WalletError as it is, and any other error as one with the code its message matches. */
function toWalletError(error: unknown): never {
  if (error instanceof WalletError) throw error
  const message = error instanceof Error ? error.message : String(error)
  const code = KNOWN_ERRORS.find(([pattern]) => pattern.test(message))?.[1] ?? 'INVALID_INPUT'
  throw new WalletError(code, message.replace(/\.$/, ''))
}
