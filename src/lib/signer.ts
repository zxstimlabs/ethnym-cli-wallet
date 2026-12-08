import { type Address, getAddress, type Hex, type LocalAccount, parseSignature, serializeTransaction, type SignedAuthorization, type TransactionSerializable, type TransactionSerializableEIP1559 } from 'viem'
import { toAccount } from 'viem/accounts'
import { unlockWallet } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, needsPassword, walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { agentRequest, unwrap } from './agent/client'
import { type SafeTx, safeTxToJson } from './safe/safe-tx'
import { type Batch, batchToJson, signBatchWith } from './batch'
import { signAuthorizationWith, signDelegationWith } from './delegates'
import { WalletError } from './errors'
import { strengthenKeystore } from './keystore-kdf'
import { NOT_INTERACTIVE_HINT, type PasswordSource, readPassword } from './password'
import { report, reportBeforeBlocking } from './progress'
import { confirmPrefs } from './settings-store'
import { passwordFromSshAgent } from './ssh-link'
import { hasTouchIdLink } from './touchid-link'
import { withWalletErrors } from './wallets'

export type SignerOptions = PasswordSource & {
  /** The password itself, from the interactive UI's own field. */
  password?: string | undefined
  /** A hidden wallet's passphrase. */
  passphrase?: string | undefined
  /** For the agent's confirmation dialog: the token being sent. */
  hint?: { symbol?: string | undefined; decimals?: number | undefined }
  /** Open the wallet here even if the agent holds it: the agent signs only transactions, not messages. */
  noAgent?: boolean | undefined
}

/** A signature can wait for the person at the desktop (--confirm). */
const AGENT_SIGN_TIMEOUT_MS = 150_000

/** A wallet's signing account: how it signs, and its delegation changes (EIP-7702). */
export type WalletSigner = LocalAccount & {
  via: 'agent' | 'password'
  /**
   * Signs a change to the account's delegation: an EIP-1559 transaction to
   * itself, which gets an authorization for `contract` (or the zero address,
   * to remove it). Returns the signed transaction carrying it.
   */
  signDelegation(transaction: TransactionSerializableEIP1559, contract: Address): Promise<Hex>
  /**
   * Signs an authorization on its own, for the gas station's transaction to
   * carry: to `contract` (or the zero address, to remove the delegation), for
   * one chain, at the account's current nonce.
   */
  signAuthorizationFor(authorization: AuthorizationRequest): Promise<SignedAuthorization>
  /** Signs a batch of calls for the account's delegation (Calibur or Ambire) to run, sent by the gas station. */
  signBatch(batch: Batch): Promise<Hex>
}

export type AuthorizationRequest = { contract: Address; chainId: number; nonce: number }

/**
 * An account that signs for a wallet. If the ethnym agent holds it (`ethnym
 * unlock`), the agent signs and the key never enters this process. Otherwise
 * the wallet is opened with its password: --password-file, ETHNYM_PASSWORD, a
 * linked SSH key, Touch ID, or a prompt at a terminal.
 */
export async function walletSigner(wallet: Wallet, options: SignerOptions = {}): Promise<WalletSigner> {
  const status = options.noAgent ? undefined : await agentRequest({ type: 'status' }).catch(() => undefined)
  const held = status?.ok ? status.keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase()) : undefined
  if (held) {
    const address = wallet.address as Address
    return {
      ...agentAccount(address, options.hint, held.confirm),
      via: 'agent',
      signDelegation: (transaction, contract) => agentDelegation(address, held.confirm, transaction, contract),
      signAuthorizationFor: (authorization) => agentAuthorization(address, held.confirm, authorization),
      signBatch: (batch) => agentBatch(address, held.confirm, batch, options.hint),
    }
  }

  if (isPasskeyWallet(wallet)) {
    throw new WalletError('PASSKEY_UNSUPPORTED', `${walletLabel(wallet)} is a passkey wallet, which only the web wallet can unlock`)
  }
  const password = !needsPassword(wallet) ? '' : (options.password ?? (await readPassword(options, walletLabel(wallet), wallet)))
  if (needsPassword(wallet)) await reportBeforeBlocking(`Decrypting ${walletLabel(wallet)}'s keystore…`)
  const account = (await withWalletErrors(() => unlockWallet(wallet, password, options.passphrase ?? ''))) as LocalAccount
  // The password opened it: an older keystore is re-encrypted more strongly, once.
  await strengthenKeystore(wallet, password)
  return Object.assign(account, {
    via: 'password' as const,
    signDelegation: (transaction: TransactionSerializableEIP1559, contract: Address) => signDelegationWith(account, transaction, contract),
    signAuthorizationFor: (authorization: AuthorizationRequest) => signAuthorizationWith(account, authorization),
    signBatch: (batch: Batch) => signBatchWith(account, batch),
  })
}

/** What the agent is waiting for, as a progress message. */
async function agentWait(confirm: boolean, what: string): Promise<void> {
  report(
    !confirm
      ? `Signing ${what} with the ethnym agent…`
      : (await confirmPrefs()).style === 'touchid'
        ? `Waiting for you to approve ${what} with Touch ID…`
        : `Waiting for you to approve ${what} in the desktop dialog…`,
  )
}

/** An authorization the ethnym agent signs, for another wallet's transaction to carry. */
async function agentAuthorization(address: Address, confirm: boolean, authorization: AuthorizationRequest): Promise<SignedAuthorization> {
  await agentWait(confirm, 'the delegation')
  const response = await agentRequest({ type: 'sign-authorization', address, ...authorization }, { timeoutMs: AGENT_SIGN_TIMEOUT_MS })
  const { r, s, yParity } = parseSignature(unwrap(response).signed as Hex)
  return { address: getAddress(authorization.contract), chainId: authorization.chainId, nonce: authorization.nonce, r, s, yParity: yParity ?? 0 }
}

/** A batch the ethnym agent signs: it checks and describes the calls itself. */
async function agentBatch(address: Address, confirm: boolean, batch: Batch, hint: SignerOptions['hint']): Promise<Hex> {
  await agentWait(confirm, 'the batch')
  const response = await agentRequest({ type: 'sign-batch', address, batch: batchToJson(batch), hint }, { timeoutMs: AGENT_SIGN_TIMEOUT_MS })
  return unwrap(response).signed as Hex
}

/** A delegation change the ethnym agent signs: it checks and describes the transaction itself. */
async function agentDelegation(address: Address, confirm: boolean, transaction: TransactionSerializableEIP1559, contract: Address): Promise<Hex> {
  await agentWait(confirm, 'the delegation')
  const response = await agentRequest({ type: 'sign-delegation', address, transaction: serializeTransaction(transaction), contract }, { timeoutMs: AGENT_SIGN_TIMEOUT_MS })
  return unwrap(response).signed as Hex
}

/** What the agent's account answers to anything but a transaction or a Safe transaction. */
async function unsupported(): Promise<never> {
  throw new WalletError('INVALID_INPUT', 'The ethnym agent only signs transactions')
}

/** An account whose transactions the ethnym agent signs. */
function agentAccount(address: Address, hint: SignerOptions['hint'], confirm: boolean): LocalAccount {
  return toAccount({
    address,
    signMessage: unsupported,
    // Only a Safe transaction, sent as its fields: the agent describes it and works out the hash itself.
    async signTypedData(typed) {
      const domain = typed.domain as { chainId?: number | bigint; verifyingContract?: Address } | undefined
      const keys = Object.keys(domain ?? {}).toSorted().join(',')
      if (typed.primaryType !== 'SafeTx' || keys !== 'chainId,verifyingContract' || !domain?.verifyingContract) return unsupported()
      report(
        !confirm
          ? 'Signing the Safe transaction with the ethnym agent…'
          : (await confirmPrefs()).style === 'touchid'
            ? 'Waiting for you to approve the Safe transaction with Touch ID…'
            : 'Waiting for you to approve the Safe transaction in the desktop dialog…',
      )
      const response = await agentRequest(
        {
          type: 'sign-safe-tx',
          address,
          chainId: Number(domain.chainId),
          safe: domain.verifyingContract,
          tx: safeTxToJson(typed.message as unknown as SafeTx),
          hint,
        },
        { timeoutMs: AGENT_SIGN_TIMEOUT_MS },
      )
      return unwrap(response).signed as `0x${string}`
    },
    async signTransaction(transaction) {
      report(
        !confirm
          ? 'Signing with the ethnym agent…'
          : (await confirmPrefs()).style === 'touchid'
            ? 'Waiting for you to approve it with Touch ID…'
            : 'Waiting for you to approve it in the desktop dialog…',
      )
      const response = await agentRequest(
        { type: 'sign-transaction', address, transaction: serializeTransaction(transaction as TransactionSerializable), hint },
        { timeoutMs: AGENT_SIGN_TIMEOUT_MS },
      )
      return unwrap(response).signed as `0x${string}`
    },
  })
}

/**
 * Whether a wallet can sign without anyone typing its password: it's held by
 * the ethnym agent, ETHNYM_PASSWORD is set, its SSH key is loaded, it has a
 * Touch ID link, or it's a session wallet whose secret is in memory. The UI
 * asks for a password only when this is false.
 */
export async function signsWithoutPassword(wallet: Wallet): Promise<boolean> {
  return (await signsWithout(wallet)) !== null
}

/**
 * For a caller that can't ask for passwords (the CLI without a terminal or a
 * password file): the wallets that sign without one, and the locked ones,
 * which need it. The app and the menus ask in their own fields instead.
 */
export async function readyToSign(wallets: Wallet[]): Promise<{ ready: Wallet[]; locked: Wallet[] }> {
  const checked = await Promise.all(wallets.map(async (wallet) => ({ wallet, ready: await signsWithoutPassword(wallet) })))
  return { ready: checked.filter((c) => c.ready).map((c) => c.wallet), locked: checked.filter((c) => !c.ready).map((c) => c.wallet) }
}

/**
 * The error for signers here that all need a password no one can type: they
 * stay locked, and nobody else here can sign.
 */
export function lockedSignersError(locked: Wallet[]): WalletError {
  const names = locked.map((w) => walletLabel(w)).join(' and ')
  return new WalletError('PASSWORD_REQUIRED', `${names} ${locked.length === 1 ? 'needs its' : 'need their'} password, and no other signer here can sign`, { hint: NOT_INTERACTIVE_HINT })
}

/**
 * How the wallet signs without a typed password, or null when it needs one:
 * 'touchid' tells a UI that a cancelled Touch ID prompt can fall back to the password.
 */
export async function signsWithout(wallet: Wallet): Promise<'no-password' | 'agent' | 'env' | 'ssh' | 'touchid' | null> {
  if (!needsPassword(wallet)) return isPasskeyWallet(wallet) ? null : 'no-password'
  const status = await agentRequest({ type: 'status' }).catch(() => undefined)
  if (status?.ok && status.keys?.some((k) => k.address.toLowerCase() === wallet.address.toLowerCase())) return 'agent'
  if (process.env.ETHNYM_PASSWORD) return 'env'
  if ((await passwordFromSshAgent(wallet).catch(() => undefined)) !== undefined) return 'ssh'
  return (await hasTouchIdLink(wallet)) ? 'touchid' : null
}
