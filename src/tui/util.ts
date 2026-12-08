import type { Wallet } from '@/types/wallet'
import { WalletError } from '../lib/errors'
import { withProgress } from '../lib/progress'
import { passwordFromSshAgent } from '../lib/ssh-link'
import { passwordFromTouchId } from '../lib/touchid-link'

/**
 * Shows `first` right away, then the lib's progress messages as they come,
 * while `fn` runs. `setBusy` is the panel's loader message.
 */
export function track<T>(setBusy: (message: string) => void, first: string, fn: () => Promise<T>): Promise<T> {
  setBusy(first)
  return withProgress(setBusy, fn)
}

/** Lets the screen show a message before synchronous work (key derivation) blocks it. */
export const paint = () => new Promise((resolve) => setTimeout(resolve, 30))

/** A wallet's password when no one needs to type it: ETHNYM_PASSWORD, or its linked SSH key. Never asks Touch ID. */
export async function knownPassword(wallet: Wallet): Promise<string | undefined> {
  if (process.env.ETHNYM_PASSWORD) return process.env.ETHNYM_PASSWORD
  return passwordFromSshAgent(wallet).catch(() => undefined)
}

/** Added to a password field's label when leaving it blank asks Touch ID. */
export const BLANK_FOR_TOUCH_ID = ' (blank: Touch ID)'

/**
 * What a password form submitted: the typed password, the known one, or Touch
 * ID's when the field was left blank, its prompt saying `purpose`.
 */
export async function passwordFor(wallet: Wallet, typed: string | undefined, known: string | undefined, purpose?: string): Promise<string> {
  if (typed) return typed
  if (known !== undefined) return known
  const viaTouchId = await passwordFromTouchId(wallet, purpose)
  if (viaTouchId === undefined) throw new WalletError('PASSWORD_REQUIRED', 'Type the password')
  return viaTouchId
}

/** Touch ID didn't give the password (cancelled, timed out, unavailable, broken link): ask for it instead. */
export function isTouchIdFailure(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && code.startsWith('TOUCHID_')
}

/** An error as one line for a status message. */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const hint = (error as { hint?: string }).hint
    return hint ? `${error.message}. ${hint}` : error.message
  }
  return String(error)
}

export type Status = { tone: 'ok' | 'error' | 'info'; text: string } | undefined

export const toneColor = { ok: 'green', error: 'red', info: 'yellow' } as const
