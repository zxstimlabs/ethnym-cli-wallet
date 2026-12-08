import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519'
import { accountPrivateKey } from '../src/lib/account-key'
import { WalletError } from '../src/lib/errors'
import { encryptSecretPhrase } from '../src/lib/ethnym-wallet'
import { weakKdf } from '../src/lib/keystore-kdf'
import { readPassword } from '../src/lib/password'
import { listSshIdentities } from '../src/lib/ssh-agent'
import { linkSshKey, listSshLinks, passwordFromSshAgent, pickSshKey, unlinkSshKey } from '../src/lib/ssh-link'
import { insertWallets } from '../src/lib/wallet-table'
import { addAccount, importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL_PHRASE, useTempHome } from './helpers'

useTempHome()

// A fake ssh-agent speaking the real protocol, with an Ed25519 key that signs
// deterministically and an "ECDSA" key whose signatures are random each time.
const enc = new TextEncoder()
const str = (b: Uint8Array) => {
  const out = new Uint8Array(4 + b.length)
  new DataView(out.buffer).setUint32(0, b.length)
  out.set(b, 4)
  return out
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
const edSecret = ed25519.utils.randomPrivateKey()
const edBlob = cat(str(enc.encode('ssh-ed25519')), str(ed25519.getPublicKey(edSecret)))
const ecBlob = cat(str(enc.encode('ecdsa-sha2-nistp256')), str(enc.encode('nistp256')), str(crypto.getRandomValues(new Uint8Array(65))))
let loaded = [
  { blob: edBlob, comment: 'laptop ed25519', sign: (data: Uint8Array) => ed25519.sign(data, edSecret), type: 'ssh-ed25519' },
  { blob: ecBlob, comment: 'yubikey ecdsa', sign: () => crypto.getRandomValues(new Uint8Array(64)), type: 'ecdsa-sha2-nistp256' },
]

let server: Server
let dir: string
const pipe = `\\\\.\\pipe\\ethnym-ssh-test-${crypto.randomUUID()}`
const socket = () => (windows ? pipe : join(dir, 'agent'))
const windows = process.platform === 'win32'
beforeAll(async () => {
  // A Unix socket, or on Windows a named pipe, like the OpenSSH agent's.
  dir = windows ? '' : mkdtempSync('/tmp/ethnym-ssh-')
  server = createServer((conn) => {
    conn.on('data', (chunk: Buffer) => {
      const msg = new Uint8Array(chunk).slice(4)
      const view = new DataView(msg.buffer)
      let reply: Uint8Array
      if (msg[0] === 11) {
        const count = new Uint8Array(4)
        new DataView(count.buffer).setUint32(0, loaded.length)
        reply = cat(new Uint8Array([12]), count, ...loaded.flatMap((k) => [str(k.blob), str(enc.encode(k.comment))]))
      } else {
        const blobLen = view.getUint32(1)
        const blob = msg.slice(5, 5 + blobLen)
        const dataLen = view.getUint32(5 + blobLen)
        const data = msg.slice(9 + blobLen, 9 + blobLen + dataLen)
        const key = loaded.find((k) => Buffer.from(k.blob).equals(Buffer.from(blob)))
        reply = key ? cat(new Uint8Array([14]), str(cat(str(enc.encode(key.type)), str(key.sign(data))))) : new Uint8Array([5])
      }
      conn.write(str(reply))
    })
  })
  await new Promise<void>((resolve) => server.listen(socket(), resolve))
  process.env.SSH_AUTH_SOCK = socket()
})
afterAll(() => {
  server.close()
  if (!windows) rmSync(dir, { recursive: true, force: true })
  delete process.env.SSH_AUTH_SOCK
})

describe('ssh-agent unlock', () => {
  test('finds the agent: SSH_AUTH_SOCK, or the Windows OpenSSH pipe', async () => {
    const { sshAgentSocket } = await import('../src/lib/ssh-agent')
    expect(sshAgentSocket()).toBe(socket())
    const saved = process.env.SSH_AUTH_SOCK
    delete process.env.SSH_AUTH_SOCK
    try {
      expect(sshAgentSocket()).toBe(windows ? String.raw`\\.\pipe\openssh-ssh-agent` : undefined)
    } finally {
      process.env.SSH_AUTH_SOCK = saved
    }
  })

  test('lists keys and marks which can unlock a wallet', async () => {
    const keys = await listSshIdentities()
    expect(keys.map((k) => [k.type, k.deterministic])).toEqual([
      ['ssh-ed25519', true],
      ['ecdsa-sha2-nistp256', false],
    ])
    expect(keys[0]?.fingerprint).toStartWith('SHA256:')
    expect((await pickSshKey()).comment).toBe('laptop ed25519')
    await expect(pickSshKey('yubikey ecdsa')).rejects.toMatchObject({ code: 'SSH_KEY_UNSUPPORTED' })
    await expect(pickSshKey('nope')).rejects.toMatchObject({ code: 'SSH_KEY_NOT_FOUND' })
  })

  test('a linked key opens the password for every account of the wallet', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    await expect(linkSshKey(wallet, 'wrong', await pickSshKey())).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
    const link = await linkSshKey(wallet, 'pw', await pickSshKey())
    expect(link).toMatchObject({ label: 'Anvil', key: { comment: 'laptop ed25519' } })
    expect(await listSshLinks()).toHaveLength(1)

    expect(await passwordFromSshAgent(wallet)).toBe('pw')
    const second = await addAccount(wallet, 'pw')
    expect(await passwordFromSshAgent((await resolveWallet(second.address)).wallet)).toBe('pw')
    // Agents get it without a prompt or ETHNYM_PASSWORD.
    expect(await readPassword({}, 'Anvil', wallet)).toBe('pw')

    expect(await unlinkSshKey(wallet)).toBe(true)
    expect(await passwordFromSshAgent(wallet)).toBeUndefined()
  })

  test('a keystore re-encrypted with scrypt keeps its link, for the saved record and a copy held from before', async () => {
    const old = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Old')
    insertWallets([old])
    await linkSshKey(old, 'pw', await pickSshKey())
    await accountPrivateKey(old, 'pw')
    const { wallet } = await resolveWallet(old.address)
    expect(weakKdf(wallet)).toBe(false)
    expect(await passwordFromSshAgent(wallet)).toBe('pw')
    expect(await passwordFromSshAgent(old)).toBe('pw')
  })

  test('a link to a key that changes signatures is refused', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    const ecdsa = (await listSshIdentities())[1]!
    await expect(linkSshKey(wallet, 'pw', ecdsa)).rejects.toMatchObject({ code: 'SSH_KEY_UNSUPPORTED' })
  })

  test('without the linked key loaded, the password comes another way', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const { wallet } = await resolveWallet()
    await linkSshKey(wallet, 'pw', await pickSshKey())
    const before = loaded
    loaded = loaded.slice(1)
    try {
      expect(await passwordFromSshAgent(wallet)).toBeUndefined()
      const error = await readPassword({}, 'Anvil', wallet).catch((e: WalletError) => e)
      expect(error).toMatchObject({ code: 'PASSWORD_REQUIRED' })
    } finally {
      loaded = before
    }
  })
})
