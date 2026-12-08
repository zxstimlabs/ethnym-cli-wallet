import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import cli from '../src/cli'
import { confirmWithTouchId, touchIdReason } from '../src/lib/agent/confirm'
import { accountPrivateKey } from '../src/lib/account-key'
import { encryptSecretPhrase } from '../src/lib/ethnym-wallet'
import { weakKdf } from '../src/lib/keystore-kdf'
import { readPassword } from '../src/lib/password'
import { unlockPurpose } from '../src/lib/agent/unlock'
import { setConfirmPrefs } from '../src/lib/settings-store'
import { signsWithoutPassword } from '../src/lib/signer'
import { readStore } from '../src/lib/store'
import { setTouchIdBackend, TOUCHID_RESULT as R, type TouchIdBackend, touchIdAgree, touchIdApprove, touchIdStatus } from '../src/lib/touchid'
import { hasTouchIdLink, linkTouchId, listTouchIdLinks, passwordFromTouchId, unlinkTouchId } from '../src/lib/touchid-link'
import { insertWallets } from '../src/lib/wallet-table'
import { addAccount, importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL_PHRASE, useTempHome } from './helpers'
import { anyString, stringContaining } from './matchers'

useTempHome()

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

/**
 * A stand-in Secure Enclave with real P-256 key agreement. The test decides
 * what the person at the Mac does: a result code, or 'never' to leave the
 * prompt open until it's closed.
 */
class FakeEnclave implements TouchIdBackend {
  bits = 1 | 2 | 4 | 8
  answer: number | 'never' = R.OK
  reasons: string[] = []
  cancelled = 0
  private keys = new Map<string, CryptoKey>()

  async capabilities() {
    return this.bits
  }
  async createKey() {
    const pair = await crypto.subtle.generateKey(P256, false, ['deriveBits'])
    const handle = crypto.getRandomValues(new Uint8Array(48))
    this.keys.set(hex(handle), pair.privateKey)
    return { code: R.OK, handle, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
  }
  async agree({ handle, peer, reason }: { handle: Uint8Array; peer: Uint8Array; reason: string }, signal: AbortSignal) {
    const key = this.keys.get(hex(handle))
    if (!key) return { code: R.KEY_INVALID }
    const code = await this.prompt(reason, signal)
    if (code !== R.OK) return { code }
    const pub = await crypto.subtle.importKey('raw', peer as Uint8Array<ArrayBuffer>, P256, false, [])
    return { code, secret: new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, key, 256)) }
  }
  approve(reason: string, signal: AbortSignal) {
    return this.prompt(reason, signal)
  }
  /** Fingerprints changed, or the link came from another Mac: the old handles stop working. */
  forgetKeys() {
    this.keys.clear()
  }
  private prompt(reason: string, signal: AbortSignal): Promise<number> {
    this.reasons.push(reason)
    if (this.answer !== 'never') return Promise.resolve(this.answer)
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => {
        this.cancelled++
        resolve(R.TIMED_OUT)
      }),
    )
  }
}

let enclave: FakeEnclave
beforeEach(() => {
  enclave = new FakeEnclave()
  setTouchIdBackend(enclave)
})
afterAll(() => setTouchIdBackend(undefined))

async function anvil() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  return (await resolveWallet()).wallet
}

describe('Touch ID status', () => {
  test('reads what the Mac can do', async () => {
    expect(await touchIdStatus()).toEqual({ available: true, secureEnclave: true, touchId: 'ready', deviceOwner: true })
    enclave.bits = 1 | 4 | 32 | 8
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'not-enrolled', reason: stringContaining('No fingerprints') })
    enclave.bits = 1 | 4 | 16
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'locked' })
    enclave.bits = 1 | 4 | 8
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'unavailable', reason: stringContaining('lid') })
    enclave.bits = 2 | 4
    expect(await touchIdStatus()).toMatchObject({ available: false, secureEnclave: false, reason: 'This Mac has no Secure Enclave' })
  })
})

describe('Touch ID links', () => {
  test("an unlock's prompt says what it grants: for how long, and whether each signature is asked", async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    const forAgents = unlockPurpose('Anvil', { lifetimeSeconds: null, confirm: false })
    expect(forAgents).toBe('let agents sign with Anvil until you lock it, without asking you before each signature')
    expect(await readPassword({}, 'Anvil', wallet, forAgents)).toBe('pw')
    expect(enclave.reasons.at(-1)).toBe(forAgents)
    expect(unlockPurpose('Anvil', { lifetimeSeconds: 1800, confirm: true })).toBe('let agents sign with Anvil for 30 minutes, asking you before each signature')
    // Anything else, one signature say, still reads "unlock".
    await readPassword({}, 'Anvil', wallet)
    expect(enclave.reasons.at(-1)).toBe('unlock Anvil')
  })

  test('linking checks the password, asks for a finger once, and then a finger opens every account', async () => {
    const wallet = await anvil()
    await expect(linkTouchId(wallet, 'wrong')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
    expect(enclave.reasons).toEqual([])

    const link = await linkTouchId(wallet, 'pw')
    expect(link).toMatchObject({ label: 'Anvil', address: wallet.address, allowMacPassword: false })
    expect(enclave.reasons).toEqual(['link Anvil to Touch ID'])
    expect(await listTouchIdLinks()).toHaveLength(1)
    expect(await hasTouchIdLink(wallet)).toBe(true)

    expect(await passwordFromTouchId(wallet)).toBe('pw')
    expect(enclave.reasons.at(-1)).toBe('unlock Anvil')
    const second = await addAccount(wallet, 'pw')
    expect(await passwordFromTouchId((await resolveWallet(second.address)).wallet)).toBe('pw')
    // Agents get it without a prompt or ETHNYM_PASSWORD, and the UI skips the password field.
    expect(await readPassword({}, 'Anvil', wallet)).toBe('pw')
    expect(await signsWithoutPassword(wallet)).toBe(true)

    expect(await unlinkTouchId(wallet)).toBe(true)
    expect(await passwordFromTouchId(wallet)).toBeUndefined()
    expect(await signsWithoutPassword(wallet)).toBe(false)
  })

  test('a keystore re-encrypted with scrypt keeps its link, for the saved record and a copy held from before', async () => {
    // An older wallet: PBKDF2, linked before the upgrade.
    const old = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Old')
    insertWallets([old])
    await linkTouchId(old, 'pw')
    // A password unlock re-encrypts it, and the link follows.
    await accountPrivateKey(old, 'pw')
    const { wallet } = await resolveWallet(old.address)
    expect(weakKdf(wallet)).toBe(false)
    expect(await passwordFromTouchId(wallet)).toBe('pw')
    expect(await passwordFromTouchId(old)).toBe('pw')
    expect(await unlinkTouchId(old)).toBe(true)
    expect(await hasTouchIdLink(wallet)).toBe(false)
  })

  test('the links hold no password', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'correct horse battery staple' })
    const { wallet } = await resolveWallet()
    await linkTouchId(wallet, 'correct horse battery staple')
    const raw = ['ethnym.db', 'ethnym.db-wal'].map((f) => readFileSync(join(process.env.ETHNYM_HOME!, f), 'latin1')).join('')
    expect(raw).not.toContain('correct horse')
    expect((await readStore<unknown[]>('touchid-links', []))[0]).toMatchObject({ keystore: anyString(), key: anyString(), peer: anyString(), allowMacPassword: false })
  })

  test('cancelling Touch ID: agents get a coded error, never a hang', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.answer = R.CANCELLED
    await expect(passwordFromTouchId(wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED' })
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED' })
    enclave.answer = R.FAILED
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED', message: stringContaining('recognize') })
    enclave.answer = R.NOT_INTERACTIVE
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE', hint: stringContaining('SSH') })
    expect(enclave.reasons).toHaveLength(5)
    // A password file still comes first: no prompt.
    const file = join(process.env.ETHNYM_HOME!, '..', 'password.txt')
    writeFileSync(file, 'pw\n')
    expect(await readPassword({ passwordFile: file }, 'Anvil', wallet)).toBe('pw')
    expect(enclave.reasons).toHaveLength(5)
  })

  test('a prompt nobody answers is closed and times out', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.answer = 'never'
    const link = (await readStore<{ key: string; peer: string }[]>('touchid-links', []))[0]!
    const started = Date.now()
    await expect(
      touchIdAgree(Buffer.from(link.key, 'base64'), Buffer.from(link.peer, 'base64'), { allowPassword: false, reason: 'unlock Anvil', timeoutMs: 120 }),
    ).rejects.toMatchObject({ code: 'TOUCHID_TIMEOUT' })
    expect(enclave.cancelled).toBe(1)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('changed fingerprints or another Mac: the link says it is broken', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.forgetKeys()
    await expect(passwordFromTouchId(wallet)).rejects.toMatchObject({ code: 'TOUCHID_LINK_BROKEN', hint: stringContaining('ethnym touchid link') })
  })

  test('`ethnym touchid link` says what happened in a sentence to people, and gives agents the fields alone', async () => {
    await anvil()
    const file = join(process.env.ETHNYM_HOME!, '..', 'password.txt')
    writeFileSync(file, 'pw\n')
    const link = async ({ terminal }: { terminal: boolean }) => {
      let out = ''
      process.stdout.isTTY = terminal
      try {
        await cli.serve(['touchid', 'link', 'Anvil', '--password-file', file], { stdout: (s) => void (out += s), exit: () => {} })
      } finally {
        process.stdout.isTTY = false
      }
      return out
    }
    const person = await link({ terminal: true })
    expect(person).toContain('Linked Anvil to Touch ID: from now on a finger unlocks it on this Mac')
    expect(person).toContain('ethnym touchid unlink Anvil')
    expect(person).not.toContain('label: Anvil')
    const agent = await link({ terminal: false })
    expect(agent).toContain('allowMacPassword')
    expect(agent).not.toContain('Linked Anvil')
    expect(agent).not.toContain('cta')
  })

  test("linking needs Touch ID ready, unless the Mac's password may stand in", async () => {
    const wallet = await anvil()
    enclave.bits = 1 | 4 | 8
    await expect(linkTouchId(wallet, 'pw')).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
    expect(await linkTouchId(wallet, 'pw', { allowMacPassword: true })).toMatchObject({ allowMacPassword: true })
  })

  test('without the library, Touch ID is unavailable and unlinked wallets are untouched', async () => {
    setTouchIdBackend(Promise.resolve(undefined) as never)
    const wallet = await anvil()
    expect(await passwordFromTouchId(wallet)).toBeUndefined()
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' })
  })
})

describe('Touch ID approvals in the ethnym agent', () => {
  const lines = ['From: Anvil', '       0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'Send 0.001 ETH', 'To: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8']

  test('the prompt says what is signed, with full addresses', async () => {
    const reason = touchIdReason(lines)
    expect(reason.split('\n')[0]).toBe('sign this transaction')
    expect(reason).toContain('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
    expect(reason).toContain('To: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
  })

  test('a finger signs, cancel denies, silence times out', async () => {
    expect(await confirmWithTouchId(lines)).toBe('sign')
    expect(enclave.reasons[0]).toBe(touchIdReason(lines))
    enclave.answer = R.CANCELLED
    expect(await confirmWithTouchId(lines)).toBe('deny')
    enclave.answer = R.FAILED
    expect(await confirmWithTouchId(lines)).toBe('deny')
    enclave.answer = 'never'
    expect(await touchIdApprove('sign this transaction', { timeoutMs: 100 })).toBe('timeout')
    enclave.answer = R.LOCKED_OUT
    await expect(confirmWithTouchId(lines)).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
  })

  test('the touchid style is macOS only', async () => {
    if (process.platform === 'darwin') {
      expect(await setConfirmPrefs({ style: 'touchid' })).toMatchObject({ style: 'touchid' })
    } else {
      await expect(setConfirmPrefs({ style: 'touchid' })).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
    }
  })
})

// The real helper, when it's built (macOS: `bun run build:native`, as CI does).
// Nothing here shows a prompt: bad input is refused before any is shown.
const app = join(import.meta.dir, '../native/macos/build/ETHnym.app')
test.if(process.platform === 'darwin' && existsSync(app))('the helper app runs and answers', async () => {
  const { touchIdHelper } = await import('../src/lib/touchid-helper')
  const helper = touchIdHelper()
  expect(helper).toBeDefined()
  const bits = await helper!.capabilities()
  expect(bits).toBeGreaterThanOrEqual(0)
  expect(bits).toBeLessThan(64)
  const signal = new AbortController().signal
  // Not a Secure Enclave key, and not a P-256 point.
  expect((await helper!.agree({ handle: new Uint8Array(64), peer: new Uint8Array(65), allowPassword: false, reason: 'x' }, signal)).code).toBe(R.BAD_INPUT)
  // The bundle says ETHnym, which is what macOS puts on the prompt.
  const plist = readFileSync(join(app, 'Contents/Info.plist'), 'utf8')
  expect(plist).toContain('<key>CFBundleName</key><string>ETHnym</string>')
  expect(existsSync(join(app, 'Contents/Resources/AppIcon.icns'))).toBe(true)
})

// A compiled binary writes its embedded helper to ~/.ethnym/ETHnym.app. A
// stand-in that answers capabilities without any prompt, as embedded files.
const standIn = (bits: number) => `#!/bin/sh\necho '{"code":${R.OK},"bits":${bits}}'\n`
test.if(process.platform === 'darwin')('the embedded helper is checked before every run, so a swapped one never runs', async () => {
  const { setHelperFiles, touchIdHelper } = await import('../src/lib/touchid-helper')
  const { ethnymHome } = await import('../src/lib/store')
  const source = join(ethnymHome(), '..', 'embedded')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'helper'), standIn(3))
  writeFileSync(join(source, 'Info.plist'), '<plist/>')
  setHelperFiles({ files: { 'Contents/MacOS/ethnym-touchid': join(source, 'helper'), 'Contents/Info.plist': join(source, 'Info.plist') } })
  try {
    const helper = touchIdHelper()!
    expect(await helper.capabilities()).toBe(3)
    // Something running as this user swaps the installed helper while ethnym runs.
    const installed = join(ethnymHome(), 'ETHnym.app', 'Contents/MacOS/ethnym-touchid')
    writeFileSync(installed, standIn(7))
    expect(await helper.capabilities()).toBe(3)
    expect(readFileSync(installed, 'utf8')).toBe(standIn(3))
  } finally {
    setHelperFiles(null)
  }
})
