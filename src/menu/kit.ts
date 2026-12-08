import * as p from '@clack/prompts'
import { walletLabel } from '@/lib/wallet-meta'
import type { Wallet } from '@/types/wallet'
import { type Outcome, outcome } from '../lib/explain'
import { withProgress } from '../lib/progress'
import { signsWithout } from '../lib/signer'
import { qrForTerminal } from '../lib/qr-text'
import { hasTouchIdLink, passwordFromTouchId } from '../lib/touchid-link'
import { errorText, isTouchIdFailure, knownPassword } from '../tui/util'

// The building blocks of menu mode: prompts that go back on esc, a spinner
// that shows the lib's progress messages, and secrets shown on the alternate
// screen so they don't stay in the terminal's scrollback.

/** Thrown when someone presses esc or ctrl+c at a prompt: back to the menu above. */
export class Back extends Error {
  constructor() {
    super('back')
  }
}

/** A prompt's answer, or Back when it was cancelled. */
function answer<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new Back()
  return value as Exclude<T, symbol>
}

export async function choose<T>(message: string, options: { value: T; label: string; hint?: string }[], initialValue?: T): Promise<T> {
  return answer(await p.select<T>({ message, options: options as never, initialValue, maxItems: 12 }))
}

/** Picks any number of options (space toggles, enter confirms). */
export async function chooseMany<T>(message: string, options: { value: T; label: string; hint?: string }[]): Promise<T[]> {
  return answer(await p.multiselect<T>({ message, options: options as never, required: false, maxItems: 12 }))
}

export async function ask(
  message: string,
  { placeholder, initial, optional = false, validate }: { placeholder?: string; initial?: string; optional?: boolean; validate?: (v: string) => string | undefined } = {},
): Promise<string> {
  const value = answer(
    await p.text({
      message,
      placeholder,
      initialValue: initial,
      validate: (v) => (!optional && !(v ?? '').trim() ? 'Required' : validate?.(v ?? '')),
    }),
  )
  return (value ?? '').trim()
}

export async function askSecret(message: string, { optional = false } = {}): Promise<string> {
  return answer(await p.password({ message, validate: (v) => (!optional && !v ? 'Required' : undefined) })) ?? ''
}

export async function askFile(message: string): Promise<string> {
  return answer(await p.path({ message }))
}

export async function yes(message: string, initialValue = true): Promise<boolean> {
  return answer(await p.confirm({ message, initialValue }))
}

/** A new password, typed twice. */
export async function newPassword(what: string): Promise<string> {
  for (;;) {
    const first = await askSecret(`New password for ${what}`)
    const second = await askSecret('Type it again')
    if (first === second) return first
    p.log.warn("The passwords don't match. Try again.")
  }
}

/**
 * A wallet's password: known (ETHNYM_PASSWORD or a linked SSH key), from
 * Touch ID when the wallet is linked, or typed. Touch ID failing falls back to
 * typing. With `always`, it's typed, to confirm something sensitive.
 */
export async function walletPassword(wallet: Wallet, { always = false, purpose }: { always?: boolean; purpose?: string } = {}): Promise<string> {
  if (!always) {
    const known = await knownPassword(wallet)
    if (known !== undefined) return known
    if (await hasTouchIdLink(wallet)) {
      try {
        const viaTouchId = await run(`Waiting for Touch ID to unlock ${walletLabel(wallet)}…`, () => passwordFromTouchId(wallet, purpose), () => 'Unlocked with Touch ID')
        if (viaTouchId !== undefined) return viaTouchId
      } catch (error) {
        // The spinner said why. Type it instead.
        if (!touchIdFailed(error)) throw error
      }
    }
  }
  return askSecret(`Password for ${walletLabel(wallet)}`)
}

/** Asks for a wallet's password when it can't sign without one (or, with `alsoTouchId`, when Touch ID would). */
async function passwordIfNeeded(w: Wallet | null, alsoTouchId: boolean, label: string): Promise<string | undefined> {
  if (!w) return undefined
  const route = await signsWithout(w)
  return route === null || (alsoTouchId && route === 'touchid') ? askSecret(`Password for ${label}`) : undefined
}

/**
 * Signs with the wallet, and the gas station too when it pays: asks for each
 * password that's needed, and again for Touch ID's after a cancelled prompt.
 */
export async function signWithPasswords<T>(wallet: Wallet, station: Wallet | null, sign: (password?: string, stationPassword?: string) => Promise<T>): Promise<T> {
  // One after the other: two prompts can't share the terminal.
  const passwords = async (alsoTouchId: boolean) => {
    const password = await passwordIfNeeded(wallet, alsoTouchId, walletLabel(wallet))
    return [password, await passwordIfNeeded(station, alsoTouchId, station ? `the gas station, ${walletLabel(station)}` : '')] as const
  }
  try {
    return await sign(...(await passwords(false)))
  } catch (error) {
    // Touch ID was cancelled or couldn't ask: the password works too.
    if (!touchIdFailed(error)) throw error
    return sign(...(await passwords(true)))
  }
}

/** A run() that failed because Touch ID didn't give the password. */
export function touchIdFailed(error: unknown): boolean {
  return error instanceof Shown && isTouchIdFailure(error.original)
}

/**
 * Runs `fn` behind a spinner that says what's happening: `first` right away,
 * then the lib's progress messages, with the time it has taken. Ends with
 * `done` (or the last message), or the error.
 */
export async function run<T>(first: string, fn: () => Promise<T>, done?: (result: T) => string): Promise<T> {
  const spinner = p.spinner({ indicator: 'timer' })
  let last = first
  spinner.start(first)
  try {
    const result = await withProgress((message) => {
      last = message
      spinner.message(message)
    }, fn)
    spinner.stop(done ? done(result) : last.replace(/…$/, ''))
    return result
  } catch (error) {
    spinner.error(errorText(error))
    throw new Shown(error)
  }
}

/** An error the spinner already showed. */
export class Shown extends Error {
  constructor(readonly original: unknown) {
    super(errorText(original))
  }
}

/**
 * Shows something sensitive on the terminal's alternate screen, and wipes it
 * when the person is done reading: it never reaches the scrollback.
 */
export async function showPrivately(title: string, lines: string[]): Promise<void> {
  process.stdout.write('\u001B[?1049h\u001B[H')
  try {
    p.note(lines.join('\n'), title)
    await p.text({ message: 'Press enter to hide it', placeholder: '' })
  } finally {
    process.stdout.write('\u001B[?1049l')
  }
}

/** What to do while a transaction sent from the menus waits to be mined. */
export const WHILE_WAITING = 'Activity → Pending shows when it is, and speeds it up or cancels it.'

/** A transaction's result in sentences: what it did, then what became of it (a warning when it failed or another took its place). */
export function showOutcome(did: string, r: Outcome, options?: { replacing?: boolean }): void {
  const text = `${did}\n${outcome(r, WHILE_WAITING, options)}`
  if (r.replacedBy || r.status === 'reverted') p.log.warn(text)
  else p.log.success(text)
}

export function showQr(text: string): void {
  process.stdout.write(`${qrForTerminal(text)}\n`)
}

export { p }
