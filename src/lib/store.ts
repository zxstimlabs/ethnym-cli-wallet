import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { RELEASE_BUILD } from '../version'
import { join } from 'node:path'
import { VERSION } from '../version'
import { WalletError } from './errors'
import { report } from './progress'

/**
 * Where ethnym keeps its data: $ETHNYM_HOME, or ~/.ethnym. A dev build (not
 * from `bun run build:all`) uses ~/.ethnym-dev instead, so it never touches an
 * installed ethnym's wallets, or upgrades its database. Everything is in one
 * SQLite database there, ethnym.db, readable only by the user (it holds the
 * wallets' encrypted keys):
 *
 *   wallets       saved wallets, one row each: the web wallet's record (its
 *                 "wallets" list), whole, by address and id (wallet-table.ts)
 *   documents     the web wallet's other localStorage keys, one JSON document
 *                 each, the same JSON: state, address-book, custom-tokens,
 *                 custom-nfts, settings; and the CLI's own: safes,
 *                 safe-proposals, ssh-links, touchid-links; and, not in
 *                 backups, update-check and rpc-usage (rpc-usage.ts), and
 *                 rpc-account (rpc-account.ts)
 *   transactions  transactions sent from here: the web wallet's IndexedDB
 *                 activity table (transactions.ts)
 *   logs          what was done here, when logs are on (logs.ts)
 *   pending       transactions sent from here and not mined yet, until they
 *                 are, or are replaced (pending.ts). Not in backups: they're
 *                 settled within minutes, and the chain has the outcome.
 *
 * Every read-then-write runs in one transaction (`transact`, `updateStore`), so
 * the app, the CLI and the agent can write at once without losing a change.
 * The database has a version: a newer ethnym upgrades it with the MIGRATIONS
 * it hasn't had, after saving a copy to pre-migration/, and an older one leaves
 * a newer database alone. Before the database these were JSON files; the first
 * run imports them, then deletes them once it's sure the database holds them
 * (removeImportedFiles). Deleted rows are overwritten (secure_delete), and
 * upgrade copies go after SNAPSHOT_DAYS. Backups (backup.ts) export it all as JSON.
 */
export function ethnymHome(): string {
  return process.env.ETHNYM_HOME || join(homedir(), RELEASE_BUILD ? '.ethnym' : '.ethnym-dev')
}

export type StoreDoc =
  | 'state'
  | 'address-book'
  | 'custom-tokens'
  | 'custom-nfts'
  | 'settings'
  | 'ssh-links'
  | 'touchid-links'
  | 'safes'
  | 'safe-proposals'
  | 'update-check'
  | 'rpc-usage'
  | 'rpc-account'
  /** Nonces taken by transactions being signed or just sent (nonces.ts). */
  | 'nonces'

const DOCS: readonly StoreDoc[] = ['state', 'address-book', 'custom-tokens', 'custom-nfts', 'settings', 'ssh-links', 'touchid-links', 'safes', 'safe-proposals']

export const DATABASE_FILE = 'ethnym.db'

/** Creates the folder if needed. Only the user can read it: it holds encrypted keys. */
export async function ensureHome(): Promise<string> {
  return ensureHomeSync()
}

function ensureHomeSync(): string {
  const home = ethnymHome()
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    // mkdir leaves an existing folder's mode alone.
    if (process.platform !== 'win32') chmodSync(home, 0o700)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    const where = process.env.ETHNYM_HOME ? 'Point ETHNYM_HOME at a folder, or unset it.' : 'Move that file out of the way.'
    if (code === 'EEXIST' || code === 'ENOTDIR') {
      throw new WalletError('STORAGE_ERROR', `ethnym's home ${home} isn't a folder: there's a file in the way`, { hint: where })
    }
    throw new WalletError('STORAGE_ERROR', `ethnym can't use ${home} as its home folder: ${error instanceof Error ? error.message : String(error)}`, {
      hint: 'Check that you can write to it.',
    })
  }
  return home
}

// ── The database ─────────────────────────────────────────────────────────────

/**
 * One step in the database's history. The first creates the tables; each later
 * one changes them (new tables, columns, indexes, reshaped documents) and runs
 * once, in order, when a database older than this ethnym opens. Steps are only
 * ever added: once one has shipped, never edit it.
 */
export type Migration = { version: number; about: string; up: (db: Database) => void }

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    about: 'Wallets, documents, sent transactions and logs',
    up: (db) =>
      db.exec(`
        CREATE TABLE documents (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE wallets (
          position INTEGER PRIMARY KEY,
          id TEXT NOT NULL,
          address TEXT NOT NULL,
          record TEXT NOT NULL
        );
        CREATE INDEX wallets_by_address ON wallets (address);
        CREATE INDEX wallets_by_id ON wallets (id);
        CREATE TABLE transactions (
          id INTEGER PRIMARY KEY,
          chain_id INTEGER NOT NULL,
          tx_hash TEXT NOT NULL,
          from_address TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          record TEXT NOT NULL,
          UNIQUE (chain_id, tx_hash)
        );
        CREATE INDEX transactions_by_sender ON transactions (from_address, timestamp);
        CREATE TABLE logs (id INTEGER PRIMARY KEY, time TEXT NOT NULL, entry TEXT NOT NULL);
        CREATE INDEX logs_by_time ON logs (time);
      `),
  },
  {
    version: 2,
    about: 'Pending transactions: sent from here, not mined yet',
    // One row per transaction sent; a sped-up, cancelled or replaced one shares
    // its chain, sender and nonce with what replaced it (pending.ts).
    up: (db) =>
      db.exec(`
        CREATE TABLE pending (
          id INTEGER PRIMARY KEY,
          chain_id INTEGER NOT NULL,
          tx_hash TEXT NOT NULL,
          sender TEXT NOT NULL,
          nonce INTEGER NOT NULL,
          wallet TEXT NOT NULL,
          sent_at INTEGER NOT NULL,
          entry TEXT NOT NULL,
          UNIQUE (chain_id, tx_hash)
        );
        CREATE INDEX pending_by_sender ON pending (chain_id, sender, nonce);
        CREATE INDEX pending_by_wallet ON pending (wallet);
      `),
  },
]

let migrations = MIGRATIONS

/** For tests: another history, to check upgrades with. null puts the real one back. */
export function setMigrations(list: readonly Migration[] | null): void {
  closeDatabase()
  migrations = list ?? MIGRATIONS
}

/** The database version this ethnym writes: its last migration's. */
export function schemaVersion(): number {
  return migrations[migrations.length - 1]!.version
}

/** Upgrade snapshots kept in pre-migration/, newest first. */
const SNAPSHOTS_KEPT = 3

/**
 * Upgrade snapshots older than this are deleted. An upgrade gone wrong shows
 * long before, and a snapshot keeps keys as they were: wallets deleted since,
 * keystores from before they were re-encrypted (keystore-kdf.ts).
 */
const SNAPSHOT_DAYS = 30

let open: { path: string; db: Database } | undefined

/**
 * This home's database, opened (and created, upgraded, or filled from the old
 * JSON files) on first use. One stays open per process; tests switch homes,
 * which closes the previous one.
 */
export function database(): Database {
  const path = join(ethnymHome(), DATABASE_FILE)
  if (open?.path === path) return open.db
  open?.db.close()
  open = undefined
  const db = openDatabase(path)
  open = { path, db }
  return db
}

/** Closes the database, if open. For tests and for moving the file. */
export function closeDatabase(): void {
  open?.db.close()
  open = undefined
}

function openDatabase(path: string): Database {
  const home = ensureHomeSync()
  let db: Database | undefined
  try {
    db = new Database(path, { create: true, strict: true })
    // Before anything is written, so the -wal and -shm files SQLite makes take the same mode.
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    db.exec('PRAGMA busy_timeout = 10000')
    // A database from a newer ethnym is left exactly as it is.
    const found = storedVersion(db)
    if (found > schemaVersion()) throw tooNew(path, found)
    // WAL lets the app read while the CLI writes. The mode is kept in the file, but
    // switching to it needs the database to itself, and SQLite doesn't wait for that:
    // processes opening a new database at once retry for a moment.
    retryWhileBusy(() => db!.exec('PRAGMA journal_mode = WAL'))
    // Every commit reaches the disk before it returns: these are wallets.
    db.exec('PRAGMA synchronous = FULL')
    // Deleted rows are overwritten with zeros, not left in free pages: a deleted
    // wallet's keystore, or one from before it was re-encrypted.
    db.exec('PRAGMA secure_delete = ON')
    if (found < schemaVersion()) {
      // A copy first, so an upgrade that goes wrong in a way SQLite can't undo still loses nothing.
      const snapshot = found > 0 ? snapshotBeforeUpgrade(db, home, found) : undefined
      const imported = upgrade(db, path, home, snapshot)
      if (imported.length) moveImportedFiles(home, imported)
    }
    removeImportedFiles(db, home)
    pruneSnapshots(home)
    return db
  } catch (error) {
    db?.close()
    if (error instanceof WalletError) throw error
    throw new WalletError('STORAGE_ERROR', `${path} can't be opened: ${error instanceof Error ? error.message : String(error)}`, {
      hint: "ethnym never replaces a database it can't read. Move it aside and restore a backup, or check the disk.",
    })
  }
}

function retryWhileBusy(run: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return run()
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || attempt >= 500) throw error
      Bun.sleepSync(10)
    }
  }
}

/** The version a database is at: 0 for a new one. */
function storedVersion(db: Database): number {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()) return 0
  const row = db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | null
  return row ? Number(row.value) : 0
}

function tooNew(path: string, found: number): WalletError {
  return new WalletError('DATABASE_TOO_NEW', `${path} is from a newer ethnym (database version ${found}; ethnym ${VERSION} knows up to ${schemaVersion()})`, {
    hint: 'Nothing was changed. Update ethnym (`ethnym update`, or install it again) to use it.',
  })
}

/**
 * Runs the steps the database hasn't had, in one transaction, and records the
 * new version. A new database also gets the old JSON files, if any. Returns the
 * files imported. Another ethnym upgrading at the same moment waits, then finds
 * nothing left to do.
 */
function upgrade(db: Database, path: string, home: string, snapshot: string | undefined): string[] {
  try {
    return db
      .transaction(() => {
        const from = storedVersion(db)
        if (from > schemaVersion()) throw tooNew(path, from)
        if (from === schemaVersion()) return []
        db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        for (const step of migrations) if (step.version > from) step.up(db)
        db.query("INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(schemaVersion()))
        if (from > 0) return []
        const imported = importJsonFiles(db, home)
        if (imported.length) db.query("INSERT INTO meta (key, value) VALUES ('imported-json', ?)").run(new Date().toISOString())
        return imported
      })
      .immediate()
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw new WalletError('STORAGE_ERROR', `Upgrading ${path} to database version ${schemaVersion()} failed: ${error instanceof Error ? error.message : String(error)}`, {
      hint: `Nothing was changed${snapshot ? `, and a copy from before is in ${snapshot}` : ''}. Install the previous ethnym to keep using it, and report this.`,
    })
  }
}

/**
 * Copies the database to pre-migration/ before an upgrade, readable only by the
 * user (it holds the wallets' encrypted keys). Keeps the newest few.
 */
function snapshotBeforeUpgrade(db: Database, home: string, from: number): string {
  report('Saving a copy of the database before upgrading it…')
  const dir = join(home, 'pre-migration')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(dir, `ethnym-v${from}-${stamp}-${process.pid}.db`)
  // A consistent copy, even while another ethnym writes; never the live file and its WAL.
  db.query('VACUUM INTO ?').run(file)
  if (process.platform !== 'win32') chmodSync(file, 0o600)
  const old = readdirSync(dir)
    .filter((f) => /^ethnym-v\d+-.*\.db$/.test(f))
    .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
    .toSorted((a, b) => b.at - a.at || b.f.localeCompare(a.f))
    .slice(SNAPSHOTS_KEPT)
  for (const { f } of old) rmSync(join(dir, f), { force: true })
  return file
}

/** Deletes upgrade snapshots older than SNAPSHOT_DAYS. Never fails opening the database. */
function pruneSnapshots(home: string): void {
  const dir = join(home, 'pre-migration')
  if (!existsSync(dir)) return
  try {
    const before = Date.now() - SNAPSHOT_DAYS * 86_400_000
    for (const f of readdirSync(dir)) {
      if (/^ethnym-v\d+-.*\.db$/.test(f) && statSync(join(dir, f)).mtimeMs < before) rmSync(join(dir, f), { force: true })
    }
  } catch {
    // Tried again at the next start.
  }
}

// ── The JSON files from before the database ─────────────────────────────────

function readJsonFile(home: string, file: string): unknown {
  const path = join(home, file)
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new WalletError('STORAGE_ERROR', `${path} isn't valid JSON, so ethnym can't move it into ${DATABASE_FILE}`, {
      hint: 'Fix or move the file. Nothing was changed.',
    })
  }
}

/** Imports what the JSON files held. Throws, changing nothing, if one can't be read. */
function importJsonFiles(db: Database, home: string): string[] {
  const imported: string[] = []
  const wallets = readJsonFile(home, 'wallets.json')
  if (wallets !== undefined) {
    if (!Array.isArray(wallets)) throw new WalletError('STORAGE_ERROR', `${join(home, 'wallets.json')} should hold a list of wallets`, { hint: 'Fix or move the file. Nothing was changed.' })
    for (const record of wallets) insertWalletRow(db, record)
    imported.push('wallets.json')
  }
  for (const doc of DOCS) {
    let value = readJsonFile(home, `${doc}.json`)
    if (value === undefined) continue
    // The switch for logs was called activityLog.
    if (doc === 'settings' && value && typeof value === 'object' && 'activityLog' in value) {
      const { activityLog, ...rest } = value as Record<string, unknown>
      value = { ...rest, logs: activityLog }
    }
    db.query('INSERT INTO documents (key, value) VALUES (?, ?)').run(doc, JSON.stringify(value))
    imported.push(`${doc}.json`)
  }
  // Sent transactions: transactions-history.json, or activity.json before it was renamed.
  for (const file of ['transactions-history.json', 'activity.json']) {
    const records = readJsonFile(home, file)
    if (records === undefined) continue
    if (!Array.isArray(records)) throw new WalletError('STORAGE_ERROR', `${join(home, file)} should hold a list of transactions`, { hint: 'Fix or move the file.' })
    for (const record of records) insertTransactionRow(db, record)
    imported.push(file)
  }
  const log = join(home, 'activity.jsonl')
  if (existsSync(log)) {
    for (const line of readFileSync(log, 'utf8').split('\n')) {
      try {
        const entry = JSON.parse(line) as { time?: unknown; action?: unknown }
        if (typeof entry.time !== 'string') continue
        // Its switch's actions were log.on, log.off and log.clear.
        if (typeof entry.action === 'string' && entry.action.startsWith('log.')) entry.action = `logs.${entry.action.slice(4)}`
        db.query('INSERT INTO logs (time, entry) VALUES (?, ?)').run(entry.time, JSON.stringify(entry))
      } catch {}
    }
    imported.push('activity.jsonl')
  }
  return imported
}

/**
 * Moves imported files to pre-sqlite/, so nothing reads them by mistake, for
 * removeImportedFiles to delete. A file there already (from another import) is
 * kept under a new name, `wallets.json.<time>`.
 */
function moveImportedFiles(home: string, files: string[]): void {
  const dir = join(home, 'pre-sqlite')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const file of files) {
    try {
      renameSync(join(home, file), join(dir, existsSync(join(dir, file)) ? `${file}.${Date.now()}` : file))
    } catch {
      // Imported already; a file left behind is only a stale copy.
    }
  }
}

/**
 * Deletes pre-sqlite/ once it's sure the database holds what it held: its
 * wallets.json has the wallets' encrypted keys, and touchid-links.json their
 * encrypted passwords, which shouldn't outlive a wallet deleted here. Sure
 * means every wallet in it is saved in the database, or this database
 * imported it in one import (so a wallet missing now was deleted since). A
 * file it can't read, or any doubt, keeps the folder: it may be the only copy
 * of a key. Never fails opening the database.
 */
function removeImportedFiles(db: Database, home: string): void {
  const dir = join(home, 'pre-sqlite')
  if (!existsSync(dir)) return
  try {
    const files = readdirSync(dir)
    const importedHere = db.query("SELECT 1 FROM meta WHERE key = 'imported-json'").get() !== null
    if ((importedHere && !files.some((f) => /\.\d+$/.test(f))) || savesEveryWallet(db, dir, files)) rmSync(dir, { recursive: true, force: true })
  } catch {
    // Kept, and checked again at the next start.
  }
}

/** Whether every wallet in pre-sqlite's wallets.json (and its renamed copies) is saved in the database. Throws for a file it can't read. */
function savesEveryWallet(db: Database, dir: string, files: string[]): boolean {
  const saved = db.query('SELECT 1 FROM wallets WHERE address = ?')
  for (const file of files.filter((f) => /^wallets\.json(\.\d+)?$/.test(f))) {
    const list: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    if (!Array.isArray(list)) return false
    const records: unknown[] = list
    for (const record of records) {
      const address: unknown = typeof record === 'object' && record !== null && 'address' in record ? record.address : undefined
      if (typeof address !== 'string' || saved.get(address.toLowerCase()) === null) return false
    }
  }
  return true
}

/**
 * Adds a saved wallet: the web wallet's record, kept whole (unknown fields too),
 * after the others. Doesn't check for duplicates; wallets.ts does. Throws for a
 * record without an address, so a wallet is never dropped quietly.
 */
export function insertWalletRow(db: Database, record: unknown): void {
  const r = record as { id?: unknown; address?: unknown }
  if (typeof r?.address !== 'string') {
    throw new WalletError('STORAGE_ERROR', 'A wallet record has no address', { hint: 'Nothing was changed. Check the wallet list it came from.' })
  }
  db.query('INSERT INTO wallets (id, address, record) VALUES (?, ?, ?)').run(typeof r.id === 'string' ? r.id.toLowerCase() : '', r.address.toLowerCase(), JSON.stringify(record))
}

/** Adds a sent transaction, the web wallet's activity record. False when it's there already (same chain and hash). */
export function insertTransactionRow(db: Database, record: unknown): boolean {
  const r = record as { txHash?: unknown; chainId?: unknown; from?: unknown; timestamp?: unknown }
  if (typeof r?.txHash !== 'string' || typeof r.chainId !== 'number' || typeof r.from !== 'string') return false
  const { changes } = db
    .query('INSERT OR IGNORE INTO transactions (chain_id, tx_hash, from_address, timestamp, record) VALUES (?, ?, ?, ?, ?)')
    .run(r.chainId, r.txHash.toLowerCase(), r.from.toLowerCase(), typeof r.timestamp === 'number' ? r.timestamp : Date.now(), JSON.stringify(record))
  return changes > 0
}

// ── Documents ────────────────────────────────────────────────────────────────

/**
 * Runs `fn` in one transaction that holds the database for writing, so what it
 * reads can't change before it writes. Inside another transaction, it's part of
 * that one. `fn` must be synchronous: do network calls and key derivation first.
 */
export function transact<T>(fn: () => T): T {
  const db = database()
  const run = () => {
    const result = fn()
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('transact() needs a synchronous function')
    return result
  }
  return db.inTransaction ? run() : retryBusy(() => db.transaction(run).immediate())
}

/** A transaction that couldn't get the database in time: tell the caller to try again. */
function retryBusy<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error
    throw new WalletError('STORAGE_ERROR', 'Another ethnym is busy writing to the database', { retryable: true, hint: 'Try again in a moment.' })
  }
}

/** A document, or `fallback` when there's none. */
export function readDoc<T>(doc: StoreDoc, fallback: T): T {
  const row = database().query('SELECT value FROM documents WHERE key = ?').get(doc) as { value: string } | null
  return row ? (JSON.parse(row.value) as T) : fallback
}

export function writeDoc(doc: StoreDoc, value: unknown): void {
  retryBusy(() =>
    database().query('INSERT INTO documents (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(doc, JSON.stringify(value)),
  )
}

export async function readStore<T>(doc: StoreDoc, fallback: T): Promise<T> {
  return readDoc(doc, fallback)
}

export async function writeStore(doc: StoreDoc, value: unknown): Promise<void> {
  writeDoc(doc, value)
}

/** Reads a document, changes it with `update` (synchronous) and writes it back, in one transaction. */
export async function updateStore<T>(doc: StoreDoc, fallback: T, update: (value: T) => T): Promise<T> {
  return transact(() => {
    const next = update(readDoc(doc, fallback))
    writeDoc(doc, next)
    return next
  })
}
