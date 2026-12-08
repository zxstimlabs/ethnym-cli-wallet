import { Cli, z } from 'incur'
import { isAddress } from 'viem'
import { WalletError } from '../lib/errors'
import { LOG_ACTIONS, clearLogs, loadLogs } from '../lib/logs'
import { ANSWER_TEXT, previewConfirmDialog } from '../lib/agent/preview'
import { chainNames, chains } from '../lib/chains'
import { explorerUrl } from '../lib/send'
import {
  CONFIRM_STYLES,
  addAttester,
  removeAttester,
  confirmPrefs,
  setConfirmPrefs,
  loadSettings,
  setDefaultChain,
  setInteractiveMode,
  setLogs,
  setUpdateCheck,
  setOfflineMode,
} from '../lib/settings-store'
import { setGasStation } from '../lib/gas-station'
import { rpcCommands } from './rpc'
import { gasStationSummary, gasStationText, settingsOutput, settingsText, showSettings } from './settings-show'
import { clockTime, CONFIRM_SETTINGS_LATER, count, reviewersText } from '../lib/explain'
import { explained, said } from './explain'
import { resolveWallet } from '../lib/wallets'

const readOnly = { annotations: { readOnlyHint: true } } as const

export function registerSettingsCommands(cli: Cli.Cli) {
  const settings = Cli.create('settings', { description: 'Default chain, offline mode, logs, the gas station, and which RPC each chain uses' })

  settings.command('show', {
    description: 'Show the settings',
    mcp: readOnly,
    output: settingsOutput,
    run: explained(async () => {
      const shown = await showSettings()
      return said(shown, settingsText(shown))
    }),
  })

  settings.command('chain', {
    description: 'Set the chain commands and the UI use by default',
    args: z.object({ chain: z.enum(chainNames).describe('The chain commands and the app use when none is given') }),
    output: settingsOutput,
    run: explained(async ({ args }) => {
      await setDefaultChain(args.chain)
      return said(await showSettings(), `Commands and the app now use ${chains[args.chain].name} when no --chain is given.`)
    }),
  })

  settings.command('gas-station', {
    description:
      'The wallet that pays the network fees of your delegated wallets, with --gas-station on send, message and delegation. A wallet delegated to Calibur or Ambire (`ethnym delegation set`) signs, and the gas station sends it and pays. Without a wallet, shows the current one; --off turns it off',
    args: z.object({ wallet: z.string().optional().describe('Wallet: label, address or id') }),
    options: z.object({ off: z.boolean().optional().describe('Turn the gas station off: every wallet pays its own fees') }),
    output: z.object({ gasStation: settingsOutput.shape.gasStation }),
    examples: [{ args: { wallet: 'Gas' }, description: 'Make the wallet named Gas the gas station' }],
    run: explained(async ({ args, options }) => {
      if (options.off && args.wallet) throw new WalletError('INVALID_INPUT', 'Pass a wallet or --off, not both')
      if (options.off) await setGasStation(null)
      else if (args.wallet) await setGasStation((await resolveWallet(args.wallet)).wallet)
      const gasStation = await gasStationSummary()
      return said({ gasStation }, options.off ? 'Turned the gas station off: every wallet pays its own network fees.' : gasStationText(gasStation))
    }),
  })

  settings.command('ui', {
    description: 'What `ethnym` with no arguments opens: the full-screen app (like the web wallet) or the menus',
    args: z.object({ mode: z.enum(['app', 'menu']).describe('app: the full-screen app; menu: one question at a time') }),
    output: z.object({ ui: z.enum(['app', 'menu']) }),
    run: explained(async ({ args }) => {
      await setInteractiveMode(args.mode)
      return said({ ui: args.mode }, `\`ethnym\` with no arguments now opens ${args.mode === 'app' ? 'the full-screen app' : 'the menus, one question at a time'}.`)
    }),
  })

  settings.command('confirm', {
    description:
      'How the ethnym agent asks before signing (unlock --confirm): which button enter presses, and the style, including Touch ID on macOS. --preview shows it without signing anything',
    options: z.object({
      default: z.enum(['deny', 'sign']).optional().describe('The button enter presses. deny (the default) means a stray keypress never approves a payment'),
      style: z
        .enum(CONFIRM_STYLES)
        .optional()
        .describe("macOS: dialog (compact), alert (bigger, red critical badge), or touchid (a finger, an Apple Watch or the Mac's password approves)"),
      preview: z.boolean().optional().describe('Show the dialog now with a made-up transaction'),
    }),
    output: z.object({ default: z.enum(['deny', 'sign']), style: z.enum(CONFIRM_STYLES), preview: z.string().nullable() }),
    run: explained(async ({ options }) => {
      const prefs =
        options.default || options.style
          ? await setConfirmPrefs({ ...(options.default && { defaultButton: options.default }), ...(options.style && { style: options.style }) })
          : await confirmPrefs()
      const preview = options.preview ? ANSWER_TEXT[await previewConfirmDialog()] : null
      const style = { dialog: 'a compact dialog', alert: 'a bigger alert, with a red badge', touchid: "Touch ID (a finger, an Apple Watch or the Mac's password)" }[prefs.style]
      return said(
        { default: prefs.defaultButton, style: prefs.style, preview },
        `When a wallet is unlocked with --confirm, the ethnym agent asks with ${style} before each signature, and enter presses ${prefs.defaultButton === 'deny' ? 'Deny, so a stray keypress never approves' : 'Sign'}.${options.default || options.style ? ` ${CONFIRM_SETTINGS_LATER}` : ''}${preview ? `\nThe preview: ${preview}` : ''}`,
      )
    }),
  })

  settings.command('offline', {
    description:
      'Turn offline mode on or off. When on, ethnym makes no network requests: sends are signed and printed for `ethnym broadcast` on an online machine',
    args: z.object({ mode: z.enum(['on', 'off']).describe('on: no network requests; off: back online') }),
    output: settingsOutput,
    run: explained(async ({ args }) => {
      await setOfflineMode(args.mode === 'on')
      return said(
        await showSettings(),
        args.mode === 'on'
          ? 'Offline mode is on: ethnym makes no network requests. Sends are signed and printed, to broadcast with `ethnym broadcast` on a computer that is online.'
          : 'Offline mode is off: ethnym uses the network again.',
      )
    }),
  })

  settings.command('update-check', {
    description:
      'Turn the daily update check on or off. When on, ethnym asks GitHub at most once a day, in the background, whether a newer release is out, and says so at a terminal. Never in offline mode; ETHNYM_NO_UPDATE_CHECK=1 also turns it off',
    args: z.object({ mode: z.enum(['on', 'off']).describe('on: check once a day; off: never') }),
    output: settingsOutput,
    run: explained(async ({ args }) => {
      await setUpdateCheck(args.mode === 'on')
      return said(
        await showSettings(),
        args.mode === 'on'
          ? 'ethnym now asks GitHub at most once a day, in the background, whether a newer release is out, and says so at a terminal.'
          : "ethnym no longer checks for new releases on its own. `ethnym update` still does, when you run it.",
      )
    }),
  })

  settings.command('logs', {
    description:
      'Turn logs on or off, or clear them. When on, ethnym logs what is done with it on this device (wallets, sends, Safe approvals, backups, settings, unlocking), for `ethnym logs`. Off by default. They hold no secrets and never mentions hidden or Shamir wallets',
    args: z.object({ mode: z.enum(['on', 'off', 'clear']).describe('on, off, or clear: delete every entry') }),
    output: settingsOutput.extend({ cleared: z.number().nullable().describe('Entries deleted, for clear') }),
    run: explained(async ({ args }) => {
      const cleared = args.mode === 'clear' ? await clearLogs() : null
      if (args.mode !== 'clear') await setLogs(args.mode === 'on')
      const text =
        cleared !== null
          ? `Deleted ${count(cleared, 'log entry', 'log entries')}.`
          : args.mode === 'on'
            ? 'Logs are on: ethnym logs what is done with it on this device, without secrets. `ethnym logs` shows them.'
            : 'Logs are off: nothing new is logged. What was logged stays until `ethnym settings logs clear`.'
      return said({ ...(await showSettings()), cleared }, text)
    }),
  })

  cli.command('logs', {
    description:
      'Logs: what was done with ethnym on this device, newest first (wallets created, imported, deleted or revealed; sends; Safe approvals; backups; settings; unlocking). Off by default: `ethnym settings logs on`. Sent transactions alone are in `ethnym transactions`',
    options: z.object({
      wallet: z.string().optional().describe('Only entries involving this wallet (label or address)'),
      limit: z.coerce.number().int().positive().default(50).describe('At most this many entries'),
    }),
    mcp: readOnly,
    output: z.object({
      on: z.boolean().describe('Whether new actions are being logged'),
      entries: z.array(
        z.object({
          time: z.string().describe('ISO time'),
          action: z.enum(LOG_ACTIONS),
          text: z.string(),
          via: z.enum(['cli', 'mcp', 'app', 'menu', 'agent']),
          wallets: z.array(z.string()).describe("This device's wallets it involved"),
          chain: z.string().nullable(),
          txHash: z.string().nullable(),
          explorerUrl: z.string().nullable(),
        }),
      ),
    }),
    run: explained(async ({ options }) => {
      const wallet = options.wallet ? (isAddress(options.wallet, { strict: false }) ? options.wallet : (await resolveWallet(options.wallet)).wallet.address) : undefined
      const entries = await loadLogs({ wallet, limit: options.limit })
      const data = {
        on: (await loadSettings()).logs === true,
        entries: entries.map((e) => {
          const chainId = e.chain && e.chain in chains ? chains[e.chain as keyof typeof chains].id : undefined
          return {
            time: e.time,
            action: e.action,
            text: e.text,
            via: e.via,
            wallets: e.wallets ?? [],
            chain: e.chain ?? null,
            txHash: e.txHash ?? null,
            explorerUrl: chainId !== undefined && e.txHash ? explorerUrl(chainId, e.txHash) : null,
          }
        }),
      }
      const off = data.on ? '' : 'Logs are off, so nothing new is logged: `ethnym settings logs on` turns them on.'
      if (!data.entries.length) return said(data, data.on ? 'Nothing is logged yet.' : off)
      const lines = data.entries.flatMap((e) => [`  ${clockTime(e.time)}  ${e.text}${e.via === 'cli' ? '' : ` (from the ${e.via === 'mcp' ? 'MCP server' : e.via})`}`, ...(e.explorerUrl ? [`      ${e.explorerUrl}`] : [])])
      return said(data, `What was done with ethnym on this device, newest first:\n${lines.join('\n')}${off ? `\n${off}` : ''}`)
    }),
  })

  cli.command(settings.command(reviewerCommands())).command(rpcCommands())
}

const reviewersOutput = z.object({ reviewers: settingsOutput.shape.reviewers })

/** `ethnym settings reviewers`: whose reviews of clear-signing descriptions count. */
function reviewerCommands() {
  const reviewers = Cli.create('reviewers', {
    description:
      "Whose reviews of clear-signing descriptions count. Anyone can add a description of a contract to the registry, so ethnym calls one reviewed only if a reviewer here attested it (ERC-8176). Cyfrin, the registry's auditor, unless you change it",
  })

  reviewers.command('list', {
    description: 'List the reviewers whose attestations count',
    mcp: readOnly,
    output: reviewersOutput,
    run: explained(async () => {
      const { reviewers: list } = await showSettings()
      return said({ reviewers: list }, {
        text: reviewersText(list),
        next: [{ command: 'settings reviewers add <address> <name>', description: 'Trust another reviewer' }],
      })
    }),
  })

  reviewers.command('add', {
    description: "Trust a reviewer's attestations, by the address that signs them. Only add one you'd trust to check a contract for you: what they review shows as reviewed",
    args: z.object({
      address: z.string().describe('The address that signs its ERC-8176 attestations (0x…)'),
      name: z.string().describe('What to call it in descriptions, like Cyfrin'),
    }),
    output: reviewersOutput,
    run: explained(async ({ args }) => {
      const added = await addAttester(args.address, args.name)
      const { reviewers: list } = await showSettings()
      return said({ reviewers: list }, `Descriptions that ${added.name} (${added.address}) reviewed now show as reviewed. ${reviewersText(list)}`)
    }),
  })

  reviewers.command('remove', {
    description: 'Stop trusting a reviewer. With none left, every description from the registry shows as unreviewed',
    args: z.object({ reviewer: z.string().describe("The reviewer's name or address") }),
    output: reviewersOutput,
    run: explained(async ({ args }) => {
      const removed = await removeAttester(args.reviewer)
      const { reviewers: list } = await showSettings()
      return said({ reviewers: list }, {
        text: `Reviews by ${removed.name} (${removed.address}) no longer count. ${reviewersText(list)}`,
        next: [{ command: `settings reviewers add ${removed.address} ${removed.name}`, description: 'Trust it again' }],
      })
    }),
  })

  return reviewers
}
