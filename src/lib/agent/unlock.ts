import { getAddress } from 'viem'
import type { Wallet } from '@/types/wallet'
import { walletLabel } from '@/lib/wallet-meta'
import { accountPrivateKey } from '../account-key'
import { WalletError } from '../errors'
import { report } from '../progress'
import { agentRequest, ensureAgent, unwrap } from './client'
import { CONFIRM_TIMEOUT_SECONDS } from './confirm'
import { type AgentKey, lifetimeText } from './protocol'

export type UnlockOptions = {
  /** How long the agent keeps the key, or null until `ethnym lock`. */
  lifetimeSeconds: number | null
  /** Ask at the desktop before each signature. */
  confirm: boolean
}

/**
 * What an unlock grants, for its Touch ID prompt ("ETHnym is trying to …"): the
 * same "unlock Main" for one signature and for agents signing without asking
 * until locked would let one stand in for the other.
 */
export function unlockPurpose(label: string, { lifetimeSeconds, confirm }: UnlockOptions): string {
  const until = lifetimeSeconds === null ? 'until you lock it' : `for ${lifetimeText(lifetimeSeconds)}`
  return `let agents sign with ${label} ${until}, ${confirm ? 'asking you before each signature' : 'without asking you before each signature'}`
}

/**
 * Unlocks a wallet in the ethnym agent, for the CLI, the menus and the app:
 * works out its key from the password, starts the agent if it isn't running,
 * hands the key over, and returns what the agent now holds for it.
 */
export async function unlockInAgent(wallet: Wallet, password: string, { lifetimeSeconds, confirm }: UnlockOptions): Promise<AgentKey> {
  const label = walletLabel(wallet)
  const privateKey = await accountPrivateKey(wallet, password)
  await ensureAgent()
  // The agent was just started, or found running: telling the person to
  // unlock would ask for what they just did.
  const stopped = () =>
    new WalletError('AGENT_UNAVAILABLE', `The ethnym agent stopped before it took ${label}'s key, so nothing is unlocked`, {
      retryable: true,
      hint: '`ethnym agent status` shows whether an agent runs and what it holds. Unlocking again starts a new one.',
    })
  const held = unwrap(await agentRequest({ type: 'status' }), stopped).keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
  // The agent asks at the desktop before an unlock stops it asking before each signature.
  report(
    held?.confirm && !confirm
      ? `Asking at the desktop first: ${label} asks before each signature, and this unlock would stop that…`
      : 'Handing the key to the ethnym agent…',
  )
  unwrap(
    await agentRequest(
      { type: 'add', address: getAddress(wallet.address), label, privateKey, lifetimeSeconds, confirm },
      { timeoutMs: (CONFIRM_TIMEOUT_SECONDS + 30) * 1000 },
    ),
    stopped,
  )
  const status = unwrap(await agentRequest({ type: 'status' }), stopped)
  const key = status.keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
  if (!key) throw new WalletError('AGENT_UNAVAILABLE', `The agent dropped ${label}'s key`, { retryable: true })
  return key
}
