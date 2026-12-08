import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadLogs, logsOn } from '../src/lib/logs'
import { loadContacts } from '../src/lib/contacts'
import { Database } from 'bun:sqlite'
import { closeDatabase, database, MIGRATIONS, type Migration, readDoc, setMigrations, transact, updateStore, writeDoc } from '../src/lib/store'
import { loadTransactions, sentTransactions } from '../src/lib/transactions'
import { insertWallets, walletCount } from '../src/lib/wallet-table'
import { importSecretWallet, listWallets, loadState, loadWallets, resolveWallet, selectWallet } from '../src/lib/wallets'
import { getAddress } from 'viem'
import { encryptSecretPhrase } from '../src/lib/ethnym-wallet'
import { ANVIL, ANVIL_PHRASE, SLOW_TEST_MS, useTempHome, VITALIK } from './helpers'
import { stringContaining } from './matchers'

const home = useTempHome()

const tx = (n: number, extra: object = {}) => ({
  id: n,
  txHash: `0x${String(n).repeat(64).slice(0, 64)}`,
  from: ANVIL[0],
  to: VITALIK,
  chainId: 1,
  type: 'native',
  nativeValue: String(n),
  timestamp: n,
  ...extra,
})

function writeJson(file: string, value: unknown) {
  mkdirSync(home.path(), { recursive: true })
  writeFileSync(join(home.path(), file), typeof value === 'string' ? value : JSON.stringify(value))
}

/** A line of the logs from before the database (activity.jsonl). */
const logLine = (time: string, text: string, action = 'contact.add') => JSON.stringify({ time, action, text, via: 'cli' })

/** How SQLite would run a query, to see which index it uses. */
const plan = (sql: string) => JSON.stringify(database().query(`EXPLAIN QUERY PLAN ${sql}`).all('x'))

/** The copies saved before upgrading the database. */
const snapshots = () => readdirSync(join(home.path(), 'pre-migration'))
/** The schema version a database says it has. */
const stored = (db: Database) => (db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value

test('the first run imports the JSON files from before the database, then deletes them', async () => {
  const wallet = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Anvil')
  writeJson('wallets.json', [wallet])
  writeJson('state.json', { activeWallet: { id: wallet.id, address: wallet.address } })
  writeJson('address-book.json', [{ id: 'c1', name: 'Vitalik', address: VITALIK }])
  // Sent transactions, under both names they had; the same one in both is kept once.
  writeJson('activity.json', [tx(1), tx(2)])
  writeJson('transactions-history.json', [tx(2), tx(3)])
  // The logs from before the database, with a line a crash cut short.
  writeJson('activity.jsonl', `${logLine('2026-12-01T00:00:00.000Z', 'first', 'log.on')}\n${logLine('2026-12-02T00:00:00.000Z', 'second')}\n{"time":"2026-12-0`)
  writeJson('settings.json', { rpcList: [], activeRpc: null, offlineMode: false, activityLog: true })

  expect((await listWallets()).map((w) => w.address)).toEqual([ANVIL[0]])
  expect(walletCount()).toBe(1)
  expect((await loadState()).activeWallet?.address).toBe(ANVIL[0])
  expect((await loadContacts())[0]?.name).toBe('Vitalik')
  expect((await loadTransactions()).map((r) => r.nativeValue)).toEqual(['1', '2', '3'])
  expect((await sentTransactions(ANVIL[0].toLowerCase(), 1)).map((r) => r.nativeValue)).toEqual(['3', '2', '1'])
  expect((await loadLogs()).map((e) => [e.action, e.text])).toEqual([['contact.add', 'second'], ['logs.on', 'first']])
  expect(await logsOn()).toBe(true)

  for (const file of ['wallets.json', 'state.json', 'address-book.json', 'settings.json', 'activity.json', 'transactions-history.json', 'activity.jsonl']) {
    expect(existsSync(join(home.path(), file))).toBe(false)
  }
  expect(existsSync(join(home.path(), 'pre-sqlite'))).toBe(false)

  // A JSON file that turns up later (an older ethnym) is left alone.
  closeDatabase()
  writeJson('address-book.json', [])
  expect((await loadContacts()).length).toBe(1)
  expect(existsSync(join(home.path(), 'address-book.json'))).toBe(true)
})

test('a home that is a file, not a folder, is a STORAGE_ERROR that says how to fix it', async () => {
  mkdirSync(join(home.path(), '..'), { recursive: true })
  writeFileSync(home.path(), 'not a folder')
  await expect(listWallets()).rejects.toMatchObject({
    code: 'STORAGE_ERROR',
    message: stringContaining("isn't a folder"),
    hint: stringContaining('ETHNYM_HOME'),
  })
})

test("a JSON file that can't be read stops the import, changing nothing", async () => {
  writeJson('address-book.json', [{ id: 'c1', name: 'Vitalik', address: VITALIK }])
  writeJson('wallets.json', '[{"id": "cut short')
  await expect(listWallets()).rejects.toMatchObject({ code: 'STORAGE_ERROR', message: stringContaining('wallets.json') })
  expect(readFileSync(join(home.path(), 'wallets.json'), 'utf8')).toBe('[{"id": "cut short')
  expect(existsSync(join(home.path(), 'address-book.json'))).toBe(true)

  // A wallet without an address is never dropped quietly: the import stops.
  writeJson('wallets.json', [{ id: 'no-address' }])
  await expect(listWallets()).rejects.toMatchObject({ code: 'STORAGE_ERROR', message: stringContaining('no address') })
  expect(existsSync(join(home.path(), 'wallets.json'))).toBe(true)

  // Fixed, it imports on the next run.
  writeJson('wallets.json', [])
  expect(await listWallets()).toEqual([])
  expect((await loadContacts()).length).toBe(1)
  expect(existsSync(join(home.path(), 'address-book.json'))).toBe(false)
  expect(existsSync(join(home.path(), 'pre-sqlite'))).toBe(false)
})

// pre-sqlite/, as an earlier ethnym left it.
const dir = () => join(home.path(), 'pre-sqlite')
/** Leaves pre-sqlite/ as an earlier ethnym did, with these files, and opens the database again. */
function leave(files: Record<string, unknown>) {
  closeDatabase()
  mkdirSync(dir(), { recursive: true })
  for (const [file, value] of Object.entries(files)) writeFileSync(join(dir(), file), typeof value === 'string' ? value : JSON.stringify(value))
  database()
}
const kept = () => existsSync(dir())
const imported = () => database().query("INSERT INTO meta (key, value) VALUES ('imported-json', '2026-11-01T00:00:00.000Z')").run()

describe('pre-sqlite/, left by an earlier ethnym', () => {
  const old = encryptSecretPhrase(ANVIL_PHRASE, 'pw', 'Old')

  test('is deleted when this database imported it: a wallet missing now was deleted here since', () => {
    imported()
    leave({ 'wallets.json': [old], 'touchid-links.json': [{ keystore: 'x' }] })
    expect(kept()).toBe(false)
  })

  test("is kept while it has a wallet this database doesn't, and goes once it does (a backup restored, say)", async () => {
    leave({ 'wallets.json': [old], 'address-book.json': [] })
    expect(kept()).toBe(true)
    insertWallets([old])
    closeDatabase()
    database()
    expect(kept()).toBe(false)
  })

  test('is kept when two imports left it: the first may be from a database since lost', () => {
    imported()
    leave({ 'wallets.json': [old], 'wallets.json.1764547200000': [] })
    expect(kept()).toBe(true)
  })

  test("is kept when a file can't be read, and opening the database never fails over it", () => {
    leave({ 'wallets.json': '[{"address": "0x cut' })
    expect(kept()).toBe(true)
    expect(walletCount()).toBe(0)
  })
})

test('deleted rows are overwritten, not left in free pages', () => {
  expect(database().query('PRAGMA secure_delete').get()).toEqual({ secure_delete: 1 })
})

test('a transaction that throws changes nothing, and must be synchronous', async () => {
  writeDoc('state', { activeWallet: null })
  expect(() =>
    transact(() => {
      writeDoc('state', { activeWallet: { id: 'x', address: ANVIL[0] } })
      throw new Error('no')
    }),
  ).toThrow('no')
  expect(readDoc('state', {})).toEqual({ activeWallet: null })
  expect(() => transact(() => Promise.resolve(1))).toThrow('synchronous')
})

test('processes writing at once lose no change', async () => {
  database() // created once, as the first run would
  const script = join(home.path(), '..', 'writer.ts')
  writeFileSync(
    script,
    `import { updateStore } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'lib', 'store.ts'))}
for (let i = 0; i < 100; i++) await updateStore('state', { n: 0 }, (s) => ({ ...s, n: (s.n ?? 0) + 1 }))`,
  )
  const writers = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, script], { env: { ...process.env }, stderr: 'pipe' }))
  const codes = await Promise.all(writers.map((w) => w.exited))
  expect(codes).toEqual([0, 0, 0, 0])
  await updateStore<{ n?: number }>('state', {}, (s) => ({ ...s, n: (s.n ?? 0) + 1 }))
  expect(readDoc<{ n: number }>('state', { n: 0 }).n).toBe(401)
}, SLOW_TEST_MS)

test('thousands of wallets: one row each, found by address or id without reading them all', async () => {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  const [template] = await loadWallets()
  const many = Array.from({ length: 5000 }, (_, i) => ({
    ...template!,
    id: crypto.randomUUID(),
    name: `W${i}`,
    address: getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`),
  }))
  insertWallets(many)
  expect(walletCount()).toBe(5001)
  expect((await resolveWallet(many[4321]!.address.toLowerCase())).wallet.name).toBe('W4321')
  expect((await resolveWallet(many[10]!.id.toUpperCase())).wallet.name).toBe('W10')
  expect((await resolveWallet()).wallet.address).toBe(ANVIL[0])
  await selectWallet(many[99]!.address)
  expect((await resolveWallet()).wallet.name).toBe('W99')
  expect((await listWallets()).length).toBe(5001)
  await expect(importSecretWallet({ secret: ANVIL_PHRASE, name: 'Again', password: 'pw' })).rejects.toMatchObject({ code: 'DUPLICATE' })
  expect(plan('SELECT record FROM wallets WHERE address = ?')).toContain('wallets_by_address')
  expect(plan('SELECT record FROM wallets WHERE id = ?')).toContain('wallets_by_id')
})

describe('upgrading the database', () => {
  // The version this ethnym writes, and a newer one's.
  const now = MIGRATIONS.at(-1)!.version
  const next = now + 1
  const v2: Migration = {
    version: next,
    about: 'A table',
    up: (db) => db.exec("CREATE TABLE extra (x TEXT); INSERT INTO extra VALUES ('ran')"),
  }
  afterEach(() => setMigrations(null))

  test('a newer ethnym upgrades it once, after saving a copy', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    setMigrations([...MIGRATIONS, v2])
    expect(walletCount()).toBe(1)
    expect(stored(database())).toBe(String(next))
    expect(database().query('SELECT x FROM extra').all()).toEqual([{ x: 'ran' }])
    // The copy is the database as it was, readable only by the user.
    const [copy] = snapshots()
    expect(copy).toMatch(new RegExp(`^ethnym-v${now}-.*\\.db$`))
    const file = join(home.path(), 'pre-migration', copy!)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    const before = new Database(file, { readonly: true })
    expect(stored(before)).toBe(String(now))
    expect(before.query('SELECT count(*) AS n FROM wallets').get()).toEqual({ n: 1 })
    before.close()
    // Opening it again runs nothing more.
    closeDatabase()
    expect(walletCount()).toBe(1)
    expect(database().query('SELECT count(*) AS n FROM extra').get()).toEqual({ n: 1 })
    expect(snapshots()).toHaveLength(1)
  })

  test('copies older than 30 days are deleted at the next start', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    setMigrations([...MIGRATIONS, v2])
    database()
    const [fresh] = snapshots()
    const stale = join(home.path(), 'pre-migration', `ethnym-v${now}-2026-01-01T00-00-00-000Z-1.db`)
    writeFileSync(stale, '')
    const day = 86_400_000
    utimesSync(stale, new Date(Date.now() - 31 * day), new Date(Date.now() - 31 * day))
    utimesSync(join(home.path(), 'pre-migration', fresh!), new Date(Date.now() - 29 * day), new Date(Date.now() - 29 * day))
    closeDatabase()
    database()
    expect(snapshots()).toEqual([fresh!])
  })

  test('an older ethnym leaves a newer database alone', async () => {
    setMigrations([...MIGRATIONS, v2])
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    setMigrations(null)
    await expect(listWallets()).rejects.toMatchObject({ code: 'DATABASE_TOO_NEW', hint: stringContaining('ethnym update') })
    setMigrations([...MIGRATIONS, v2])
    expect(walletCount()).toBe(1)
    expect(stored(database())).toBe(String(next))
  })

  test('a step that fails changes nothing, and says where the copy is', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    setMigrations([
      ...MIGRATIONS,
      {
        version: next,
        about: 'Breaks halfway',
        up: (db) => {
          db.exec('CREATE TABLE half (x TEXT)')
          throw new Error('boom')
        },
      },
    ])
    await expect(listWallets()).rejects.toMatchObject({ code: 'STORAGE_ERROR', message: stringContaining('boom'), hint: stringContaining('pre-migration') })
    setMigrations(null)
    expect(walletCount()).toBe(1)
    expect(stored(database())).toBe(String(now))
    expect(database().query("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeNull()
  })

  test('keeps the newest three copies', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
    const steps = [...MIGRATIONS]
    for (let version = next; version <= now + 5; version++) {
      steps.push({ version, about: `Step ${version}`, up: () => {} })
      setMigrations([...steps])
      expect(walletCount()).toBe(1)
    }
    expect(snapshots().map((f) => f.split('-')[1] ?? '').toSorted()).toEqual([now + 2, now + 3, now + 4].map((v) => `v${v}`).toSorted())
  })
})
