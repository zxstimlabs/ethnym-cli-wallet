import { expect, test } from 'bun:test'
import { z } from 'incur'
import { join } from 'node:path'
import { encrypt } from '@/lib/crypto'
import { addLog, loadLogs } from '../src/lib/logs'
import { backupFileName, createBackup, createPlainBackup, isPlainBackup, openBackup, openPlainBackup, restoreBackup } from '../src/lib/backup'
import { addContact, loadContacts } from '../src/lib/contacts'
import { qrRows } from '../src/lib/qr-text'
import { loadSafes } from '../src/lib/safe/safes'
import { setLogs, setOfflineMode } from '../src/lib/settings-store'
import { readStore, writeStore } from '../src/lib/store'
import { loadTransactions, recordTransaction } from '../src/lib/transactions'
import { importSecretWallet, listWallets, loadState } from '../src/lib/wallets'
import type { SafeRecord } from '../src/types/safe'
import { ANVIL, ANVIL_KEY_1, ANVIL_PHRASE, runCli, SLOW_TEST_MS, useTempHome, VITALIK } from './helpers'

const home = useTempHome()

/** Moves to a fresh, empty home folder, as on another device. */
function newDevice() {
  process.env.ETHNYM_HOME = join(home.path(), '..', `device-${crypto.randomUUID()}`)
}

test('a backup restores wallets, contacts and activity on another device', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await addContact({ name: 'Vitalik', address: VITALIK })
  await recordTransaction({ txHash: '0xabc', from: ANVIL[0], to: VITALIK, chainId: 1, type: 'native', nativeValue: '1' })
  const { backup, counts } = await createBackup('backup pw')
  expect(backup).toMatchObject({ format: 'wallet-backup', version: 1, encryption: { kdf: 'PBKDF2', kdfIterations: 600_000, algorithm: 'AES-GCM-256' } })
  expect(counts).toMatchObject({ wallets: 1, contacts: 1, transactions: 1 })
  expect(JSON.stringify(backup)).not.toContain(ANVIL[0])

  newDevice()
  await setOfflineMode(true)
  await importSecretWallet({ secret: ANVIL_KEY_1, name: 'Here', password: 'pw' })
  await expect(openBackup(backup, 'wrong')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
  const restored = await restoreBackup(await openBackup(backup, 'backup pw'))
  expect(restored.wallets).toEqual({ added: 1, skipped: 0 })
  expect((await listWallets()).map((w) => w.label)).toEqual(['Here', 'Anvil'])
  expect((await loadContacts())[0]?.address).toBe(VITALIK)
  expect((await loadTransactions())[0]?.txHash).toBe('0xabc')
  // Restoring again adds nothing; the device's own selection stays.
  expect((await restoreBackup(await openBackup(backup, 'backup pw'))).wallets).toEqual({ added: 0, skipped: 1 })
  expect((await loadState()).activeWallet?.address).toBe(ANVIL[1])
})

test('reads web wallet backups, including the old "um-wallet-backup" name', async () => {
  const payload = { wallets: [], activeWalletAddress: null, contacts: [], settings: { rpcList: [], activeRpc: null, offlineMode: false }, activity: [] }
  const { kdfSalt, iv, data } = await encrypt(JSON.stringify(payload), 'pw')
  const file = {
    format: 'um-wallet-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    encryption: { kdf: 'PBKDF2', kdfHash: 'SHA-256', kdfIterations: 600_000, kdfSalt, algorithm: 'AES-GCM-256', iv },
    data,
  }
  expect(await openBackup(file, 'pw')).toMatchObject({ wallets: [], contacts: [] })
  await expect(openBackup({ ...file, format: 'other' }, 'pw')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(openBackup({ ...file, version: 2 }, 'pw')).rejects.toMatchObject({ code: 'UNSUPPORTED_WALLET' })
  expect(backupFileName(new Date('2026-12-03T10:00:00Z'))).toBe('ethnym-cli-backup-2026-12-03.json')
})

test('QR codes have a quiet zone and two modules per character', () => {
  const rows = qrRows(VITALIK)
  // A version-3 code is 29 modules; with a 2-module quiet zone, 33 wide and 17 rows high.
  expect(rows[0]).toHaveLength(33)
  expect(rows).toHaveLength(17)
  expect(rows[0]!.trim()).toBe('')
  expect(rows.join('')).toMatch(/^[ █▀▄]+$/)
})

const SAFE: SafeRecord = {
  id: 'safe-1',
  name: 'Team',
  address: '0x00000000000000000000000000000000000000Aa',
  setup: null,
  networks: { ethereum: { deployed: true } } as unknown as SafeRecord['networks'],
  createdAt: 1,
}

test('backups carry Safes, their proposals and the logs, but not unlock links', async () => {
  await setLogs(true)
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await writeStore('safes', [SAFE])
  await writeStore('safe-proposals', [{ id: 'p1', chain: 'ethereum', safe: SAFE.address }])
  await writeStore('touchid-links', [{ keystore: 'k', key: 'x', peer: 'y' }])
  const { backup, counts } = await createBackup('backup pw')
  expect(counts).toMatchObject({ wallets: 1, safes: 1, proposals: 1, logs: 2 })

  newDevice()
  await writeStore('safes', [{ ...SAFE, id: 'other', address: '0x00000000000000000000000000000000000000bB' }])
  const restored = await restoreBackup(await openBackup(backup, 'backup pw'))
  expect(restored).toMatchObject({ safes: { added: 1, skipped: 0 }, proposals: { added: 1, skipped: 0 }, logs: { added: 2, skipped: 0 } })
  // The name was taken here, so the restored one says where it came from.
  expect((await loadSafes()).map((s) => s.name)).toEqual(['Team', 'Team (restored)'])
  expect(await readStore('touchid-links', [])).toEqual([])
  expect((await loadLogs()).map((e) => e.action)).toEqual(['wallet.import', 'logs.on'])
  // Again: nothing new.
  expect(await restoreBackup(await openBackup(backup, 'backup pw'))).toMatchObject({ safes: { added: 0, skipped: 1 }, logs: { added: 0, skipped: 2 } })
})

test('an encrypted backup of a well-used ethnym, with over a MB of logs, exports and restores', async () => {
  await setLogs(true)
  for (let i = 0; i < 4000; i++) await addLog({ action: 'contact.add', text: `${i} ${'x'.repeat(240)}` })
  const { backup, counts } = await createBackup('backup pw')
  expect(counts.logs).toBe(4001)
  expect(JSON.stringify(backup).length).toBeGreaterThan(1_000_000)

  newDevice()
  const restored = await restoreBackup(await openBackup(backup, 'backup pw'))
  expect(restored.logs).toEqual({ added: 4001, skipped: 0 })
}, SLOW_TEST_MS)

test('a plain backup is readable JSON and restores without a password', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  await recordTransaction({ txHash: '0xabc', from: ANVIL[0], to: VITALIK, chainId: 1, type: 'native', nativeValue: '1' })
  const { backup, counts } = await createPlainBackup()
  expect(backup).toMatchObject({ format: 'wallet-backup-plain', version: 1, contents: { activeWalletAddress: ANVIL[0] } })
  expect(counts).toMatchObject({ wallets: 1, transactions: 1 })
  const text = JSON.stringify(backup)
  expect(text).toContain(ANVIL[0])
  expect(text).not.toContain('test test test')
  expect(isPlainBackup(JSON.parse(text))).toBe(true)
  expect(backupFileName(new Date('2026-12-03T10:00:00Z'), { plain: true })).toBe('ethnym-cli-backup-plain-2026-12-03.json')

  newDevice()
  const restored = await restoreBackup(openPlainBackup(JSON.parse(text)))
  expect(restored).toMatchObject({ wallets: { added: 1, skipped: 0 }, transactions: { added: 1, skipped: 0 } })
  expect((await loadState()).activeWallet?.address).toBe(ANVIL[0])
  expect(() => openPlainBackup({ format: 'wallet-backup-plain', version: 2, contents: {} })).toThrow()
  expect(() => openPlainBackup({ format: 'wallet-backup-plain', version: 1, contents: { wallets: [{ id: 'x' }] } })).toThrow('without an address')
})

test('`backup export --plain` needs --yes without a terminal', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  const out = join(home.path(), '..')
  expect((await runCli(['backup', 'export', '--plain', '--out', out])).data).toMatchObject({ code: 'TTY_REQUIRED' })
  const made = await runCli(['backup', 'export', '--plain', '--yes', '--out', out], z.looseObject({ file: z.string() }))
  expect(made.exit).toBe(0)
  expect(made.data).toMatchObject({ encrypted: false, counts: { wallets: 1 } })
  newDevice()
  expect((await runCli(['backup', 'restore', made.data.file])).data).toMatchObject({ wallets: { added: 1, skipped: 0 } })
})
