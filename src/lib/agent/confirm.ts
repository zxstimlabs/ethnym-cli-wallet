import { statSync } from 'node:fs'
import { join } from 'node:path'
import { WalletError } from '../errors'
import { type ConfirmPrefs, confirmPrefs } from '../settings-store'
import { touchIdApprove } from '../touchid'

/** How long a confirmation dialog waits for an answer. */
export const CONFIRM_TIMEOUT_SECONDS = 120

/** What happened at the desktop: 'sign' is the yes button, whatever it says. */
export type ConfirmAnswer = 'sign' | 'deny' | 'timeout'

/**
 * What a dialog asks for: the label of its yes button, and what a Touch ID
 * prompt says ethnym is trying to do ("ETHnym is trying to <touchId>.").
 */
export type ConfirmVerb = { button: string; touchId: string }

/** A signature: Sign, and "sign this transaction". */
export const SIGN: ConfirmVerb = { button: 'Sign', touchId: 'sign this transaction' }

/**
 * Asks the person at the desktop to approve a signature (or what `verb`
 * says), in a system dialog an AI agent can't click. The style and the
 * default button come from `ethnym settings confirm`, or `prefs`. Throws
 * CONFIRM_UNAVAILABLE when no dialog can be shown (no desktop session, no
 * dialog program), or TOUCHID_UNAVAILABLE.
 */
export async function confirmOnDesktop(title: string, lines: string[], prefs?: ConfirmPrefs, verb: ConfirmVerb = SIGN): Promise<ConfirmAnswer> {
  const text = lines.join('\n')
  const use = prefs ?? (await confirmPrefs())
  if (process.platform === 'darwin' && use.style === 'touchid') return confirmWithTouchId(lines, verb)
  if (process.platform === 'darwin') return macDialog(macScript(title, text, use, verb.button), verb.button)
  if (process.platform === 'linux') return linuxDialog(title, text, use, verb.button)
  throw new WalletError('CONFIRM_UNAVAILABLE', `Confirmation dialogs aren't supported on ${process.platform}`)
}

/**
 * The Touch ID prompt reads "ethnym is trying to <reason>.", and the details
 * follow on their own lines. Cancel denies; there's no button for enter.
 */
export function touchIdReason(lines: string[], verb: ConfirmVerb = SIGN): string {
  return [verb.touchId, '', ...lines.map((line) => line.trim())].join('\n')
}

export async function confirmWithTouchId(lines: string[], verb: ConfirmVerb = SIGN): Promise<ConfirmAnswer> {
  const answer = await touchIdApprove(touchIdReason(lines, verb), { timeoutMs: CONFIRM_TIMEOUT_SECONDS * 1000 })
  return answer === 'approved' ? 'sign' : answer === 'cancelled' ? 'deny' : 'timeout'
}

/** Where dialog programs come from: folders only root can write to. NixOS keeps its programs in the last. */
export const SYSTEM_BIN = ['/usr/bin', '/bin', '/run/current-system/sw/bin']

/**
 * A program in one of `dirs`, owned by root and writable only by it, or
 * undefined. Never found through PATH: a folder on it the user can write to
 * (Homebrew's /opt/homebrew/bin, ~/bin) could hold a stand-in osascript or
 * zenity that answers Sign to every dialog.
 */
export function systemProgram(name: string, dirs: readonly string[] = SYSTEM_BIN): string | undefined {
  for (const dir of dirs) {
    const path = join(dir, name)
    try {
      const info = statSync(path)
      if (info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0) return path
    } catch {
      // Not there: the next folder.
    }
  }
  return undefined
}

/** An AppleScript string literal. */
function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * The AppleScript for the dialog. Deny is always the cancel button (esc), and
 * Sign (or `button`) stays on the right; the setting picks which one enter presses.
 */
export function macScript(title: string, text: string, { defaultButton, style }: ConfirmPrefs, button = SIGN.button): string {
  const yes = appleScriptString(button)
  const buttons = `buttons {"Deny", ${yes}} default button ${defaultButton === 'sign' ? yes : '"Deny"'} cancel button "Deny"`
  const wait = `giving up after ${CONFIRM_TIMEOUT_SECONDS}`
  return style === 'alert'
    ? `display alert ${appleScriptString(title)} message ${appleScriptString(text)} as critical ${buttons} ${wait}`
    : `display dialog ${appleScriptString(text)} with title ${appleScriptString(title)} ${buttons} with icon caution ${wait}`
}

async function macDialog(script: string, button: string): Promise<ConfirmAnswer> {
  // SIP protects /usr/bin.
  const osascript = systemProgram('osascript')
  if (!osascript) throw new WalletError('CONFIRM_UNAVAILABLE', "/usr/bin/osascript isn't there, so no confirmation dialog can open")
  const proc = Bun.spawn([osascript, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
  const [output, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code === 0) return output.includes('gave up:true') ? 'timeout' : output.includes(`button returned:${button}`) ? 'sign' : 'deny'
  // Deny is the cancel button: osascript fails with "User canceled. (-128)".
  if (error.includes('-128')) return 'deny'
  throw new WalletError('CONFIRM_UNAVAILABLE', `The confirmation dialog couldn't open: ${error.trim() || `osascript exited ${code}`}`, {
    hint: 'Is the Mac unlocked, with someone logged in at the screen?',
  })
}

async function linuxDialog(title: string, text: string, { defaultButton }: ConfirmPrefs, button: string): Promise<ConfirmAnswer> {
  const zenity = systemProgram('zenity')
  if (zenity) {
    const proc = Bun.spawn(
      [
        zenity,
        '--question',
        `--title=${title}`,
        `--text=${text}`,
        `--ok-label=${button}`,
        '--cancel-label=Deny',
        ...(defaultButton === 'sign' ? [] : ['--default-cancel']),
        '--no-markup',
        `--timeout=${CONFIRM_TIMEOUT_SECONDS}`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    // zenity: 0 OK, 1 cancel, 5 timeout.
    const code = await proc.exited
    if (code === 0) return 'sign'
    if (code === 1) return 'deny'
    if (code === 5) return 'timeout'
    throw new WalletError('CONFIRM_UNAVAILABLE', `zenity couldn't show the dialog (exit ${code})`)
  }
  const kdialog = systemProgram('kdialog')
  if (kdialog) {
    const proc = Bun.spawn([kdialog, '--title', title, '--yes-label', button, '--no-label', 'Deny', '--warningyesno', text], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const code = await proc.exited
    if (code === 0) return 'sign'
    if (code === 1) return 'deny'
    throw new WalletError('CONFIRM_UNAVAILABLE', `kdialog couldn't show the dialog (exit ${code})`)
  }
  throw new WalletError('CONFIRM_UNAVAILABLE', `No dialog program found for confirmations in ${SYSTEM_BIN.join(', ')}`, {
    hint: "Install zenity or kdialog with your system's package manager, or unlock without --confirm.",
  })
}
