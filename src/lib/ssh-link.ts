import { fromBase64, toBase64 } from '@/lib/crypto'
import { checkWalletAccess } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, isShamirWallet, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { ciphertextId, hasKeystore, savedKeystore } from './keystore-kdf'
import { addLog } from './logs'
import { WalletError } from './errors'
import { report, reportBeforeBlocking } from './progress'
import { listSshIdentities, type SshIdentity, sshAgentSocket, sshSign } from './ssh-agent'
import { readStore, updateStore } from './store'
import { withWalletErrors } from './wallets'

// Unlocking a wallet with a key in the user's ssh-agent. Linking stores the
// wallet's password encrypted with a key derived from the agent's signature
// over a random salt. Ed25519 and RSA signatures are deterministic, so the
// same key signs the same salt the same way next time and the password opens.
//
// The salt stays in ~/.ethnym, so a server reached with `ssh -A` (which can ask
// the forwarded agent to sign anything) still can't produce the signature
// without also reading this file. Links are local to this device: they're not
// part of the wallet record, exports or backups.

const CHALLENGE_PREFIX = new TextEncoder().encode('ethnym ssh-agent unlock v1\n')
const HKDF_INFO = new TextEncoder().encode('ethnym wallet password')

export type SshLink = {
  /** SHA-256 of the keystore's ciphertext: the same for every account of the wallet. */
  keystore: string
  /** The wallet as it was when linked, for listing. */
  label: string
  address: string
  key: { fingerprint: string; type: string; comment: string }
  salt: string
  iv: string
  /** The password, AES-256-GCM. */
  data: string
  createdAt: string
}

export type SshLinkSummary = Pick<SshLink, 'label' | 'address' | 'createdAt'> & { key: SshLink['key'] }

/**
 * Identifies a wallet's keystore, shared by all of its accounts: the keystore
 * saved now, so a copy held from before it was re-encrypted (keystore-kdf.ts)
 * still finds its links.
 */
export function keystoreId(wallet: Wallet): string {
  if (!hasKeystore(wallet)) throw new WalletError('INVALID_INPUT', `${walletLabel(wallet)} has no password to link`)
  return ciphertextId(savedKeystore(wallet).crypto.ciphertext)
}

async function loadLinks(): Promise<SshLink[]> {
  return readStore<SshLink[]>('ssh-links', [])
}

async function wrappingKey(signature: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', signature, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

function challenge(salt: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(CHALLENGE_PREFIX.length + salt.length)
  out.set(CHALLENGE_PREFIX)
  out.set(salt, CHALLENGE_PREFIX.length)
  return out
}

/** Picks the key to link: the one matching `query` (fingerprint or comment), or the only usable one. */
export async function pickSshKey(query?: string, socketPath?: string): Promise<SshIdentity> {
  const identities = await listSshIdentities(socketPath)
  if (query) {
    const match = identities.find((k) => k.fingerprint === query || k.fingerprint === `SHA256:${query}` || k.comment === query)
    if (!match) throw new WalletError('SSH_KEY_NOT_FOUND', `No key in the ssh-agent matches "${query}"`, { hint: 'Run `ethnym ssh keys` to list them.' })
    if (!match.deterministic) throw unsupported(match)
    return match
  }
  const usable = identities.filter((k) => k.deterministic)
  if (usable.length === 1) return usable[0]!
  if (usable.length === 0) {
    throw new WalletError('SSH_KEY_NOT_FOUND', 'The ssh-agent has no Ed25519 or RSA key', {
      hint: identities.length ? 'ECDSA and security-key signatures change every time, so they can\'t unlock a wallet.' : 'Add one with `ssh-add`.',
    })
  }
  throw new WalletError('INVALID_INPUT', `The ssh-agent has ${usable.length} usable keys: pick one with --key`, {
    hint: usable.map((k) => `${k.fingerprint} ${k.comment}`).join(', '),
  })
}

function unsupported(key: SshIdentity) {
  return new WalletError('SSH_KEY_UNSUPPORTED', `${key.type} signatures change every time, so they can't unlock a wallet`, {
    hint: 'Use an Ed25519 or RSA key.',
  })
}

/**
 * Links a wallet to an ssh-agent key: checks the password, signs a fresh salt
 * twice to be sure the signature repeats, and saves the encrypted password.
 */
export async function linkSshKey(wallet: Wallet, password: string, key: SshIdentity, socketPath?: string): Promise<SshLinkSummary> {
  const id = keystoreId(wallet)
  await reportBeforeBlocking('Checking the password…')
  await withWalletErrors(() => checkWalletAccess(wallet, password))
  report('Asking your ssh-agent to sign a test message, twice, to check it repeats…')
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const first = await sshSign(key, challenge(salt), socketPath)
  const second = await sshSign(key, challenge(salt), socketPath)
  if (toBase64(first) !== toBase64(second)) throw unsupported(key)

  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrappingKey(first, salt), new TextEncoder().encode(password))
  const link: SshLink = {
    keystore: id,
    label: walletLabel(wallet),
    address: wallet.address,
    key: { fingerprint: key.fingerprint, type: key.type, comment: key.comment },
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
    createdAt: new Date().toISOString(),
  }
  await updateStore<SshLink[]>('ssh-links', [], (links) => [...links.filter((l) => l.keystore !== id), link])
  await addLog({ action: 'ssh.link', text: `Linked ${link.label} to the ssh-agent key ${key.fingerprint}: ${wallet.address}`, wallets: [wallet] })
  return summarizeLink(link)
}

export async function unlinkSshKey(wallet: Wallet): Promise<boolean> {
  const id = keystoreId(wallet)
  let removed = false
  await updateStore<SshLink[]>('ssh-links', [], (links) => {
    const rest = links.filter((l) => l.keystore !== id)
    removed = rest.length !== links.length
    return rest
  })
  if (removed) await addLog({ action: 'ssh.unlink', text: `Unlinked ${walletLabel(wallet)} from its ssh-agent key: ${wallet.address}`, wallets: [wallet] })
  return removed
}

export async function listSshLinks(): Promise<SshLinkSummary[]> {
  return (await loadLinks()).map(summarizeLink)
}

function summarizeLink({ label, address, createdAt, key }: SshLink): SshLinkSummary {
  return { label, address, createdAt, key }
}

/**
 * The wallet's password from its linked ssh-agent key, or undefined when it
 * isn't linked or the key isn't in the agent right now (the caller then asks
 * another way).
 */
export async function passwordFromSshAgent(wallet: Wallet, socketPath = sshAgentSocket()): Promise<string | undefined> {
  if (!socketPath || isPasskeyWallet(wallet) || isShamirWallet(wallet)) return undefined
  let id: string
  try {
    id = keystoreId(wallet)
  } catch {
    return undefined
  }
  const link = (await loadLinks()).find((l) => l.keystore === id)
  if (!link) return undefined
  const key = (await listSshIdentities(socketPath).catch(() => [])).find((k) => k.fingerprint === link.key.fingerprint)
  if (!key) return undefined
  const salt = fromBase64(link.salt)
  report(`Unlocking with your SSH key (${link.key.comment || link.key.fingerprint})…`)
  const signature = await sshSign(key, challenge(salt), socketPath)
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(link.iv) },
      await wrappingKey(signature, salt),
      fromBase64(link.data),
    )
    return new TextDecoder().decode(plain)
  } catch {
    // The key signs differently than when linked; fall back to another way.
    return undefined
  }
}
