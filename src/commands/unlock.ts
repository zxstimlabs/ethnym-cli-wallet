import { Cli, z } from 'incur'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { agentRequest, unwrap } from '../lib/agent/client'
import { parseDuration } from '../lib/agent/protocol'
import { serveAgent } from '../lib/agent/server'
import { unlockInAgent, unlockPurpose } from '../lib/agent/unlock'
import { WalletError } from '../lib/errors'
import { readPassword } from '../lib/password'
import { listSshLinks, linkSshKey, pickSshKey, unlinkSshKey } from '../lib/ssh-link'
import { listSshIdentities } from '../lib/ssh-agent'
import { touchIdStatus } from '../lib/touchid'
import { linkTouchId, listTouchIdLinks, unlinkTouchId } from '../lib/touchid-link'
import { resolveWallet } from '../lib/wallets'
import { andList, clockTime, columns, count, fromNow, unlockedText } from '../lib/explain'
import { explained, said, shellWord } from './explain'
import { passwordFileOption, walletArg } from './shared'

const agentKeySchema = z.object({
  address: z.string(),
  label: z.string(),
  expiresAt: z.string().nullable().describe('When the agent forgets the key (ISO time), or null until `ethnym lock`'),
  confirm: z.boolean().describe('Each signature needs a click in a desktop dialog'),
})

const readOnly = { annotations: { readOnlyHint: true } } as const

function keyOut(key: { address: string; label: string; expiresAt: number | null; confirm: boolean }) {
  return { ...key, expiresAt: key.expiresAt === null ? null : new Date(key.expiresAt).toISOString() }
}

/** Registers unlock and lock on the root CLI, and the agent and ssh groups. */
export function registerUnlockCommands(cli: Cli.Cli) {
  cli.command('unlock', {
    description:
      'Unlock a wallet in the ethnym agent, like ssh-add: agents can then sign with it, without its password, until it expires or is locked',
    args: z.object({ wallet: walletArg }),
    options: z.object({
      for: z.string().default('1h').describe('How long to keep it unlocked: 30m, 1h, 8h, 1d, up to 365d. 0 means until `ethnym lock`'),
      confirm: z.boolean().optional().describe('Ask in a desktop dialog before every signature, like `ssh-add -c`'),
      passwordFile: passwordFileOption,
    }),
    output: agentKeySchema,
    examples: [
      { options: { for: '8h' }, description: 'Unlock the selected wallet for a working day' },
      { args: { wallet: 'Main' }, options: { confirm: true }, description: 'Every signature needs a click' },
    ],
    run: explained(async ({ args, options }) => {
      const lifetimeSeconds = parseDuration(options.for)
      const { wallet } = await resolveWallet(args.wallet)
      if (isPasskeyWallet(wallet)) {
        throw new WalletError('PASSKEY_UNSUPPORTED', 'Passkey wallets only unlock in the web wallet')
      }
      const label = walletLabel(wallet)
      const unlock = { lifetimeSeconds, confirm: options.confirm ?? false }
      const password = await readPassword(options, label, wallet, unlockPurpose(label, unlock))
      const key = await unlockInAgent(wallet, password, unlock)
      return said(keyOut(key), {
        text: unlockedText(label, key, 'Unlock with --confirm to approve each one in a desktop dialog.'),
        next: [
          { command: `lock ${shellWord(label)}`, description: 'lock it now' },
          { command: 'agent status', description: 'see what is unlocked, and until when' },
        ],
      })
    }),
  })

  cli.command('lock', {
    description: 'Make the ethnym agent forget a wallet, or every wallet. The agent stops when it holds none',
    args: z.object({ wallet: walletArg }),
    options: z.object({ all: z.boolean().optional().describe('Forget every unlocked wallet') }),
    output: z.object({ locked: z.number() }),
    run: explained(async ({ args, options }) => {
      const status = await agentRequest({ type: 'status' })
      const held = status?.ok ? (status.keys ?? []) : []
      if (options.all || !held.length) {
        if (held.length) unwrap(await agentRequest({ type: 'remove-all' }))
        const labels = held.map((k) => k.label)
        return said(
          { locked: held.length },
          held.length
            ? `Locked ${andList(labels)}: the agent forgot ${held.length === 1 ? 'its key' : 'their keys'} and stopped. Signing asks for a password again.`
            : 'No wallet was unlocked, so there was nothing to lock.',
        )
      }
      const { wallet } = await resolveWallet(args.wallet)
      const label = walletLabel(wallet)
      const isHeld = held.some((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
      if (isHeld) unwrap(await agentRequest({ type: 'remove', address: wallet.address as `0x${string}` }))
      const others = held.length - (isHeld ? 1 : 0)
      const still = others ? ` ${count(others, 'other wallet')} ${others === 1 ? 'stays' : 'stay'} unlocked.` : ''
      return said(
        { locked: isHeld ? 1 : 0 },
        {
          text: isHeld
            ? `Locked ${label}: the agent forgot its key, so signing with it asks for its password again.${still}`
            : `${label} wasn't unlocked, so nothing changed.${still}`,
          next: others ? [{ command: 'agent status', description: 'see what is still unlocked' }] : [],
        },
      )
    }),
  })

  const agent = Cli.create('agent', { description: 'The ethnym agent, which holds unlocked wallets for signing (see `ethnym unlock`)' })

  agent.command('status', {
    description: 'Whether the agent is running, and which wallets it holds and until when',
    mcp: readOnly,
    output: z.object({ running: z.boolean(), keys: z.array(agentKeySchema) }),
    run: explained(async () => {
      const status = await agentRequest({ type: 'status' }).catch(() => undefined)
      const keys = status?.ok ? (status.keys ?? []) : []
      const data = { running: Boolean(status?.ok), keys: keys.map(keyOut) }
      if (!data.running) {
        return said(data, {
          text: "The ethnym agent isn't running, so no wallet is unlocked: signing asks for a password, or Touch ID or the ssh-agent where a wallet is linked to one.",
          next: [{ command: 'unlock <wallet>', description: 'unlock one, so agents and scripts can sign with it' }],
        })
      }
      if (!keys.length) return said(data, 'The ethnym agent is running but holds no wallet, so it is about to stop.')
      const rows = keys.map((k) => [
        k.label,
        k.address,
        k.expiresAt === null ? 'until locked' : `until ${clockTime(k.expiresAt)} (${fromNow(k.expiresAt)})`,
        k.confirm ? 'asks at the desktop' : '',
      ])
      return said(data, {
        text: `${keys.length === 1 ? 'This wallet is' : 'These wallets are'} unlocked: ethnym, scripts and agents on this computer sign with ${keys.length === 1 ? 'it' : 'them'} without a password.\n${columns(rows)}`,
        next: [
          { command: 'lock <wallet>', description: 'lock one' },
          { command: 'lock --all', description: 'lock them all, and stop the agent' },
        ],
      })
    }),
  })

  agent.command('serve', {
    description: 'Run the agent in the foreground. `ethnym unlock` starts it in the background, so this is rarely needed',
    mcp: false,
    run: explained(async () => {
      await new Promise<void>((resolve, reject) => {
        serveAgent({ onIdle: resolve }).catch(reject)
      })
      return said({ stopped: true }, 'The agent stopped: it held no more wallets.')
    }),
  })

  const ssh = Cli.create('ssh', {
    description:
      "Unlock wallets with a key in your ssh-agent: link once with the password, then signing works whenever that key is loaded",
  })

  ssh.command('keys', {
    description: "List the ssh-agent's keys, and which can unlock a wallet (Ed25519 and RSA)",
    mcp: readOnly,
    output: z.object({
      keys: z.array(z.object({ fingerprint: z.string(), type: z.string(), comment: z.string(), usable: z.boolean() })),
    }),
    run: explained(async () => {
      const keys = (await listSshIdentities()).map((k) => ({ fingerprint: k.fingerprint, type: k.type, comment: k.comment, usable: k.deterministic }))
      if (!keys.length) return said({ keys }, 'Your ssh-agent has no keys loaded. Load one with `ssh-add`, then link a wallet to it with `ethnym ssh link`.')
      const rows = keys.map((k) => [k.fingerprint, k.type, k.comment, k.usable ? 'can unlock a wallet' : "can't: its signatures change each time"])
      return said(
        { keys },
        {
          text: `Your ssh-agent has ${count(keys.length, 'key')}. Ed25519 and RSA keys can unlock a wallet:\n${columns(rows)}`,
          next: keys.some((k) => k.usable) ? [{ command: 'ssh link <wallet> --key <fingerprint>', description: 'link a wallet to one' }] : [],
        },
      )
    }),
  })

  const linkSchema = z.object({
    label: z.string(),
    address: z.string(),
    createdAt: z.string(),
    key: z.object({ fingerprint: z.string(), type: z.string(), comment: z.string() }),
  })

  ssh.command('link', {
    description: "Link a wallet to an ssh-agent key. Applies to all of the wallet's accounts. Stays on this device",
    args: z.object({ wallet: walletArg }),
    options: z.object({
      key: z.string().optional().describe('Fingerprint (SHA256:…) or comment of the key. Needed when the agent has several'),
      passwordFile: passwordFileOption,
    }),
    output: linkSchema,
    run: explained(async ({ args, options }) => {
      const { wallet } = await resolveWallet(args.wallet)
      const key = await pickSshKey(options.key)
      // Ask for the password itself, not through an existing link.
      const password = await readPassword(options, walletLabel(wallet))
      const link = await linkSshKey(wallet, password, key)
      return said(link, {
        text: `Linked ${link.label} to your ssh-agent key ${link.key.fingerprint}${link.key.comment ? ` (${link.key.comment})` : ''}. Whenever that key is loaded, signing with ${link.label} needs no password. The password still works, and the link stays on this device.`,
        next: [{ command: `ssh unlink ${shellWord(link.label)}`, description: 'go back to typing the password' }],
      })
    }),
  })

  ssh.command('unlink', {
    description: "Remove a wallet's ssh-agent link. Its password still works",
    args: z.object({ wallet: walletArg }),
    output: z.object({ unlinked: z.boolean() }),
    run: explained(async ({ args }) => {
      const { wallet } = await resolveWallet(args.wallet)
      const unlinked = await unlinkSshKey(wallet)
      const label = walletLabel(wallet)
      return said(
        { unlinked },
        unlinked ? `Removed ${label}'s ssh-agent link: signing with it asks for its password again.` : `${label} had no ssh-agent link, so nothing changed.`,
      )
    }),
  })

  ssh.command('links', {
    description: 'List wallets linked to ssh-agent keys',
    mcp: readOnly,
    output: z.object({ links: z.array(linkSchema) }),
    run: explained(async () => {
      const links = await listSshLinks()
      if (!links.length) return said({ links }, 'No wallet is linked to an ssh-agent key. `ethnym ssh link <wallet>` links one.')
      const rows = links.map((l) => [l.label, l.address, `${l.key.fingerprint}${l.key.comment ? ` (${l.key.comment})` : ''}`])
      return said({ links }, `These wallets unlock with an ssh-agent key, whenever it is loaded:\n${columns(rows)}`)
    }),
  })

  const touchid = Cli.create('touchid', {
    description:
      "Unlock wallets with Touch ID (macOS): link once with the password, then a finger unlocks. The key stays in this Mac's Secure Enclave",
  })

  touchid.command('status', {
    description: 'Whether this Mac can use Touch ID with ethnym, and which wallets are linked',
    mcp: readOnly,
    output: z.object({
      available: z.boolean().describe('A Touch ID link can be made here'),
      secureEnclave: z.boolean(),
      touchId: z.enum(['ready', 'not-enrolled', 'locked', 'unavailable', 'none']),
      reason: z.string().nullable().describe("Why Touch ID can't be used, when it can't"),
      links: z.number(),
    }),
    run: explained(async () => {
      const status = await touchIdStatus()
      const links = (await listTouchIdLinks()).length
      const data = { available: status.available, secureEnclave: status.secureEnclave, touchId: status.touchId, reason: status.reason ?? null, links }
      const linked = links ? `${count(links, 'wallet')} ${links === 1 ? 'is' : 'are'} linked to it.` : 'No wallet is linked to it yet.'
      if (!status.available) return said(data, `Touch ID can't unlock wallets here: ${status.reason ?? 'this computer has no Secure Enclave'}.`)
      return said(data, {
        text: `Touch ID can unlock wallets on this Mac. ${linked}`,
        next: [{ command: links ? 'touchid links' : 'touchid link <wallet>', description: links ? 'see which' : 'link one: a finger then unlocks it' }],
      })
    }),
  })

  const touchIdLinkSchema = z.object({
    label: z.string(),
    address: z.string(),
    allowMacPassword: z.boolean().describe("An Apple Watch or the Mac's login password can stand in for Touch ID"),
    createdAt: z.string(),
  })

  touchid.command('link', {
    description:
      "Link a wallet to Touch ID: asks for its password, then a finger once to check. Applies to all of the wallet's accounts. Stays on this Mac",
    args: z.object({ wallet: walletArg }),
    options: z.object({
      allowMacPassword: z
        .boolean()
        .optional()
        .describe("Also accept an Apple Watch or the Mac's login password, for when Touch ID can't be reached (lid closed). Off by default"),
      passwordFile: passwordFileOption,
    }),
    output: touchIdLinkSchema,
    examples: [{ args: { wallet: 'Main' }, description: 'Link Main: unlocking it then takes a finger' }],
    run: explained(async ({ args, options }) => {
      const { wallet } = await resolveWallet(args.wallet)
      // Ask for the password itself, not through an existing link.
      const password = await readPassword(options, walletLabel(wallet))
      const link = await linkTouchId(wallet, password, { allowMacPassword: options.allowMacPassword ?? false })
      const also = link.allowMacPassword ? " (or an Apple Watch, or the Mac's password)" : ''
      return said(link, {
        text: `Linked ${link.label} to Touch ID: from now on a finger${also} unlocks it on this Mac, where its password was asked for. The password still works, and the link stays on this Mac.`,
        next: [{ command: `touchid unlink ${shellWord(link.label)}`, description: 'go back to typing the password' }],
      })
    }),
  })

  touchid.command('unlink', {
    description: "Remove a wallet's Touch ID link. Its password still works",
    args: z.object({ wallet: walletArg }),
    output: z.object({ unlinked: z.boolean() }),
    run: explained(async ({ args }) => {
      const { wallet } = await resolveWallet(args.wallet)
      const unlinked = await unlinkTouchId(wallet)
      const label = walletLabel(wallet)
      return said(
        { unlinked },
        unlinked ? `Removed ${label}'s Touch ID link: unlocking it asks for its password again.` : `${label} had no Touch ID link, so nothing changed.`,
      )
    }),
  })

  touchid.command('links', {
    description: 'List wallets linked to Touch ID',
    mcp: readOnly,
    output: z.object({ links: z.array(touchIdLinkSchema) }),
    run: explained(async () => {
      const links = await listTouchIdLinks()
      if (!links.length) return said({ links }, 'No wallet is linked to Touch ID. `ethnym touchid link <wallet>` links one.')
      const rows = links.map((l) => [l.label, l.address, l.allowMacPassword ? "also an Apple Watch or the Mac's password" : ''])
      return said({ links }, `A finger unlocks these wallets on this Mac:\n${columns(rows)}`)
    }),
  })

  cli.command(agent).command(ssh).command(touchid)
}
