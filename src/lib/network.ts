import { type Address, BaseError, createPublicClient, getAddress, http, type HttpTransport, isAddress, type PublicClient, RpcRequestError } from 'viem'
import { mainnet } from 'viem/chains'
import { normalize } from 'viem/ens'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { plainText } from './plain-text'
import { apiKeyIn, freeAllowanceFor, noteResponse } from './rpc-usage'
import { hostOf, report } from './progress'
import { assertOnline, rpcUrlFor } from './settings-store'

/** JSON-RPC error codes for a node that's busy or failing, not refusing the request: asking again may work. */
const TRANSIENT_CODES = new Set([-32603, -32005, -32002])

/**
 * Turns viem's transport and RPC errors into coded ones: OUT_OF_CREDITS and
 * KEY_REJECTED from zxstim-rpc's paid route; else an RPC_ERROR, in the node's
 * own words when it refused the request ("nonce too low"), which asking again
 * won't change, and retryable when the RPC couldn't be reached or was busy.
 */
export async function rpc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    // Outside viem's own errors, a client call throws when it can't read what
    // the RPC sent: BigInt("-0x1") for a balance, a formatter given an object.
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new WalletError('RPC_ERROR', `The RPC sent a result ethnym can't read (${error.message})`, {
        retryable: false,
        hint: 'The RPC may be broken or not an Ethereum node. If it keeps happening, use another one: `ethnym rpc add`.',
      })
    }
    if (!(error instanceof BaseError)) throw error
    const failed = error.walk((e) => typeof (e as { status?: unknown }).status === 'number') as (BaseError & { status: number; url?: string }) | null
    if (failed?.status === 402) {
      throw new WalletError('OUT_OF_CREDITS', 'The zxstim-rpc account is out of credits', {
        hint: 'Buy more with `ethnym rpc pay` (it says how long the server takes to count a payment), or use the free tier again: `ethnym rpc logout`.',
      })
    }
    if (failed?.status === 401 && failed.url && apiKeyIn(failed.url)) {
      throw new WalletError('KEY_REJECTED', "zxstim-rpc doesn't know this device's API key: it was revoked, or never registered", {
        hint: 'Sign in again: `ethnym rpc login`. Or use the free tier: `ethnym rpc logout`.',
      })
    }
    const refused = nodeRefusal(error)
    // What the RPC said is shown as plain text: a hostile one could send escape sequences for the terminal.
    if (refused) throw new WalletError('RPC_ERROR', `${refused.host} says: ${plainText(refused.reason)}`, { retryable: false })
    throw new WalletError('RPC_ERROR', plainText(error.shortMessage, 500), { retryable: true, ...refusalHint(error) })
  }
}

/**
 * The node's own reason for refusing a request, which viem keeps in the
 * details under a generic message ("Missing or invalid parameters"). Not for
 * a node that's busy or failing (TRANSIENT_CODES).
 */
export function nodeRefusal(error: BaseError): { host: string; reason: string } | null {
  const answer = error.walk((e) => e instanceof RpcRequestError)
  if (!(answer instanceof RpcRequestError) || !answer.details || TRANSIENT_CODES.has(answer.code)) return null
  return { host: hostOf(answer.url) || 'The RPC', reason: answer.details }
}

/** An RPC that answered 429: its own words, and what to do, rather than viem's "Request exceeds defined limit." */
function refusalHint(error: BaseError): { hint?: string } {
  const refused = error.walk((e) => (e as { status?: unknown }).status === 429) as (BaseError & { url?: string }) | null
  if (!refused) return {}
  const url = refused.url ?? ''
  const allowance = url ? freeAllowanceFor(url) : undefined
  if (allowance?.refused) {
    return {
      hint: `${allowance.host} says: ${plainText(allowance.refused)}. Its free calls reset at 00:00 UTC (\`ethnym rpc usage\`); or buy credits (\`ethnym rpc login\`, then \`ethnym rpc pay\`), or use your own RPC: \`ethnym rpc add\`.`,
    }
  }
  return { hint: `${hostOf(url) || 'The RPC'} is refusing requests for now${refused.details ? `: ${plainText(refused.details)}` : ''}. Try again later, or use another RPC.` }
}

/**
 * The HTTP transport for an RPC. Each answer goes past `noteResponse`, which
 * remembers zxstim-rpc's free allowance or credits from its headers (no extra
 * request). On zxstim-rpc's paid route, out of credits (402), the same request
 * goes to the free tier instead: running out works like being signed out, and
 * `ethnym rpc pay` can still buy more. A paid URL holds the API key, which
 * viem would quote in its errors: it's taken out of them before they leave
 * the transport.
 */
export function transportFor(url: string, options: { batch?: boolean } = {}): HttpTransport {
  const apiKey = apiKeyIn(url)
  const free = apiKey ? url.slice(0, url.lastIndexOf(`/${apiKey}`)) : undefined
  const transport = http(url, {
    ...options,
    fetchFn: async (input, init) => {
      const response = await noteResponse(url, await fetch(input, init))
      if (response.status !== 402 || !free) return response
      report('Out of zxstim-rpc credits: using the free tier (`ethnym rpc pay` buys more)…')
      return noteResponse(free, await fetch(free, init))
    },
  })
  if (!apiKey) return transport
  return (params: Parameters<HttpTransport>[0]) => {
    const built = transport(params)
    const request = (async (args: unknown, opts: unknown) => {
      try {
        return await (built.request as (a: unknown, o: unknown) => Promise<unknown>)(args, opts)
      } catch (error) {
        throw withoutKey(error, apiKey)
      }
    }) as typeof built.request
    return { ...built, request }
  }
}

/** Replaces an API key in an error and its causes, in place: their classes stay, so viem still decodes reverts from them. */
export function withoutKey<E>(error: E, apiKey: string): E {
  const pattern = new RegExp(apiKey, 'gi')
  const hide = (text: unknown) => (typeof text === 'string' ? text.replace(pattern, '<api-key>') : text)
  let current = error as unknown as Record<string, unknown> | undefined
  for (let depth = 0; current && typeof current === 'object' && depth < 10; depth++) {
    for (const field of ['message', 'shortMessage', 'details', 'url', 'stack']) {
      try {
        if (typeof current[field] === 'string') current[field] = hide(current[field])
      } catch {}
    }
    if (Array.isArray(current.metaMessages)) current.metaMessages = current.metaMessages.map(hide)
    current = current.cause as Record<string, unknown> | undefined
  }
  return error
}

export type Network = { chain: ChainName; chainId: number; rpcUrl: string; client: PublicClient }

export type Speed = 'slow' | 'normal' | 'fast'
/** The web wallet's gas presets: 0.9×, 1× and 1.1× the network's fee. */
export const SPEED_PERCENT: Record<Speed, bigint> = { slow: 90n, normal: 100n, fast: 110n }

/** Gas estimates fail when the transaction would revert: say so, with the reason. */
export async function estimate<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof BaseError && /revert|execution/i.test(error.shortMessage + (error.details ?? ''))) {
      throw new WalletError('TX_REVERTED', `This transaction would fail: ${plainText(error.shortMessage, 500)}`)
    }
    return rpc(() => Promise.reject(error))
  }
}

let pollingInterval: number | undefined

/** For tests: how often waiting for a transaction polls, in ms. undefined puts viem's back (4 s). */
export function setPollingInterval(ms: number | undefined): void {
  pollingInterval = ms
}

/**
 * A client for a chain, on its RPC (an override, the chain's custom RPC, or
 * zxstim-rpc), after checking the RPC really serves that chain: a wrong one
 * would report another chain's balances. Fails in offline mode.
 */
/**
 * A fee cap of twice the base fee, plus the tip, as ethers and most wallets
 * set it: the base fee can rise 12.5% a block, and viem's 1.2× left
 * transactions stuck after two full blocks. Only the base fee and the tip
 * are paid.
 */
export const BASE_FEE_MULTIPLIER = 2

export async function connect(chain: ChainName, rpcOverride?: string): Promise<Network> {
  await assertOnline()
  const rpcUrl = await rpcUrlFor(chain, rpcOverride)
  const client = createPublicClient({
    chain: { ...chains[chain], fees: { baseFeeMultiplier: BASE_FEE_MULTIPLIER } },
    transport: transportFor(rpcUrl, { batch: true }),
    ...(pollingInterval ? { pollingInterval } : {}),
  }) as PublicClient
  report(`Connecting to ${hostOf(rpcUrl)} (${chains[chain].name})…`)
  const chainId = await rpc(() => client.getChainId())
  if (chainId !== chains[chain].id) {
    throw new WalletError('CHAIN_MISMATCH', `The RPC is on chain ${chainId}, but ${chain} is chain ${chains[chain].id}`, {
      hint: `Use an RPC for ${chain}: drop --rpc, or check \`ethnym rpc list\`.`,
    })
  }
  return { chain, chainId, rpcUrl, client }
}

export type Target = { address: Address; ensName: string | null; walletLabel: string | null }

/**
 * An address from what someone typed: a 0x address, an ENS name (resolved on
 * mainnet), or the label of a saved wallet. `findWallet` looks labels up.
 */
export async function resolveTarget(
  target: string,
  {
    mainnetRpcUrl,
    findWallet,
  }: { mainnetRpcUrl?: string | undefined; findWallet?: (label: string) => Promise<{ address: string; label: string } | undefined> } = {},
): Promise<Target> {
  const input = target.trim()
  if (isAddress(input)) return { address: getAddress(input), ensName: null, walletLabel: null }

  if (/^0x[0-9a-fA-F]{40}$/.test(input)) {
    throw new WalletError('INVALID_TARGET', `${input} has an invalid checksum`, {
      hint: 'Check the address for typos, or pass it all lowercase to skip the checksum.',
    })
  }
  if (!input.includes('.')) {
    const wallet = await findWallet?.(input)
    if (wallet) return { address: getAddress(wallet.address), ensName: null, walletLabel: wallet.label }
    throw new WalletError('INVALID_TARGET', `"${input}" is not a 0x address, an ENS name or a saved wallet`)
  }

  let name: string
  try {
    name = normalize(input)
  } catch {
    throw new WalletError('INVALID_TARGET', `"${input}" is not a valid ENS name`)
  }

  await assertOnline()
  report(`Looking up ${name} on ENS…`)
  // Resolves the mainnet (coin type 60) address. Sending on L2s should resolve
  // the chain-specific address per ENSIP-19 instead.
  const client = createPublicClient({ chain: mainnet, transport: transportFor(mainnetRpcUrl ?? (await rpcUrlFor('ethereum'))) })
  const address = await rpc(() => client.getEnsAddress({ name }))
  if (!address) throw new WalletError('ENS_NOT_FOUND', `${name} has no address set`)
  return { address, ensName: name, walletLabel: null }
}
