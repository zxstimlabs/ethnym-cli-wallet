import { readFile } from 'node:fs/promises'
import type { Wallet } from '@/types/wallet'
import { WalletError } from './errors'
import { canPrompt, promptSecret } from './prompt'
import { passwordFromSshAgent } from './ssh-link'
import { passwordFromTouchId } from './touchid-link'

/** Where a password can come from besides the terminal. */
export type PasswordSource = {
  /** A file holding the password. Never a --password flag: it would land in shell history and `ps`. */
  passwordFile?: string | undefined
  /** The environment variable to read it from: ETHNYM_PASSWORD, or ETHNYM_BACKUP_PASSWORD for backups. */
  envVar?: string
}

/** The password in a file: its contents without the final line break. */
async function passwordFromFile(path: string): Promise<string> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    throw new WalletError('INVALID_INPUT', `Can't read the password file ${path}`)
  }
  return text.replace(/\r?\n$/, '')
}

/** The environment variables that can hold a password. */
export const SECRET_ENV = ['ETHNYM_PASSWORD', 'ETHNYM_BACKUP_PASSWORD'] as const

/**
 * This process's environment without the passwords in it, for a program ethnym
 * starts that doesn't need them (the background update check, a new build's
 * trial run): a long-lived process would keep a password where `ps eww` shows it.
 */
export function envWithoutSecrets(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !(SECRET_ENV as readonly string[]).includes(key)) out[key] = value
  }
  return out
}

export const NOT_INTERACTIVE_HINT =
  'Run `ethnym unlock` in a terminal first, link an SSH key with `ethnym ssh link` or Touch ID with `ethnym touchid link`, or set ETHNYM_PASSWORD or --password-file.'

/**
 * The password for unlocking a wallet: --password-file, then ETHNYM_PASSWORD,
 * then the wallet's linked ssh-agent key (`ethnym ssh link`), then its Touch ID
 * link (`ethnym touchid link`), then a prompt when a person is at the terminal.
 * Fails with PASSWORD_REQUIRED otherwise, so agents never hang waiting for input.
 * `purpose` is what the Touch ID prompt says it's for (passwordFromTouchId).
 */
export async function readPassword(source: PasswordSource, label: string, wallet?: Wallet, purpose?: string): Promise<string> {
  if (source.passwordFile) return passwordFromFile(source.passwordFile)
  const fromEnv = process.env[source.envVar ?? 'ETHNYM_PASSWORD']
  if (fromEnv) return fromEnv
  let why = ''
  if (wallet) {
    const fromSsh = await passwordFromSshAgent(wallet)
    if (fromSsh !== undefined) return fromSsh
    try {
      const fromTouchId = await passwordFromTouchId(wallet, purpose)
      if (fromTouchId !== undefined) return fromTouchId
    } catch (error) {
      // Cancelled, timed out or unavailable: someone at the terminal can type the password instead.
      if (!canPrompt()) throw error
      why = `${(error as Error).message}. `
    }
  }
  if (!canPrompt()) throw new WalletError('PASSWORD_REQUIRED', `${label} needs its password`, { hint: NOT_INTERACTIVE_HINT })
  const password = await promptSecret(`${why}Password for ${label}: `)
  if (!password) throw new WalletError('PASSWORD_REQUIRED', 'No password entered')
  return password
}

/**
 * A password for a new keystore. At a terminal it's typed twice, since a typo
 * here locks the wallet for good. The web wallet asks once; it has a show button.
 */
export async function readNewPassword(source: PasswordSource, label = 'the new wallet'): Promise<string> {
  if (source.passwordFile) return requireNonEmpty(await passwordFromFile(source.passwordFile))
  const fromEnv = process.env[source.envVar ?? 'ETHNYM_PASSWORD']
  if (fromEnv) return fromEnv
  if (!canPrompt()) {
    throw new WalletError('PASSWORD_REQUIRED', `${label} needs a password`, {
      hint: `Set ${source.envVar ?? 'ETHNYM_PASSWORD'} or pass --password-file.`,
    })
  }
  const password = requireNonEmpty(await promptSecret(`New password for ${label}: `))
  if ((await promptSecret('Type it again: ')) !== password) {
    throw new WalletError('INVALID_INPUT', "The passwords don't match")
  }
  return password
}

function requireNonEmpty(password: string): string {
  if (!password) throw new WalletError('PASSWORD_REQUIRED', 'The password is empty')
  return password
}
