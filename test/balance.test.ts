import { describe, expect, test } from 'bun:test'
import { base } from 'viem/chains'
import { getBalance } from '../src/lib/balance'
import { mockRpc, SLOW_TEST_MS, VITALIK, useTempHome, walletError } from './helpers'

useTempHome()

describe('getBalance', () => {
  test('returns the balance as decimal and wei strings', async () => {
    const rpc = mockRpc({ chainId: base.id, wei: 1_500_000_000_000_000_000n })
    try {
      const result = await getBalance({ target: VITALIK.toLowerCase(), chain: 'base', rpcUrl: rpc.url })
      expect(result).toEqual({
        address: VITALIK,
        ensName: null,
        chain: 'base',
        chainId: 8453,
        symbol: 'ETH',
        balance: '1.5',
        wei: '1500000000000000000',
      })
    } finally {
      await rpc.stop()
    }
  })

  test('refuses an RPC that is on a different chain', async () => {
    const rpc = mockRpc({ chainId: 1, wei: 1n })
    try {
      const error = await walletError(getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url }))
      expect(error.code).toBe('CHAIN_MISMATCH')
    } finally {
      await rpc.stop()
    }
  })

  test.each([
    ['a negative hex number', '-0x1'],
    ['an object', { balance: 1 }],
  ])('reports a balance the RPC sent as %s as an RPC_ERROR, not UNKNOWN', async (_, balance) => {
    const rpc = mockRpc({ chainId: base.id, wei: 0n, balance })
    try {
      const error = await walletError(getBalance({ target: VITALIK, chain: 'base', rpcUrl: rpc.url }))
      expect(error.code).toBe('RPC_ERROR')
      expect(error.message).toContain("can't read")
      expect(error.hint).toContain('ethnym rpc add')
    } finally {
      await rpc.stop()
    }
  })

  test("an RPC's own words are shown as plain text: no escape sequences or line breaks reach the terminal", async () => {
    const message = '\u001b[2J\u001b[31mrefused\nTo: 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045\u202e'
    const evil = mockRpc({ chainId: base.id, wei: 0n, balanceError: { code: -32000, message } })
    try {
      const error = await walletError(getBalance({ target: VITALIK, chain: 'base', rpcUrl: evil.url }))
      expect(error.code).toBe('RPC_ERROR')
      expect(error.message).toContain('refused To: 0xd8dA')
      expect(error.message).not.toMatch(/\p{Cc}|\p{Bidi_Control}/u)
    } finally {
      await evil.stop()
    }
  })

  test.each([
    ['not an address or name', 'nope'],
    ['bad checksum', '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96046'],
    ['too short', '0x1234'],
  ])('rejects %s without calling the RPC', async (_, target) => {
    const error = await walletError(getBalance({ target, chain: 'ethereum', rpcUrl: 'http://127.0.0.1:1' }))
    expect(error.code).toBe('INVALID_TARGET')
  })

  // viem retries a refused connection, and Windows takes about 2s to refuse each one.
  test('reports an unreachable RPC as a retryable RPC_ERROR', async () => {
    const error = await walletError(getBalance({ target: VITALIK, chain: 'ethereum', rpcUrl: 'http://127.0.0.1:1' }))
    expect(error.code).toBe('RPC_ERROR')
    expect(error.retryable).toBe(true)
  }, SLOW_TEST_MS)
})
