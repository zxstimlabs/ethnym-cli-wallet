import { expect } from 'bun:test'
import { z } from 'incur'
import { toHex } from 'viem'
import { WalletError } from '../src/lib/errors'
import { setScryptCost } from '../src/lib/keystore-kdf'

/**
 * Parses JSON text, checked against a zod schema, so the result is typed
 * (JSON.parse gives `any`). Without a schema, the result is `unknown`.
 * Schemas made with z.looseObject keep the keys they don't name, for
 * toEqual and toMatchObject on the whole value. A key named in a schema must
 * be there, even as z.unknown(): add .optional() when it may not be.
 */
export function parseJson(text: string): unknown
export function parseJson<T>(text: string, schema: z.ZodType<T>): T
export function parseJson(text: string, schema: z.ZodType = z.unknown()): unknown {
  return schema.parse(JSON.parse(text))
}

/**
 * Runs ethnym's CLI in-process with --json, as an agent would, and parses
 * what it prints with parseJson: typed with a schema, `unknown` without.
 */
export async function runCli(argv: string[]): Promise<{ exit: number; data: unknown }>
export async function runCli<T>(argv: string[], schema: z.ZodType<T>): Promise<{ exit: number; data: T }>
export async function runCli(argv: string[], schema: z.ZodType = z.unknown()): Promise<{ exit: number; data: unknown }> {
  const { default: cli } = await import('../src/cli')
  let stdout = ''
  let exit = 0
  await cli.serve([...argv, '--json'], { stdout: (s) => (stdout += s), exit: (c) => (exit = c) })
  return { exit, data: parseJson(stdout, schema) }
}

/**
 * The code a promise rejects with, to compare: the error's `code` when it has
 * one (a WalletError's, say), the error as text when it doesn't, and
 * 'no error' when the promise resolves.
 */
export async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    return typeof code === 'string' ? code : String(error)
  }
  return 'no error'
}

/** The WalletError a promise rejects with. Throws when it resolves, or rejects with anything else. */
export async function walletError(promise: Promise<unknown>): Promise<WalletError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof WalletError) return error
    throw error
  }
  throw new Error('expected a WalletError, but the promise resolved')
}

type RpcRequest = { id: number; method: string }

/**
 * A local JSON-RPC server that answers eth_chainId and eth_getBalance. With
 * `balance`, eth_getBalance answers that instead, as a broken RPC might; with
 * `balanceError`, it refuses with that JSON-RPC error.
 */
export function mockRpc({ chainId, wei, balance, balanceError }: { chainId: number; wei: bigint; balance?: unknown; balanceError?: { code: number; message: string } }) {
  const reply = ({ id, method }: RpcRequest) => {
    if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: toHex(chainId) }
    if (method === 'eth_getBalance') return balanceError ? { jsonrpc: '2.0', id, error: balanceError } : { jsonrpc: '2.0', id, result: balance ?? toHex(wei) }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method ${method} not mocked` } }
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as RpcRequest | RpcRequest[]
      return Response.json(Array.isArray(body) ? body.map(reply) : reply(body))
    },
  })
  return { url: server.url.href, stop: () => server.stop(true) }
}

export const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'

export const ANVIL_PHRASE = 'test test test test test test test test test test test junk'
/** The Anvil phrase's first three accounts. */
export const ANVIL = [
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
] as const
/** The private key of ANVIL[0]. */
export const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
/** The private key of ANVIL[1]. */
export const ANVIL_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'

/** The scrypt cost tests' keystores get (setScryptCost): the real one's shape, 256 times cheaper. */
export const TEST_SCRYPT = { n: 1024, r: 8, p: 1 }

/**
 * Points ethnym at a fresh, empty home folder for each test, so tests never
 * read or write the real ~/.ethnym, with no terminal attached, and makes
 * keystores with a cheap scrypt cost (TEST_SCRYPT). Call at the top of a test file.
 */
export function useTempHome() {
  const { beforeAll, afterAll, beforeEach, afterEach } = require('bun:test') as typeof import('bun:test')
  const { mkdtempSync, rmSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  let home = ''
  // No terminal on either end, as for an agent: nothing may prompt, even when `bun test` runs in one.
  const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }
  // Keystores with a cheap scrypt cost: at the real one, each wallet a test makes takes a second and a half.
  beforeAll(() => {
    process.stdin.isTTY = false
    process.stdout.isTTY = false
    setScryptCost(TEST_SCRYPT)
  })
  afterAll(() => {
    process.stdin.isTTY = tty.stdin
    process.stdout.isTTY = tty.stdout
    setScryptCost(null)
  })
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ethnym-test-'))
    process.env.ETHNYM_HOME = join(home, 'home')
  })
  afterEach(() => {
    ;(require('../src/lib/store') as typeof import('../src/lib/store')).closeDatabase()
    rmSync(home, { recursive: true, force: true })
    delete process.env.ETHNYM_HOME
    delete process.env.ETHNYM_PASSWORD
  })
  return { path: () => process.env.ETHNYM_HOME as string }
}

/**
 * expect() for a value bun:test would type too narrowly to compare, such as an
 * address typed `0x${string}` against a plain string: the same as
 * expect<unknown>(value), which oxlint takes for a needless type argument.
 */
export const expectValue = (value: unknown) => expect(value)

/**
 * How long a slow test may run: one with a local chain (anvil), several
 * processes or a UI flow. One budget for all of them: a busy machine or a slow
 * CI runner is slow everywhere, so raising one test's limit only moves the
 * failure to the next. Pass it as test()'s third argument, or to
 * setDefaultTimeout() in a file where every test is slow (agent/test-time-limit).
 */
export const SLOW_TEST_MS = 60_000

/** How long a UI test waits for text to appear before it fails, showing the last frame. */
export const SCREEN_WAIT_MS = 20_000
