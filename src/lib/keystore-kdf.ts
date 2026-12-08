import { createHash } from 'node:crypto'
import { Bytes, Keystore } from 'ox'
import { decryptSecret, secretToString } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, isShamirWallet } from '@/lib/wallet-meta'
import type { Wallet, WalletKeystore } from '@/types/wallet'
import { reportBeforeBlocking } from './progress'
import { readDoc, transact, writeDoc } from './store'
import { rewriteWallets, walletsWithAddress } from './wallet-table'

// The CLI encrypts keystores with scrypt at geth's standard cost: N = 2^18,
// r = 8, p = 1, so 256 MiB and about half a second per guess. The shared
// ethnym-wallet.ts makes PBKDF2 keystores (262,144 rounds of SHA-256), which a
// GPU tries far faster. A keystore is still a standard v3 keystore either way:
// other wallets, and the web wallet, open both.
//
// New wallets are made strong as they're saved. Older ones (and imported
// ones, which bring whatever their wallet used) are re-encrypted the next time
// their password unlocks or signs: every account that shares the keystore
// together, and the SSH and Touch ID links follow.

export const SCRYPT = { n: 262_144, r: 8, p: 1 } as const

type ScryptCost = { n: number; r: number; p: number }

let cost: ScryptCost = SCRYPT

/**
 * For tests: a cheaper cost, so each wallet a test makes doesn't take a
 * second and a half (useTempHome sets one). null puts SCRYPT back.
 */
export function setScryptCost(next: ScryptCost | null): void {
  cost = next ?? SCRYPT
}

type Crypto = WalletKeystore['crypto']

/** A wallet with a keystore: not a passkey or Shamir wallet, and with its crypto. */
export function hasKeystore(wallet: Wallet): wallet is WalletKeystore {
  return !isPasskeyWallet(wallet) && !isShamirWallet(wallet) && typeof wallet.crypto === 'object'
}

const cryptoOf = (wallet: Wallet): Crypto | undefined => (hasKeystore(wallet) ? wallet.crypto : undefined)

/**
 * The wallet's keystore as it's saved now. A copy held since (the app's list
 * of wallets, say) may still have the keystore from before it was
 * re-encrypted. A wallet that isn't saved is its own.
 */
export function savedKeystore(wallet: WalletKeystore): WalletKeystore {
  return walletsWithAddress(wallet.address).filter(hasKeystore).find((w) => w.id === wallet.id) ?? wallet
}

/** Identifies a keystore, shared by all its accounts: SHA-256 of its ciphertext. SSH and Touch ID links are found by it. */
export function ciphertextId(ciphertext: string): string {
  return createHash('sha256').update(ciphertext).digest('hex')
}

/** Whether a wallet's keystore is protected less than SCRYPT (or the tests' cost): PBKDF2, or scrypt with a lower cost or less memory. */
export function weakKdf(wallet: Wallet): boolean {
  const crypto = cryptoOf(wallet)
  if (!crypto) return false
  const params = crypto.kdfparams
  if (crypto.kdf !== 'scrypt' || !('n' in params)) return true
  return params.n < cost.n || params.r < cost.r
}

/**
 * The record with its secret encrypted again under SCRYPT, everything else as
 * it was (its id, meta, name, address, and fields this version doesn't
 * know). Checks the new keystore opens to the same secret before returning
 * it. Synchronous key derivation, about a second and a half: report first.
 * Throws the shared file's plain errors (a wrong password, say).
 */
export function strongerKeystore<W extends WalletKeystore>(record: W, password: string): W {
  const secret = decryptSecret(record, password)
  const [key, options] = Keystore.scrypt({ password, ...cost })
  const { crypto } = Keystore.encrypt(secret.type === 'private-key' ? secret.privateKey : Bytes.fromString(secret.phrase), key, options)
  const stronger = { ...record, crypto }
  if (secretToString(decryptSecret(stronger, password)) !== secretToString(secret)) {
    throw new Error("The re-encrypted keystore didn't open to the same secret")
  }
  return stronger
}

type Link = { keystore: string; boundTo?: string }

/** Rewrites the links found by the keystore id `from`, in a transaction already open. Writes nothing when there are none. */
function moveLinks(doc: 'ssh-links' | 'touchid-links', from: string, move: (link: Link) => Link): void {
  const links = readDoc<Link[]>(doc, [])
  if (links.some((l) => l.keystore === from)) writeDoc(doc, links.map((l) => (l.keystore === from ? move(l) : l)))
}

/**
 * Re-encrypts a saved wallet's keystore under SCRYPT when it's weaker
 * (weakKdf), now that its password is known. Every record holding the same
 * ciphertext (the wallet's accounts) gets the new one, and links found by the
 * old ciphertext's id move to the new id: a Touch ID link keeps the old id as
 * `boundTo`, which its encrypted password is bound to. All in one
 * transaction, which skips records another ethnym has changed since.
 *
 * Returns whether it re-encrypted. Never throws: what the caller is doing
 * (an unlock, a signature) goes on, and the keystore waits for next time.
 */
export async function strengthenKeystore(wallet: Wallet, password: string): Promise<boolean> {
  if (!hasKeystore(wallet) || !weakKdf(wallet)) return false
  const before = wallet.crypto
  try {
    // Only a keystore saved as it is: an out-of-date copy's was re-encrypted already, and one that isn't saved has nothing to write.
    if (savedKeystore(wallet).crypto.ciphertext !== before.ciphertext || !walletsWithAddress(wallet.address).some(hasKeystore)) return false
    await reportBeforeBlocking('Re-encrypting the keystore with stronger protection (scrypt), this once…')
    const after = strongerKeystore(wallet, password).crypto
    const [from, to] = [ciphertextId(before.ciphertext), ciphertextId(after.ciphertext)]
    return transact(() => {
      const changed = rewriteWallets((w) => (hasKeystore(w) && w.crypto.ciphertext === before.ciphertext ? { ...w, crypto: after } : undefined))
      if (!changed) return false
      moveLinks('ssh-links', from, (l) => ({ ...l, keystore: to }))
      moveLinks('touchid-links', from, (l) => ({ ...l, keystore: to, boundTo: l.boundTo ?? from }))
      return true
    })
  } catch {
    return false
  }
}
