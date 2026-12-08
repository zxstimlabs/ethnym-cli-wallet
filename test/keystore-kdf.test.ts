import { expect, test } from 'bun:test'
import { Keystore } from 'ox'
import { accountPrivateKey } from '../src/lib/account-key'
import { encryptPrivateKey, encryptSecretPhrase } from '../src/lib/ethnym-wallet'
import { ciphertextId, hasKeystore, SCRYPT, setScryptCost, strengthenKeystore, weakKdf } from '../src/lib/keystore-kdf'
import { walletSigner } from '../src/lib/signer'
import { readDoc, writeDoc } from '../src/lib/store'
import { allWallets, insertWallets } from '../src/lib/wallet-table'
import { addAccount, encryptKeystore, importKeystores, importSecretWallet, resolveWallet } from '../src/lib/wallets'
import type { WalletKeystore } from '../src/types/wallet'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, expectValue, SLOW_TEST_MS, TEST_SCRYPT, useTempHome } from './helpers'

useTempHome()

const keystores = () => allWallets().filter(hasKeystore)

/** A wallet as an older ethnym, the web wallet or a restored backup saved it: PBKDF2. */
function savePbkdf2Wallet(): WalletKeystore {
  const record = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Old')
  insertWallets([record])
  return record
}

test('new and imported wallets are saved with scrypt, not PBKDF2', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  const [saved] = keystores()
  expect(saved!.crypto.kdf).toBe('scrypt')
  expect(saved!.crypto.kdfparams).toMatchObject({ n: TEST_SCRYPT.n, r: TEST_SCRYPT.r, p: TEST_SCRYPT.p })
  expect(weakKdf(saved!)).toBe(false)
  // The password still opens it, to the same account.
  expect(await accountPrivateKey((await resolveWallet()).wallet, 'pw')).toBeString()
})

test("at the real cost: N 2^18, r 8, p 1, geth's standard", async () => {
  setScryptCost(null)
  try {
    await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Key', password: 'pw' })
    expect(keystores()[0]!.crypto.kdfparams).toMatchObject({ n: SCRYPT.n, r: SCRYPT.r, p: SCRYPT.p, dklen: 32 })
  } finally {
    setScryptCost(TEST_SCRYPT)
  }
}, SLOW_TEST_MS)

test('an older PBKDF2 keystore is re-encrypted when its password unlocks it, every account together, links following', async () => {
  const old = savePbkdf2Wallet()
  const { wallet } = await resolveWallet(ANVIL[0])
  await addAccount(wallet, 'pw')
  // addAccount re-encrypted already; put the PBKDF2 keystore back on both, to unlock from there.
  const { rewriteWallets } = await import('../src/lib/wallet-table')
  rewriteWallets((w) => (hasKeystore(w) ? { ...w, crypto: old.crypto } : undefined))
  const before = keystores()
  const oldId = ciphertextId(old.crypto.ciphertext)
  writeDoc('ssh-links', [{ keystore: oldId, label: 'Old' }])
  writeDoc('touchid-links', [{ keystore: oldId, label: 'Old' }, { keystore: 'other', label: 'Other' }])

  const key = await accountPrivateKey((await resolveWallet(ANVIL[1])).wallet, 'pw')
  expect(key).toBe(ANVIL_KEY_1)
  const after = keystores()
  expect(after.map((w) => w.address)).toEqual([ANVIL[0], ANVIL[1]])
  expect(after.map((w) => w.crypto.kdf)).toEqual(['scrypt', 'scrypt'])
  // Still one keystore: both accounts hold the same new ciphertext, the rest of each record as it was.
  expect(after[0]!.crypto.ciphertext).toBe(after[1]!.crypto.ciphertext)
  expect(after.map((w) => ({ ...w, crypto: undefined }))).toEqual(before.map((w) => ({ ...w, crypto: undefined })))
  const newId = ciphertextId(after[0]!.crypto.ciphertext)
  expectValue(readDoc('ssh-links', [])).toEqual([{ keystore: newId, label: 'Old' }])
  expectValue(readDoc('touchid-links', [])).toEqual([
    { keystore: newId, label: 'Old', boundTo: oldId },
    { keystore: 'other', label: 'Other' },
  ])
  // The password opens the new keystore, and nothing changes the second time.
  expect(await accountPrivateKey((await resolveWallet(ANVIL[1])).wallet, 'pw')).toBe(ANVIL_KEY_1)
  expect(keystores()[0]!.crypto.ciphertext).toBe(after[0]!.crypto.ciphertext)
})

test('signing with the password re-encrypts it too', async () => {
  savePbkdf2Wallet()
  const signer = await walletSigner((await resolveWallet(ANVIL[0])).wallet, { password: 'pw', noAgent: true })
  expect(signer.address).toBe(ANVIL[0])
  expect(keystores()[0]!.crypto.kdf).toBe('scrypt')
})

test("a plain v3 keystore from another wallet is saved with scrypt when it's weaker; a strong one stays as it came", async () => {
  const weak = encryptPrivateKey(ANVIL_KEY_1, 'pw', 'x')
  const { meta: _meta, name: _name, address: _address, ...plain } = weak
  await importKeystores(plain, { name: 'Weak', password: async () => 'pw' })
  expect(keystores()[0]!.crypto.kdf).toBe('scrypt')

  const [key, options] = Keystore.scrypt({ password: 'pw', n: 2 * TEST_SCRYPT.n, r: 8, p: 1 })
  const strong = Keystore.encrypt('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', key, options)
  await importKeystores(strong, { name: 'Strong', password: async () => 'pw' })
  expect(keystores()[1]!.crypto).toEqual(strong.crypto)
})

test("re-encrypting never fails what it's part of: a wrong password, or a keystore changed since, leaves things as they are", async () => {
  const old = savePbkdf2Wallet()
  expect(await strengthenKeystore(old, 'wrong')).toBe(false)
  expect(keystores()[0]!.crypto).toEqual(old.crypto)
  // Another ethnym re-encrypted it first: this copy's ciphertext is gone, so nothing is written.
  expect(await strengthenKeystore(old, 'pw')).toBe(true)
  const now = keystores()[0]!.crypto
  expect(await strengthenKeystore(old, 'pw')).toBe(false)
  expect(keystores()[0]!.crypto).toEqual(now)
})

test('`keystore encrypt` writes scrypt keystores too, and saves nothing', async () => {
  const record = await encryptKeystore(ANVIL_KEY_1, 'pw', 'File')
  expect(record.crypto.kdf).toBe('scrypt')
  expect(record.address).toBe(ANVIL[1])
  expect(allWallets()).toEqual([])
})

test('a wallet with no links gets no link documents', async () => {
  const old = savePbkdf2Wallet()
  expect(await strengthenKeystore(old, 'pw')).toBe(true)
  expect(readDoc<unknown>('ssh-links', 'none')).toBe('none')
  expect(readDoc<unknown>('touchid-links', 'none')).toBe('none')
})
