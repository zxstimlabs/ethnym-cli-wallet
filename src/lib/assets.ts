import { type Address, erc20Abi, erc721Abi, formatUnits, getAddress, isAddress, parseAbi } from 'viem'
import nftList from '../data/nft-list.json'
import tokenList from '../data/token-list.json'
import { addLog } from './logs'
import { type ChainName, chains } from './chains'
import { WalletError } from './errors'
import { plainText } from './plain-text'
import { connect, rpc } from './network'
import { report } from './progress'
import { readDoc, readStore, transact, writeDoc } from './store'

// Tokens and NFT collections: the web wallet's bundled lists (Uniswap's default
// list, and 20 well-known collections; mainnet only), plus ones the user adds,
// in the custom-tokens and custom-nfts documents (the web's "customTokens" and
// "customNfts"). Balances come from one multicall per kind.

export type TokenListToken = { chainId: number; address: Address; name: string; symbol: string; decimals: number; logoURI?: string }
export type NftCollection = { chainId: number; address: Address; name: string; symbol: string; standard: 'ERC721' }

/** The native-currency placeholder some token lists include. */
const NATIVE_SENTINEL = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

/**
 * Entries whose address isn't valid are skipped: viem refuses a whole multicall
 * over one bad address, which would hide every balance. (The bundled NFT list
 * has one: DeGods, with 41 hex characters.)
 */
const valid = (entry: { address: string }) => isAddress(entry.address)
const LIST_TOKENS = (tokenList.tokens as TokenListToken[]).filter((t) => t.address.toLowerCase() !== NATIVE_SENTINEL && valid(t))
const LIST_NFTS = (nftList.collections as NftCollection[]).filter(valid)

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export async function customTokens(): Promise<TokenListToken[]> {
  return readStore<TokenListToken[]>('custom-tokens', [])
}

export async function customNfts(): Promise<NftCollection[]> {
  return readStore<NftCollection[]>('custom-nfts', [])
}

function checkAddress(input: string): Address {
  const value = input.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || !isAddress(value, { strict: false })) {
    throw new WalletError('INVALID_INPUT', 'Must be a valid 0x address (42 characters)')
  }
  return getAddress(value)
}

/** Every token for a chain: the list's, then custom ones the list doesn't have. */
export function knownTokens(chainId: number, custom: TokenListToken[]): (TokenListToken & { verified: boolean; custom: boolean })[] {
  const listed = LIST_TOKENS.filter((t) => t.chainId === chainId)
  const mine = custom.filter((t) => t.chainId === chainId)
  return [
    ...listed.map((t) => ({ ...t, verified: true, custom: mine.some((c) => same(c.address, t.address)) })),
    ...mine.filter((t) => !listed.some((l) => same(l.address, t.address))).map((t) => ({ ...t, verified: false, custom: true })),
  ]
}

export function knownNfts(chainId: number, custom: NftCollection[]): (NftCollection & { verified: boolean; custom: boolean })[] {
  const listed = LIST_NFTS.filter((c) => c.chainId === chainId)
  const mine = custom.filter((c) => c.chainId === chainId)
  return [
    ...listed.map((c) => ({ ...c, verified: true, custom: mine.some((m) => same(m.address, c.address)) })),
    ...mine.filter((c) => !listed.some((l) => same(l.address, c.address))).map((c) => ({ ...c, verified: false, custom: true })),
  ]
}

/** Finds a known token for a chain by address or symbol (any case). */
export async function findToken(chain: ChainName, query: string): Promise<TokenListToken> {
  const tokens = knownTokens(chains[chain].id, await customTokens())
  const q = query.trim()
  const matches = isAddress(q, { strict: false }) ? tokens.filter((t) => same(t.address, q)) : tokens.filter((t) => same(t.symbol, q))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new WalletError('AMBIGUOUS_WALLET', `${matches.length} tokens are called ${q} on ${chain}`, {
      hint: `Use the contract address: ${matches.map((t) => t.address).join(', ')}`,
    })
  }
  if (isAddress(q, { strict: false })) return lookupToken(chain, q)
  throw new WalletError('NOT_FOUND', `No known token is called ${q} on ${chain}`, {
    hint: 'Pass the contract address, or add it with `ethnym token add`.',
  })
}

/** A token's name, symbol and decimals, read from its contract. */
export async function lookupToken(chain: ChainName, address: string, rpcUrl?: string): Promise<TokenListToken> {
  const contract = checkAddress(address)
  const { client, chainId } = await connect(chain, rpcUrl)
  report("Reading the token's name, symbol and decimals…")
  const [name, symbol, decimals] = await rpc(() =>
    client.multicall({
      contracts: (['name', 'symbol', 'decimals'] as const).map((functionName) => ({ address: contract, abi: erc20Abi, functionName })),
      allowFailure: true,
    }),
  )
  if (symbol?.status !== 'success' || decimals?.status !== 'success') {
    throw new WalletError('NOT_FOUND', 'Could not fetch token metadata. Check the address and the chain', { hint: `Is it a token on ${chain}?` })
  }
  return {
    chainId,
    address: contract,
    // From the contract, so whoever deployed it wrote them: shown as plain text.
    name: plainText(name?.status === 'success' ? String(name.result) : String(symbol.result), 64),
    symbol: plainText(String(symbol.result), 24),
    decimals: Number(decimals.result),
  }
}

export async function addCustomToken(chain: ChainName, address: string, rpcUrl?: string): Promise<TokenListToken> {
  const token = await lookupToken(chain, address, rpcUrl)
  transact(() => {
    const tokens = readDoc<TokenListToken[]>('custom-tokens', [])
    if (tokens.some((t) => t.chainId === token.chainId && same(t.address, token.address))) {
      throw new WalletError('DUPLICATE', `${token.symbol} is already added on ${chain}`)
    }
    writeDoc('custom-tokens', [...tokens, token])
  })
  await addLog({ action: 'token.add', text: `Added the token ${token.symbol} on ${chain}: ${token.address}`, chain })
  return token
}

export async function removeCustomToken(chain: ChainName, address: string): Promise<TokenListToken> {
  const chainId = chains[chain].id
  const token = transact(() => {
    const tokens = readDoc<TokenListToken[]>('custom-tokens', [])
    const found = tokens.find((t) => t.chainId === chainId && same(t.address, address.trim()))
    if (!found) throw new WalletError('NOT_FOUND', `No added token has the address ${address} on ${chain}`)
    writeDoc('custom-tokens', tokens.filter((t) => t !== found))
    return found
  })
  await addLog({ action: 'token.remove', text: `Removed the token ${token.symbol} on ${chain}: ${token.address}`, chain })
  return token
}

export async function addCustomNft(chain: ChainName, address: string, rpcUrl?: string): Promise<NftCollection> {
  const contract = checkAddress(address)
  const { client, chainId } = await connect(chain, rpcUrl)
  report("Reading the collection's name and symbol…")
  const [name, symbol] = await rpc(() =>
    client.multicall({
      contracts: (['name', 'symbol'] as const).map((functionName) => ({ address: contract, abi: erc721Abi, functionName })),
      allowFailure: true,
    }),
  )
  if (name?.status !== 'success' || symbol?.status !== 'success') {
    throw new WalletError('NOT_FOUND', 'Could not fetch the collection\'s name and symbol. Check the address and the chain')
  }
  const collection: NftCollection = { chainId, address: contract, name: plainText(name.result, 64), symbol: plainText(symbol.result, 24), standard: 'ERC721' }
  transact(() => {
    const nfts = readDoc<NftCollection[]>('custom-nfts', [])
    if (nfts.some((c) => c.chainId === chainId && same(c.address, contract))) {
      throw new WalletError('DUPLICATE', `${collection.name} is already added on ${chain}`)
    }
    writeDoc('custom-nfts', [...nfts, collection])
  })
  await addLog({ action: 'nft.add', text: `Added the NFT collection ${collection.name} on ${chain}: ${collection.address}`, chain })
  return collection
}

export async function removeCustomNft(chain: ChainName, address: string): Promise<NftCollection> {
  const chainId = chains[chain].id
  const collection = transact(() => {
    const nfts = readDoc<NftCollection[]>('custom-nfts', [])
    const found = nfts.find((c) => c.chainId === chainId && same(c.address, address.trim()))
    if (!found) throw new WalletError('NOT_FOUND', `No added collection has the address ${address} on ${chain}`)
    writeDoc('custom-nfts', nfts.filter((c) => c !== found))
    return found
  })
  await addLog({ action: 'nft.remove', text: `Removed the NFT collection ${collection.name} on ${chain}: ${collection.address}`, chain })
  return collection
}

export type TokenBalance = {
  address: Address
  name: string
  symbol: string
  decimals: number
  /** Decimal string, or null when the read failed. */
  balance: string | null
  /** Integer string in the token's smallest unit, or null when the read failed. */
  raw: string | null
  /** On the bundled list. */
  verified: boolean
  /** Added by the user. Shown even at zero. */
  custom: boolean
}

/**
 * ERC-20 balances, as the web wallet shows them: listed tokens with a balance,
 * and every custom token, even at zero. `all` keeps listed tokens at zero too.
 */
export async function getTokenBalances({
  owner,
  chain,
  rpcUrl,
  all = false,
}: { owner: Address; chain: ChainName; rpcUrl?: string | undefined; all?: boolean }): Promise<TokenBalance[]> {
  const { client, chainId } = await connect(chain, rpcUrl)
  const tokens = knownTokens(chainId, await customTokens())
  if (!tokens.length) return []
  report(`Reading ${tokens.length} token balances…`)
  const results = await rpc(() =>
    client.multicall({
      contracts: tokens.map((t) => ({ address: t.address, abi: erc20Abi, functionName: 'balanceOf' as const, args: [owner] as const })),
      allowFailure: true,
    }),
  )
  return tokens
    .map((t, i): TokenBalance => {
      const r = results[i]
      const raw = r?.status === 'success' ? r.result : null
      return {
        address: t.address,
        name: t.name,
        symbol: t.symbol,
        decimals: t.decimals,
        balance: raw === null ? null : formatUnits(raw, t.decimals),
        raw: raw === null ? null : raw.toString(),
        verified: t.verified,
        custom: t.custom,
      }
    })
    .filter((t) => all || t.custom || (t.raw !== null && t.raw !== '0'))
}

const enumerableAbi = parseAbi(['function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)'])

/** The most token ids read per collection. */
const MAX_IDS = 100

export type NftHolding = {
  address: Address
  name: string
  symbol: string
  /** How many the owner has, or null when the read failed. */
  count: string | null
  /** Token ids found through ERC-721 Enumerable (at most 100). Empty for other collections. */
  tokenIds: string[]
  /** Whether the collection lists an owner's tokens (ERC-721 Enumerable). */
  enumerable: boolean
  verified: boolean
  custom: boolean
}

/**
 * NFTs owned, from the known collections. Like the web wallet, token ids come
 * from ERC-721 Enumerable; other collections show only how many are owned.
 */
export async function getNftHoldings({
  owner,
  chain,
  rpcUrl,
}: { owner: Address; chain: ChainName; rpcUrl?: string | undefined }): Promise<NftHolding[]> {
  const { client, chainId } = await connect(chain, rpcUrl)
  const collections = knownNfts(chainId, await customNfts())
  if (!collections.length) return []
  report(`Checking ${collections.length} NFT collections…`)
  const counts = await rpc(() =>
    client.multicall({
      contracts: collections.map((c) => ({ address: c.address, abi: erc721Abi, functionName: 'balanceOf' as const, args: [owner] as const })),
      allowFailure: true,
    }),
  )
  const holdings = collections.map((c, i) => {
    const r = counts[i]
    return { collection: c, count: r?.status === 'success' ? r.result : null }
  })
  const owned = holdings.filter((h) => h.count !== null && h.count > 0n)
  const idCalls = owned.flatMap((h) =>
    Array.from({ length: Math.min(Number(h.count), MAX_IDS) }, (_, index) => ({
      address: h.collection.address,
      abi: enumerableAbi,
      functionName: 'tokenOfOwnerByIndex' as const,
      args: [owner, BigInt(index)] as const,
    })),
  )
  if (idCalls.length) report(`Reading the ids of ${idCalls.length} NFTs…`)
  const ids = idCalls.length ? await rpc(() => client.multicall({ contracts: idCalls, allowFailure: true })) : []

  let offset = 0
  return holdings
    .filter((h) => h.collection.custom || (h.count !== null && h.count > 0n))
    .map(({ collection, count }): NftHolding => {
      let tokenIds: string[] = []
      let enumerable = true
      if (count !== null && count > 0n) {
        const mine = ids.slice(offset, offset + Math.min(Number(count), MAX_IDS))
        offset += mine.length
        enumerable = mine.every((r) => r.status === 'success')
        tokenIds = enumerable ? mine.map((r) => String(r.result)) : []
      }
      return {
        address: collection.address,
        name: collection.name,
        symbol: collection.symbol,
        count: count === null ? null : count.toString(),
        tokenIds,
        enumerable,
        verified: collection.verified,
        custom: collection.custom,
      }
    })
}
