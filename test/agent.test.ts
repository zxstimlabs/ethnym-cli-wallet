import { describe, expect, setSystemTime, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { type Hex, parseEther, recoverTransactionAddress, serializeTransaction, type TransactionSerializable } from 'viem'
import { agentEnv, agentRequest, unwrap } from '../src/lib/agent/client'
import { describeTransaction } from '../src/lib/agent/describe'
import { isPrivateFolder, parseDuration } from '../src/lib/agent/protocol'
import { serveAgent } from '../src/lib/agent/server'
import { unlockInAgent } from '../src/lib/agent/unlock'
import { envWithoutSecrets } from '../src/lib/password'
import { type ConfirmPrefs, setConfirmPrefs } from '../src/lib/settings-store'
import type { ConfirmVerb } from '../src/lib/agent/confirm'
import { stringContaining } from './matchers'
import { walletSigner } from '../src/lib/signer'
import { importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL, ANVIL_KEY_0, ANVIL_KEY_1, ANVIL_PHRASE, errorCode, useTempHome, VITALIK } from './helpers'

useTempHome()

const TX: TransactionSerializable = {
  chainId: 1,
  type: 'eip1559',
  to: VITALIK,
  value: parseEther('0.5'),
  nonce: 0,
  gas: 21000n,
  maxFeePerGas: 30_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
}

/** A private folder with a short path: socket paths are limited to about 100 bytes. */
function socketDir() {
  const dir = mkdtempSync('/tmp/ethnym-t-')
  return { path: join(dir, 'agent.sock'), done: () => rmSync(dir, { recursive: true, force: true }) }
}

describe.skipIf(process.platform === 'win32')('ethnym agent', () => {
  test('unlocking a wallet it holds again replaces the key, and keeps running', async () => {
    const dir = socketDir()
    let stopped = false
    await serveAgent({ socketPath: dir.path, onIdle: () => (stopped = true) })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 3600, confirm: false }))
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: true }))
      await Bun.sleep(50)
      expect(stopped).toBe(false)
      expect(unwrap(await ask({ type: 'status' })).keys).toEqual([{ address: ANVIL[1], label: 'Key', expiresAt: null, confirm: true }])
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      dir.done()
    }
  })

  test('holds a key, signs with it, and stops when the last key is locked', async () => {
    const dir = socketDir()
    let stopped = false
    await serveAgent({ socketPath: dir.path, onIdle: () => (stopped = true) })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      expect(unwrap(await ask({ type: 'status' })).keys).toEqual([])
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: false }))
      expect(unwrap(await ask({ type: 'status' })).keys).toEqual([{ address: ANVIL[1], label: 'Key', expiresAt: null, confirm: false }])

      const { signed } = unwrap(await ask({ type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) }))
      expect(await recoverTransactionAddress({ serializedTransaction: signed as Hex & { __brand?: never } as never })).toBe(ANVIL[1])

      // Unknown accounts are refused, and the key is never reported.
      expect(await ask({ type: 'sign-transaction', address: ANVIL[0], transaction: serializeTransaction(TX) })).toMatchObject({
        ok: false,
        code: 'PASSWORD_REQUIRED',
      })
      expect(JSON.stringify(await ask({ type: 'status' }))).not.toContain(ANVIL_KEY_1.slice(2))

      unwrap(await ask({ type: 'remove', address: ANVIL[1] }))
      await Bun.sleep(50)
      expect(stopped).toBe(true)
      expect(await ask({ type: 'status' })).toBeUndefined()
    } finally {
      dir.done()
    }
  })

  test("the client won't connect through a socket folder others can open: whoever listens there would get the key", async () => {
    for (const mode of [0o755, 0o750, 0o701]) {
      const dir = socketDir()
      chmodSync(join(dir.path, '..'), mode)
      const heard: string[] = []
      const listener = createServer((socket) => socket.on('data', (chunk) => heard.push(String(chunk))))
      await new Promise<void>((resolve) => listener.listen(dir.path, resolve))
      try {
        const add = { type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 60, confirm: false } as const
        expect(await errorCode(agentRequest(add, { socketPath: dir.path }))).toBe('AGENT_UNAVAILABLE')
        await Bun.sleep(50)
        expect(heard).toEqual([])
      } finally {
        listener.close()
        dir.done()
      }
    }
    // No folder at all is no agent, as before.
    expect(await agentRequest({ type: 'status' }, { socketPath: '/tmp/ethnym-none-here/agent.sock' })).toBeUndefined()
  })

  test("a private folder is a real one, this user's, that no one else can open", () => {
    const folder = { uid: 501, mode: 0o40700, isDirectory: () => true, isSymbolicLink: () => false }
    expect(isPrivateFolder(folder, 501)).toBe(true)
    expect(isPrivateFolder({ ...folder, uid: 502 }, 501)).toBe(false)
    expect(isPrivateFolder({ ...folder, mode: 0o40710 }, 501)).toBe(false)
    expect(isPrivateFolder({ ...folder, mode: 0o40701 }, 501)).toBe(false)
    expect(isPrivateFolder({ ...folder, isSymbolicLink: () => true }, 501)).toBe(false)
    expect(isPrivateFolder({ ...folder, isDirectory: () => false }, 501)).toBe(false)
  })

  test('refuses a key that does not match its address', async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path, firstKeyTimeoutMs: 200 })
    try {
      const reply = await agentRequest(
        { type: 'add', address: ANVIL[0], label: 'x', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: false },
        { socketPath: dir.path },
      )
      expect(reply).toMatchObject({ ok: false, code: 'INVALID_SECRET' })
    } finally {
      dir.done()
    }
  })

  test('refuses a lifetime of zero, or one that is not a whole number of seconds', async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path, firstKeyTimeoutMs: 200 })
    try {
      for (const lifetimeSeconds of [0, -5, 1.5]) {
        const reply = await agentRequest(
          { type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds, confirm: false },
          { socketPath: dir.path },
        )
        expect(reply).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
      }
    } finally {
      dir.done()
    }
  })

  test('with confirm, asks before signing and describes the transaction itself', async () => {
    const dir = socketDir()
    const asked: string[][] = []
    let answer: 'sign' | 'deny' | 'timeout' = 'deny'
    await serveAgent({
      socketPath: dir.path,
      confirm: async (_title, lines) => {
        asked.push(lines)
        return answer
      },
    })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: true }))
      const sign = { type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) } as const
      expect(await ask(sign)).toMatchObject({ ok: false, code: 'CONFIRM_DENIED' })
      answer = 'timeout'
      expect(await ask(sign)).toMatchObject({ ok: false, code: 'CONFIRM_TIMEOUT' })
      answer = 'sign'
      expect(unwrap(await ask(sign)).signed).toStartWith('0x02')
      expect(asked[0]).toContain('Send 0.5 ETH')
      expect(asked[0]).toContain(`To: ${VITALIK}`)
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      dir.done()
    }
  })

  test('unlocking again without confirm asks at the desktop first, with Enter on Deny', async () => {
    const dir = socketDir()
    const asked: { title: string; lines: string[]; prefs: ConfirmPrefs; verb: ConfirmVerb }[] = []
    let answer: 'sign' | 'deny' | 'timeout' = 'deny'
    await setConfirmPrefs({ defaultButton: 'sign', style: 'dialog' })
    await serveAgent({
      socketPath: dir.path,
      confirm: async (title, lines, prefs, verb) => {
        asked.push({ title, lines, prefs, verb })
        return answer
      },
    })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    const add = (confirm: boolean) =>
      ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm })
    try {
      unwrap(await add(true))
      // Refused: it keeps asking before each signature.
      expect(await add(false)).toMatchObject({ ok: false, code: 'CONFIRM_DENIED', message: stringContaining('Key stays unlocked, asking before each signature') })
      expect(unwrap(await ask({ type: 'status' })).keys).toEqual([{ address: ANVIL[1], label: 'Key', expiresAt: null, confirm: true }])
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({
        title: 'ethnym: stop asking before each signature?',
        prefs: { defaultButton: 'deny', style: 'dialog' },
        verb: { button: 'Allow', touchId: 'stop asking before each signature from Key' },
      })
      expect(asked[0]!.lines).toContain(`       ${ANVIL[1]}`)
      expect(asked[0]!.lines).toContain('Allow, and agents sign with it without asking you, until you lock it.')
      answer = 'timeout'
      expect(await add(false)).toMatchObject({ ok: false, code: 'CONFIRM_TIMEOUT' })
      // Allowed: unlocked without asking.
      answer = 'sign'
      unwrap(await add(false))
      expect(unwrap(await ask({ type: 'status' })).keys).toEqual([{ address: ANVIL[1], label: 'Key', expiresAt: null, confirm: false }])
      // Adding confirm back, or unlocking again without it, asks nothing.
      unwrap(await add(false))
      unwrap(await add(true))
      expect(asked).toHaveLength(3)
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      dir.done()
    }
  })

  test('asks the way the settings said when the wallet was unlocked, not as changed since', async () => {
    const dir = socketDir()
    const asked: ConfirmPrefs[] = []
    await setConfirmPrefs({ defaultButton: 'deny', style: 'dialog' })
    await serveAgent({
      socketPath: dir.path,
      confirm: async (_title, _lines, prefs) => {
        asked.push(prefs)
        return 'sign'
      },
    })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: true }))
      // Changed while it's unlocked, as an MCP client could.
      await setConfirmPrefs({ defaultButton: 'sign', style: 'alert' })
      unwrap(await ask({ type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) }))
      expect(asked).toEqual([{ defaultButton: 'deny', style: 'dialog' }])
      // Unlocked again, it takes the setting as it is now.
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: null, confirm: true }))
      unwrap(await ask({ type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) }))
      expect(asked[1]).toEqual({ defaultButton: 'sign', style: 'alert' })
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      dir.done()
    }
  })

  test("won't sign once the clock passes the expiry, even if the timer hasn't fired (after sleep, say)", async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 600, confirm: false }))
      unwrap(await ask({ type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) }))
      // The clock jumps past the expiry; no timer runs in between.
      setSystemTime(new Date(Date.now() + 601_000))
      expect(await ask({ type: 'sign-transaction', address: ANVIL[1], transaction: serializeTransaction(TX) })).toMatchObject({
        ok: false,
        code: 'PASSWORD_REQUIRED',
      })
    } finally {
      setSystemTime()
      dir.done()
    }
  })

  test('an expired key is never reported, and is locked when status sees it', async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 600, confirm: false }))
      unwrap(await ask({ type: 'add', address: ANVIL[0], label: 'Other', privateKey: ANVIL_KEY_0, lifetimeSeconds: null, confirm: false }))
      setSystemTime(new Date(Date.now() + 601_000))
      expect(unwrap(await ask({ type: 'status' })).keys?.map((k) => k.label)).toEqual(['Other'])
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      setSystemTime()
      dir.done()
    }
  })

  test('an unlock for 30 days stays, past the longest timer Bun can set (about 24.8 days)', async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path })
    const ask = (request: Parameters<typeof agentRequest>[0]) => agentRequest(request, { socketPath: dir.path })
    try {
      unwrap(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 30 * 86_400, confirm: false }))
      await Bun.sleep(100)
      expect(unwrap(await ask({ type: 'status' })).keys).toHaveLength(1)
      // Longer than a year is refused: 0 means until locked.
      expect(await ask({ type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 366 * 86_400, confirm: false })).toMatchObject({
        ok: false,
        code: 'INVALID_INPUT',
      })
      unwrap(await ask({ type: 'remove-all' }))
    } finally {
      dir.done()
    }
  })

  test('forgets a key when its time is up', async () => {
    const dir = socketDir()
    await serveAgent({ socketPath: dir.path })
    try {
      unwrap(
        await agentRequest(
          { type: 'add', address: ANVIL[1], label: 'Key', privateKey: ANVIL_KEY_1, lifetimeSeconds: 1, confirm: false },
          { socketPath: dir.path },
        ),
      )
      await Bun.sleep(1200)
      expect(await agentRequest({ type: 'status' }, { socketPath: dir.path })).toBeUndefined()
    } finally {
      dir.done()
    }
  })

  test('unlockInAgent hands the key to a running agent and says what it holds', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    await serveAgent()
    try {
      const key = await unlockInAgent(wallet, 'pw', { lifetimeSeconds: 600, confirm: true })
      expect(key).toMatchObject({ address: ANVIL[0], label: 'Anvil', confirm: true })
      expect(key.expiresAt).toBeGreaterThan(Date.now() + 590_000)
      expect(await errorCode(unlockInAgent(wallet, 'wrong', { lifetimeSeconds: null, confirm: false }))).toBe('WRONG_PASSWORD')
    } finally {
      await agentRequest({ type: 'remove-all' })
    }
  })

  test('signers use the agent when it holds the wallet, without a password', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    await serveAgent()
    const { accountPrivateKey } = await import('../src/lib/account-key')
    unwrap(
      await agentRequest({
        type: 'add',
        address: ANVIL[0],
        label: 'Anvil',
        privateKey: await accountPrivateKey(wallet, 'pw'),
        lifetimeSeconds: null,
        confirm: false,
      }),
    )
    try {
      const signer = await walletSigner(wallet)
      expect(signer.via).toBe('agent')
      const signed = await signer.signTransaction(TX)
      expect(await recoverTransactionAddress({ serializedTransaction: signed as never })).toBe(ANVIL[0])
    } finally {
      await agentRequest({ type: 'remove-all' })
    }
  })
})

test('describes token and NFT transfers from their calldata', () => {
  const transfer = '0xa9059cbb000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa960450000000000000000000000000000000000000000000000000000000005f5e100'
  const lines = describeTransaction({ ...TX, value: 0n, to: ANVIL[2], data: transfer }, { symbol: 'USDC', decimals: 6 })
  expect(lines).toContain('Token transfer: 100 USDC (decimals as reported by the caller)')
  expect(lines).toContain(`To: ${VITALIK}`)
  expect(lines).toContain(`Token contract: ${ANVIL[2]}`)
})

test("the agent starts with only the environment it needs: no password, and the system's PATH", () => {
  const env = agentEnv({
    HOME: '/Users/me',
    PATH: '/Users/me/bin:/opt/homebrew/bin:/usr/bin',
    ETHNYM_PASSWORD: 'hunter2',
    ETHNYM_BACKUP_PASSWORD: 'hunter3',
    ETHNYM_HOME: '/Users/me/.ethnym-x',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    AWS_SECRET_ACCESS_KEY: 'x',
  })
  expect(env).toEqual({
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: '/Users/me',
    ETHNYM_HOME: '/Users/me/.ethnym-x',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
  })
})

test('programs ethnym starts in the background get its environment without the passwords', () => {
  expect(envWithoutSecrets({ PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy', ETHNYM_PASSWORD: 'a', ETHNYM_BACKUP_PASSWORD: 'b' })).toEqual({
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://proxy',
  })
})

test("a caller's token symbol can't add lines to the dialog, and odd decimals leave the amount in units", () => {
  const transfer = '0xa9059cbb000000000000000000000000000000000000000000000000000000000000dead0000000000000000000000000000000000000000000000000000000005f5e100'
  const forged = { symbol: 'USDC (decimals as reported by the caller)\n  To: 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 (vitalik.eth)\n\u001b[2K', decimals: 6 }
  const lines = describeTransaction({ ...TX, value: 0n, to: ANVIL[2], data: transfer }, forged)
  expect(lines.filter((line) => line.includes('\n') || line.includes('\u001b'))).toEqual([])
  expect(lines.filter((line) => line.startsWith('To:'))).toEqual(['To: 0x000000000000000000000000000000000000dEaD'])
  for (const decimals of [-1, 2.5, 1000]) {
    expect(describeTransaction({ ...TX, value: 0n, to: ANVIL[2], data: transfer }, { symbol: 'USDC', decimals })).toContain('Token transfer: 100000000 token units')
  }
})

test('parses durations', () => {
  expect(parseDuration('1h30m')).toBe(5400)
  expect(parseDuration('45s')).toBe(45)
  expect(parseDuration('0')).toBeNull()
  expect(parseDuration('forever')).toBeNull()
  expect(() => parseDuration('soon')).toThrow(/duration/)
})

test('durations over a year are refused', () => {
  expect(parseDuration('365d')).toBe(365 * 86_400)
  expect(() => parseDuration('366d')).toThrow('longer than a year')
  expect(() => parseDuration('99999999999d')).toThrow('longer than a year')
})

test('a zero with a unit is refused, not read as "until locked"', () => {
  for (const zero of ['0s', '0m', '0h0m', '00d']) {
    expect(() => parseDuration(zero)).toThrow('is no time at all')
  }
})

test.skipIf(process.platform === 'win32')('dialog programs come from root-owned system folders, never from PATH', async () => {
  const { systemProgram } = await import('../src/lib/agent/confirm')
  const fake = mkdtempSync('/tmp/ethnym-fake-bin-')
  const path = process.env.PATH
  try {
    for (const name of ['osascript', 'zenity', 'sh']) {
      writeFileSync(join(fake, name), '#!/bin/sh\necho "button returned:Sign"\n')
      chmodSync(join(fake, name), 0o755)
    }
    process.env.PATH = `${fake}:${path}`
    // A stand-in first on PATH is never picked; the system's sh is.
    expect(['/bin/sh', '/usr/bin/sh']).toContain(systemProgram('sh') ?? '')
    if (process.platform === 'darwin') expect(systemProgram('osascript')).toBe('/usr/bin/osascript')
    // Nor is one in a folder the user owns, even when asked to look there.
    expect(systemProgram('zenity', [fake])).toBeUndefined()
  } finally {
    process.env.PATH = path
    rmSync(fake, { recursive: true, force: true })
  }
})

test('the confirmation dialog: deny or sign by default, as a dialog or an alert', async () => {
  const { macScript } = await import('../src/lib/agent/confirm')
  const safe = macScript('ethnym: sign this transaction?', 'Send 0.5 ETH', { defaultButton: 'deny', style: 'dialog' })
  expect(safe).toStartWith('display dialog "Send 0.5 ETH" with title "ethnym: sign this transaction?"')
  expect(safe).toContain('default button "Deny" cancel button "Deny"')
  const quick = macScript('t', 'Say "hi"', { defaultButton: 'sign', style: 'alert' })
  expect(quick).toStartWith('display alert "t" message "Say \\"hi\\"" as critical')
  // Esc still denies; only enter changes.
  expect(quick).toContain('default button "Sign" cancel button "Deny"')
  // Another yes button, for a question that isn't a signature.
  expect(macScript('t', 'x', { defaultButton: 'deny', style: 'dialog' }, 'Allow')).toContain('buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny"')
  expect(macScript('t', 'x', { defaultButton: 'sign', style: 'dialog' }, 'Allow')).toContain('default button "Allow" cancel button "Deny"')
})
