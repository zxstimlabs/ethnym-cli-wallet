import { mnemonicToSeedSync } from '@scure/bip39'
import { bytesToHex, type Hex } from 'viem'
import { HDKey, privateKeyToAccount } from 'viem/accounts'
import { decryptSecret } from '@/lib/ethnym-wallet'
import { sessionPassphrase, shamirAccount } from '@/lib/session-secrets'
import { DEFAULT_DERIVATION_PATH, hasPassphrase, isPasskeyWallet, isShamirWallet, walletPath } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { WalletError } from './errors'
import { strengthenKeystore } from './keystore-kdf'
import { revealPasskeyWalletSecret } from './passkey-wallet'
import { reportBeforeBlocking } from './progress'
import { withWalletErrors } from './wallets'

/**
 * The private key of exactly the account a wallet record is for: its key, or
 * its phrase's key on the record's path (with a hidden wallet's passphrase).
 * The ethnym agent holds only this, never a whole phrase. Checks the key's
 * address against the record, like unlockWallet() in ethnym-wallet.ts.
 */
export async function accountPrivateKey(wallet: Wallet, password: string, passphrase = ''): Promise<Hex> {
  let key: Hex
  if (isShamirWallet(wallet)) {
    const hd = withWalletErrors(() => shamirAccount(wallet)).getHdKey()
    if (!hd.privateKey) throw new WalletError('INVALID_INPUT', "This Shamir account has no private key")
    key = bytesToHex(hd.privateKey)
  } else if (isPasskeyWallet(wallet)) {
    await revealPasskeyWalletSecret(wallet)
    throw new WalletError('PASSKEY_UNSUPPORTED', 'Passkey wallets only unlock in the web wallet')
  } else {
    const hidden = hasPassphrase(wallet)
    const effective = passphrase || sessionPassphrase(wallet.id) || ''
    if (hidden && !effective) throw new WalletError('PASSWORD_REQUIRED', 'This hidden wallet needs its passphrase')
    await reportBeforeBlocking('Decrypting the keystore…')
    const secret = withWalletErrors(() => decryptSecret(wallet, password))
    if (secret.type === 'private-key') {
      key = secret.privateKey
    } else {
      const seed = mnemonicToSeedSync(secret.phrase, hidden ? effective : '')
      const hd = HDKey.fromMasterSeed(seed).derive(walletPath(wallet) ?? DEFAULT_DERIVATION_PATH)
      seed.fill(0)
      if (!hd.privateKey) throw new WalletError('INVALID_INPUT', 'This account has no private key')
      key = bytesToHex(hd.privateKey)
    }
  }
  if (privateKeyToAccount(key).address.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new WalletError('INVALID_SECRET', hasPassphrase(wallet) ? 'That passphrase opens a different wallet' : "This wallet's secret doesn't match its address")
  }
  // The password opened it: an older keystore is re-encrypted more strongly, once.
  await strengthenKeystore(wallet, password)
  return key
}
