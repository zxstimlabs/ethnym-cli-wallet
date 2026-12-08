import { fromBase64, toBase64 } from '@/lib/crypto'
import { checkWalletAccess } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, isShamirWallet, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { addLog } from './logs'
import { WalletError } from './errors'
import { report, reportBeforeBlocking } from './progress'
import { keystoreId } from './ssh-link'
import { readStore, updateStore } from './store'
import { createTouchIdKey, requireTouchId, touchIdAgree } from './touchid'
import { withWalletErrors } from './wallets'

// Unlocking a wallet with Touch ID. Linking makes a key in the Mac's Secure
// Enclave that only works after Touch ID, and stores the wallet's password
// encrypted to it: ECDH between that key and a throwaway key gives the AES key,
// and only the throwaway key's public half is kept. Unlocking asks the Secure
// Enclave for the same ECDH result, and it asks for a finger first.
//
// The Secure Enclave never lets its key out, so a copy of ~/.ethnym is useless
// on another Mac, and nothing running as the user can skip the finger. Links
// stay on this device, like SSH links: they're not part of the wallet record,
// exports or backups. The keystore is unchanged, so the password still works.

const HKDF_INFO = new TextEncoder().encode('ethnym touch id unlock v1')
const FILE = 'touchid-links'
const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const

export type TouchIdLink = {
  /** SHA-256 of the keystore's ciphertext: the same for every account of the wallet. */
  keystore: string
  /** The wallet as it was when linked, for listing. */
  label: string
  address: string
  /** The Secure Enclave key's handle: an encrypted blob only this Mac's Secure Enclave can use. */
  key: string
  /** The throwaway key's public half (P-256, uncompressed). */
  peer: string
  /** Whether an Apple Watch or the Mac's login password can stand in for Touch ID. */
  allowMacPassword: boolean
  salt: string
  iv: string
  /** The password, AES-256-GCM, bound to `boundTo` (or `keystore`) as its associated data. */
  data: string
  createdAt: string
  /**
   * The keystore id the password was encrypted with, when the keystore has
   * been re-encrypted since (keystore-kdf.ts) and `keystore` is its new id.
   */
  boundTo?: string
}

export type TouchIdLinkSummary = Pick<TouchIdLink, 'label' | 'address' | 'allowMacPassword' | 'createdAt'>

async function loadLinks(): Promise<TouchIdLink[]> {
  return readStore<TouchIdLink[]>(FILE, [])
}

async function wrappingKey(secret: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO }, material, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
}

/** A throwaway key pair's public half, and its ECDH secret with `publicKey`. Its private half is dropped. */
async function agreeWithThrowaway(publicKey: Uint8Array): Promise<{ peer: Uint8Array; secret: Uint8Array<ArrayBuffer> }> {
  const pair = await crypto.subtle.generateKey(P256, false, ['deriveBits'])
  const theirs = await crypto.subtle.importKey('raw', publicKey as Uint8Array<ArrayBuffer>, P256, false, [])
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, pair.privateKey, 256))
  return { peer: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), secret }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

/**
 * Links a wallet to Touch ID: checks the password, makes the Secure Enclave
 * key, and asks for a finger once, to be sure the key answers before the
 * encrypted password is saved.
 */
export async function linkTouchId(wallet: Wallet, password: string, { allowMacPassword = false } = {}): Promise<TouchIdLinkSummary> {
  const id = keystoreId(wallet)
  const label = walletLabel(wallet)
  await requireTouchId({ allowPassword: allowMacPassword })
  await reportBeforeBlocking('Checking the password…')
  await withWalletErrors(() => checkWalletAccess(wallet, password))
  report('Making a key in the Secure Enclave…')
  const key = await createTouchIdKey(allowMacPassword)
  const { peer, secret } = await agreeWithThrowaway(key.publicKey)
  report('Touch the sensor to finish linking…')
  const check = await touchIdAgree(key.handle, peer, { allowPassword: allowMacPassword, reason: `link ${label} to Touch ID` })
  if (!sameBytes(check, secret)) throw new WalletError('TOUCHID_UNAVAILABLE', "The Secure Enclave's answer didn't match, so nothing was linked")

  const salt = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) },
    await wrappingKey(secret, salt),
    new TextEncoder().encode(password),
  )
  secret.fill(0)
  const link: TouchIdLink = {
    keystore: id,
    label,
    address: wallet.address,
    key: toBase64(key.handle),
    peer: toBase64(peer),
    allowMacPassword,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
    createdAt: new Date().toISOString(),
  }
  await updateStore<TouchIdLink[]>(FILE, [], (links) => [...links.filter((l) => l.keystore !== id), link])
  await addLog({ action: 'touchid.link', text: `Linked ${label} to Touch ID${allowMacPassword ? ' (the Mac password works too)' : ''}: ${wallet.address}`, wallets: [wallet] })
  return summarizeLink(link)
}

/** Removes a wallet's Touch ID link. Without its handle, the Secure Enclave key can never be used again. */
export async function unlinkTouchId(wallet: Wallet): Promise<boolean> {
  const id = keystoreId(wallet)
  let removed = false
  await updateStore<TouchIdLink[]>(FILE, [], (links) => {
    const rest = links.filter((l) => l.keystore !== id)
    removed = rest.length !== links.length
    return rest
  })
  if (removed) await addLog({ action: 'touchid.unlink', text: `Unlinked ${walletLabel(wallet)} from Touch ID: ${wallet.address}`, wallets: [wallet] })
  return removed
}

export async function listTouchIdLinks(): Promise<TouchIdLinkSummary[]> {
  return (await loadLinks()).map(summarizeLink)
}

function summarizeLink({ label, address, allowMacPassword, createdAt }: TouchIdLink): TouchIdLinkSummary {
  return { label, address, allowMacPassword, createdAt }
}

async function findLink(wallet: Wallet): Promise<TouchIdLink | undefined> {
  if (isPasskeyWallet(wallet) || isShamirWallet(wallet)) return undefined
  let id: string
  try {
    id = keystoreId(wallet)
  } catch {
    return undefined
  }
  return (await loadLinks()).find((l) => l.keystore === id)
}

/** Whether the wallet has a Touch ID link. Asks nobody anything. */
export async function hasTouchIdLink(wallet: Wallet): Promise<boolean> {
  return (await findLink(wallet).catch(() => undefined)) !== undefined
}

/**
 * The wallet's password through Touch ID, or undefined when it has no link.
 * The prompt says ETHnym is trying to `purpose`: "unlock Main" unless the
 * caller says what the password is for (unlockPurpose, for an unlock).
 * Throws TOUCHID_CANCELLED, TOUCHID_TIMEOUT, TOUCHID_UNAVAILABLE or
 * TOUCHID_LINK_BROKEN when Touch ID doesn't give it, so the caller can ask
 * for the password instead.
 */
export async function passwordFromTouchId(wallet: Wallet, purpose?: string): Promise<string | undefined> {
  const link = await findLink(wallet)
  if (!link) return undefined
  const label = walletLabel(wallet)
  report(`Waiting for Touch ID to unlock ${label}…`)
  const secret = await touchIdAgree(fromBase64(link.key), fromBase64(link.peer), { allowPassword: link.allowMacPassword, reason: purpose ?? `unlock ${label}` })
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(link.iv), additionalData: new TextEncoder().encode(link.boundTo ?? link.keystore) },
      await wrappingKey(secret, fromBase64(link.salt)),
      fromBase64(link.data),
    )
    return new TextDecoder().decode(plain)
  } catch {
    throw new WalletError('TOUCHID_LINK_BROKEN', `${label}'s Touch ID link no longer decrypts its password`, {
      hint: 'Link again with `ethnym touchid link`.',
    })
  } finally {
    secret.fill(0)
  }
}
