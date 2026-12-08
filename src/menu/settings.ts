import { readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { decryptSecret, importWallet, secretToString } from '@/lib/ethnym-wallet'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { accountPrivateKey } from '../lib/account-key'
import { agentRequest, ensureAgent, unwrap } from '../lib/agent/client'
import { type BackupCounts, backupFileName, createBackup, createPlainBackup, isPlainBackup, openBackup, openPlainBackup, restoreBackup } from '../lib/backup'
import { ANSWER_TEXT, previewConfirmDialog } from '../lib/agent/preview'
import { chainNames, chains, defaultRpcUrl, paidRpcUrl } from '../lib/chains'
import { WalletError } from '../lib/errors'
import { creditsSeen, describeCredits, describeFreeAllowance, freeAllowanceFor, keyHashOf } from '../lib/rpc-usage'
import { checkCredits, newKey, rpcAccount, signIn, signOut } from '../lib/rpc-account'
import { executePayment, PAY_CHAIN_NAMES, PAY_CHAINS, PAY_WAIT_TEXT, type PayChain, type PayToken, payOptions, preparePayment } from '../lib/rpc-pay'
import { report, reportBeforeBlocking } from '../lib/progress'
import {
  activeRpcFor,
  addAttester,
  addRpc,
  type ConfirmStyle,
  DEFAULT_CONFIRM,
  setConfirmPrefs,
  loadSettings,
  removeAttester,
  removeRpc,
  resetRpc,
  setLogs,
  setDefaultChain,
  setInteractiveMode,
  setOfflineMode,
  setUpdateCheck,
  selectRpc,
  trustedAttesters,
} from '../lib/settings-store'
import { linkSshKey, listSshLinks, pickSshKey, unlinkSshKey } from '../lib/ssh-link'
import { listSshIdentities } from '../lib/ssh-agent'
import { touchIdStatus } from '../lib/touchid'
import { hasTouchIdLink, linkTouchId, listTouchIdLinks, unlinkTouchId } from '../lib/touchid-link'
import { applyUpdate, availableUpdate, checkForUpdate, NPM_UPDATE } from '../lib/update'
import { gasStationAddress, loadGasStation, setGasStation } from '../lib/gas-station'
import { loadWallets, normalizeSecret, readKeystoreFile, withWalletErrors } from '../lib/wallets'
import { VERSION } from '../version'
import type { Wallet } from '@/types/wallet'
import type { MenuState } from '.'
import { agentSigned, outcome, reviewersText, unlockedText } from '../lib/explain'
import { ask, askFile, askSecret, choose, newPassword, p, run, showPrivately, WHILE_WAITING, walletPassword, yes } from './kit'

export async function backupMenu() {
  const action = await choose('Backup', [
    { value: 'export', label: 'Back up this device…', hint: 'every wallet, contact, setting, transaction and Safe, in one file' },
    { value: 'restore', label: 'Restore a backup…', hint: 'merges with what is here' },
    { value: 'encrypt', label: 'Keystore tool: phrase or key → keystore file' },
    { value: 'decrypt', label: 'Keystore tool: keystore file → phrase or key' },
  ])
  if (action === 'export') {
    const kind = await choose('What kind of backup?', [
      { value: 'encrypted' as const, label: 'Encrypted', hint: "with a backup password, in the web wallet's format" },
      { value: 'plain' as const, label: 'Plain JSON', hint: 'readable by anyone with the file; wallet keys stay encrypted with their passwords' },
    ])
    if (kind === 'plain' && !(await yes('Anyone with a plain backup sees your addresses, contacts, transactions and Safes. Write it?', false))) return
    const out = (await ask('Folder or file', { initial: '.' })) || '.'
    const password = kind === 'encrypted' ? await newPassword('the backup') : ''
    const isDir = await stat(out).then((s) => s.isDirectory(), () => false)
    const file = resolve(isDir ? join(out, backupFileName(new Date(), { plain: kind === 'plain' })) : out)
    await run(
      'Gathering wallets, contacts, settings, transactions and Safes…',
      async () => {
        const made = kind === 'plain' ? await createPlainBackup() : await createBackup(password)
        report(`Writing ${file}…`)
        await writeFile(file, `${JSON.stringify(made.backup, null, 2)}\n`, { mode: 0o600 })
        return made
      },
      (made) => `Wrote ${file}: ${backupSummary(made.counts)}`,
    )
    return
  }
  if (action === 'restore') {
    const path = await askFile('Backup file (.json)')
    const json: unknown = JSON.parse(await readFile(path, 'utf8').catch(() => '"unreadable"'))
    if (isPlainBackup(json)) {
      await run('Reading the backup…', async () => restoreBackup(openPlainBackup(json)), restoredSummary)
      return
    }
    const password = await askSecret('Backup password')
    await run('Decrypting the backup…', async () => restoreBackup(await openBackup(json, password)), restoredSummary)
    return
  }
  if (action === 'encrypt') {
    const secret = normalizeSecret(await askSecret('Secret phrase or private key'))
    const name = await ask('Name stored in the file')
    const password = await newPassword('the keystore')
    const file = resolve(`${name.replace(/ /g, '-')}-DO_NOT_DELETE.json`)
    await run('Encrypting it with your password…', async () => {
      await reportBeforeBlocking('Encrypting it with your password…')
      const record = withWalletErrors(() => importWallet(secret.secret, password, name))
      await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      return record
    }, (r) => `Wrote ${file} for ${r.address}. Nothing was saved as a wallet.`)
    return
  }
  const path = await askFile('Keystore file (.json)')
  const json = await readKeystoreFile(path)
  const password = await askSecret('Its password')
  const secret = await run('Decrypting the keystore…', async () => {
    await reportBeforeBlocking('Decrypting the keystore…')
    return withWalletErrors(() => decryptSecret(json, password))
  }, () => 'Decrypted')
  await showPrivately('Anyone who sees this controls the wallet', [secretToString(secret)])
}

export async function settingsMenu(state: MenuState) {
  const settings = await loadSettings()
  const action = await choose('Settings', [
    { value: 'chain', label: 'Default chain', hint: state.chain },
    { value: 'rpc', label: 'RPCs…', hint: activeRpcFor(settings, chains[state.chain].id)?.url ?? defaultRpcUrl(state.chain) },
    { value: 'offline', label: `Offline mode: ${settings.offlineMode ? 'on' : 'off'}`, hint: 'no network; sends are signed, not sent' },
    { value: 'logs', label: `Logs: ${settings.logs ? 'on' : 'off'}`, hint: 'what you do here, to look back on (under Activity)' },
    { value: 'unlock', label: 'Unlocking…', hint: process.platform === 'darwin' ? 'ethnym agent, SSH keys, Touch ID' : 'ethnym agent, SSH keys' },
    {
      value: 'confirm',
      label: 'Confirmation dialog…',
      hint:
        settings.confirm?.style === 'touchid'
          ? 'Touch ID'
          : `enter = ${(settings.confirm?.defaultButton ?? 'deny') === 'sign' ? 'Sign' : 'Deny'}, ${settings.confirm?.style ?? 'dialog'} style`,
    },
    { value: 'gas-station', label: 'Gas station…', hint: await gasStationHint() },
    { value: 'reviewers', label: 'Clear-signing reviewers…', hint: reviewersHint(await trustedAttesters()) },
    { value: 'mode', label: 'What `ethnym` opens', hint: settings.ui === 'menu' ? 'these menus' : 'the full-screen app' },
    { value: 'update', label: 'Update ethnym…', hint: availableUpdate() ? `${availableUpdate()} is out (this is ${VERSION})` : `this is ${VERSION}` },
    { value: 'update-check', label: `Daily update check: ${settings.updateCheck === false ? 'off' : 'on'}`, hint: 'asks GitHub once a day, in the background' },
  ])
  if (action === 'update') return updateMenu()
  if (action === 'gas-station') return gasStationMenu()
  if (action === 'reviewers') return reviewersMenu()
  if (action === 'update-check') {
    await setUpdateCheck(settings.updateCheck === false)
    return p.log.success(`The daily update check is ${settings.updateCheck === false ? 'on' : 'off'}`)
  }
  if (action === 'chain') {
    const chain = await choose('Default chain', chainNames.map((c) => ({ value: c, label: c })), state.chain)
    await setDefaultChain(chain)
    return p.log.success(`Using ${chain}`)
  }
  if (action === 'offline') {
    await setOfflineMode(!settings.offlineMode)
    return p.log.success(`Offline mode is ${settings.offlineMode ? 'off' : 'on'}`)
  }
  if (action === 'logs') {
    await setLogs(!settings.logs)
    return p.log.success(settings.logs ? 'Logs are off. What was logged is kept until you clear it, under Activity.' : 'Logs are on. See them under Activity.')
  }
  if (action === 'mode') {
    const ui = await choose<'app' | 'menu'>('Running `ethnym` with no arguments opens', [
      { value: 'app', label: 'The full-screen app', hint: 'like the web wallet' },
      { value: 'menu', label: 'These menus' },
    ], settings.ui ?? 'app')
    await setInteractiveMode(ui)
    return p.log.success(`\`ethnym\` now opens ${ui === 'app' ? 'the full-screen app' : 'the menus'}. \`ethnym app\` and \`ethnym menu\` open either one.`)
  }
  if (action === 'confirm') {
    const current = { ...DEFAULT_CONFIRM, ...settings.confirm }
    const style = await choose<ConfirmStyle>('How the ethnym agent asks before signing', [
      { value: 'dialog', label: 'Dialog', hint: 'compact, caution icon' },
      { value: 'alert', label: 'Alert', hint: 'bigger, red critical badge' },
      ...(process.platform === 'darwin'
        ? [{ value: 'touchid' as const, label: 'Touch ID', hint: "a finger, an Apple Watch or the Mac's password approves; enter can't" }]
        : []),
    ], current.style)
    const defaultButton =
      style === 'touchid'
        ? current.defaultButton
        : await choose<'deny' | 'sign'>('When you press enter in the dialog', [
            { value: 'deny', label: 'Deny', hint: 'safest: a stray keypress never approves a payment' },
            { value: 'sign', label: 'Sign', hint: 'enter approves; esc still denies' },
          ], current.defaultButton)
    await setConfirmPrefs({ defaultButton, style })
    p.log.success(style === 'touchid' ? 'Saved: Touch ID approves each signature.' : `Saved: enter = ${defaultButton === 'sign' ? 'Sign' : 'Deny'}, ${style} style.`)
    if (await yes('Show a preview? Nothing is signed.', true)) {
      p.log.info(ANSWER_TEXT[await run('Showing the dialog on your desktop…', () => previewConfirmDialog(), () => 'Dialog closed')])
    }
    return
  }
  if (action === 'rpc') return rpcMenu(state)
  return unlockMenu(state)
}

async function gasStationHint(): Promise<string> {
  const station = await loadGasStation()
  if (station) return `${walletLabel(station)} pays for delegated wallets`
  return (await gasStationAddress()) ? 'a wallet no longer saved here' : 'none: each wallet pays its own fees'
}

function reviewersHint(reviewers: readonly { name: string }[]): string {
  return reviewers.length ? `whose reviews count: ${reviewers.map((r) => r.name).join(', ')}` : 'none: every description shows as unreviewed'
}

/** Whose reviews make a clear-signing description "reviewed" (settings-store.ts). */
async function reviewersMenu() {
  const reviewers = await trustedAttesters()
  p.log.message(
    "Before you sign a contract call, ethnym says what it does from the description in the Ethereum Foundation's clear-signing registry. Anyone can add one, so a description shows as reviewed only if a reviewer here checked it and signed an attestation. Cyfrin, the registry's auditor, unless you change it.",
  )
  const pick = await choose<string>('Clear-signing reviewers', [
    ...reviewers.map((r) => ({ value: r.address, label: r.name, hint: `${r.address}: choose to stop trusting it` })),
    { value: '', label: 'Trust another reviewer…', hint: "by the address that signs its attestations" },
  ])
  if (pick) {
    const reviewer = reviewers.find((r) => r.address === pick)
    if (!reviewer || !(await yes(`Stop trusting ${reviewer.name} (${reviewer.address})? Descriptions only it reviewed will show as unreviewed.`, false))) return
    await removeAttester(reviewer.address)
    return p.log.success(`Reviews by ${reviewer.name} no longer count. ${reviewersText(await trustedAttesters())}`)
  }
  const address = await ask('The address that signs its reviews', { placeholder: '0x…', validate: (v) => (/^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? undefined : 'An address: 0x and 40 hex digits') })
  const name = await ask('Its name, as descriptions will show it', { placeholder: 'Cyfrin' })
  const added = await addAttester(address, name)
  return p.log.success(`Descriptions that ${added.name} (${added.address}) reviewed now show as reviewed. ${reviewersText(await trustedAttesters())}`)
}

/** The wallet that pays the gas for the others (gas-station.ts). */
async function gasStationMenu() {
  const [current, address] = await Promise.all([loadGasStation(), gasStationAddress()])
  p.log.message(
    'The gas station pays the network fee for your other wallets. A wallet delegated to Calibur or Ambire (Delegation…) signs, and the gas station sends it and pays. You choose it each time you send.',
  )
  const wallets = (await loadWallets()).filter((w) => !isPasskeyWallet(w))
  const pick = await choose<string>('Gas station', [
    ...wallets.map((w) => ({ value: w.id, label: `${walletLabel(w)}${current?.id === w.id ? ' (gas station)' : ''}`, hint: w.address })),
    ...(address ? [{ value: '', label: 'No gas station' }] : []),
  ])
  const wallet = wallets.find((w) => w.id === pick) ?? null
  await setGasStation(wallet)
  return p.log.success(
    wallet
      ? `${walletLabel(wallet)} (${wallet.address}) is the gas station now: when a wallet delegated to Calibur or Ambire sends, you can pick it to send the transaction and pay the network fee. It needs ETH on each chain you use it on.`
      : 'Turned the gas station off: every wallet pays its own network fees.',
  )
}

async function rpcMenu(state: MenuState) {
  const settings = await loadSettings()
  const chainId = chains[state.chain].id
  const saved = settings.rpcList.filter((r) => r.chainId === chainId)
  const current = activeRpcFor(settings, chainId)
  const account = rpcAccount()
  // From the RPC's last answers (rpc-usage.ts): no request.
  if (account) {
    const credits = creditsSeen(keyHashOf(account.apiKey))
    p.log.info(`zxstim-rpc account of ${account.address}: ${credits ? describeCredits(credits) : 'credits not seen yet'}`)
  }
  // Out of credits, the paid route sends calls to the free tier.
  const outOfCredits = account && creditsSeen(keyHashOf(account.apiKey))?.remaining === 0
  const allowance = account && !current && !outOfCredits ? undefined : freeAllowanceFor(current?.url ?? defaultRpcUrl(state.chain))
  if (allowance) p.log.info(describeFreeAllowance(allowance))
  const pick = await choose(`RPCs for ${state.chain}`, [
    ...(account
      ? [
          { value: 'credits', label: 'Check the credits', hint: 'asks zxstim-rpc, which looks for new payments first' },
          { value: 'pay', label: 'Buy credits…', hint: `ETH, USDC or USDT on ${PAY_CHAIN_NAMES.join(', ')}` },
          { value: 'key', label: 'Show the API key…', hint: 'to use the credits in another wallet' },
          { value: 'new-key', label: 'Replace the API key…', hint: 'revokes this one' },
          { value: 'logout', label: 'Sign out of zxstim-rpc', hint: 'back to the free tier; the credits stay' },
        ]
      : [{ value: 'login', label: 'Sign in to zxstim-rpc for credits…', hint: state.active ? `with ${walletLabel(state.active)}` : 'select a wallet first' }]),
    { value: 'add', label: 'Add an RPC…' },
    ...saved.map((r) => ({ value: r.id, label: `${r.name ?? 'custom'}${current?.id === r.id ? ' (in use)' : ''}`, hint: r.url })),
    ...(current ? [{ value: 'reset', label: 'Go back to zxstim-rpc' }] : []),
  ])
  if (pick === 'login' || pick === 'pay' || pick === 'new-key') {
    const wallet = pick === 'new-key' ? state.wallets.find((w) => w.address.toLowerCase() === account?.address.toLowerCase()) : state.active
    if (!wallet) {
      throw new WalletError('WALLET_NOT_FOUND', pick === 'new-key' ? "The account's wallet isn't saved here" : 'Select a wallet first')
    }
    if (isPasskeyWallet(wallet)) throw new WalletError('PASSKEY_UNSUPPORTED', 'Passkey wallets only sign in the web wallet')
    if (pick === 'login') {
      p.log.info('The wallet signs a fixed message (nothing on-chain): the same account in any wallet or app that signs it.')
      const password = await walletPassword(wallet)
      await run(`Signing in with ${walletLabel(wallet)}…`, () => signIn(wallet, { password }), () => 'Signed in: chains without a custom RPC now spend its credits')
      return
    }
    if (pick === 'new-key') {
      if (!(await yes('Wallets using the current key stop working. Replace it?', false))) return
      const password = await walletPassword(wallet)
      await run('Replacing the API key…', () => newKey({ password }), (k) => `Now on key ${k.keyIndex}; the old one is revoked`)
      return
    }
    return payMenu(state, wallet)
  }
  if (pick === 'credits') {
    await run('Asking zxstim-rpc for the balance…', () => checkCredits(), (c) => describeCredits(c))
    return
  }
  if (pick === 'key') {
    const key = rpcAccount()!.apiKey
    return showPrivately('zxstim-rpc API key: anyone with it spends the credits', [
      key,
      '',
      ...chainNames.map((chain) => `${chain}: ${paidRpcUrl(chain, key)}`),
      '',
      'Paste a URL into another wallet as its RPC. To stop one, replace the key.',
    ])
  }
  if (pick === 'logout') {
    await signOut()
    return p.log.success('Signed out: chains use the free tier again. `Sign in` gets the account back.')
  }
  if (pick === 'add') {
    const url = await ask('URL (http or https)')
    const name = await ask('Name', { optional: true, placeholder: 'Alchemy' })
    const entry = await run(`Checking that it answers for ${state.chain}…`, () => addRpc({ url, name, chain: state.chain }), () => 'Saved')
    if (await yes('Use it now?')) await selectRpc(entry.id)
    return
  }
  if (pick === 'reset') {
    await resetRpc(state.chain)
    return p.log.success(`${chains[state.chain].name} uses zxstim-rpc again.`)
  }
  const entry = saved.find((r) => r.id === pick)!
  const what = await choose(entry.name ?? entry.url, [
    { value: 'use', label: 'Use it' },
    { value: 'remove', label: 'Remove it' },
  ])
  if (what === 'use') await selectRpc(entry.id)
  else await removeRpc(entry.id)
  const network = chains[state.chain].name
  p.log.success(
    what === 'use'
      ? `${network} now uses ${entry.url} for every request, in place of zxstim-rpc.`
      : `Removed the RPC ${entry.url}.${current?.id === entry.id ? ` ${network} uses zxstim-rpc again.` : ''}`,
  )
}

/** Buys credits: a chain, a token, a fixed amount, then the payment after a look at what it does. */
async function payMenu(state: MenuState, wallet: Wallet) {
  p.log.info(`$1 buys 10,000 credits (1 credit = 1 call). ${PAY_WAIT_TEXT}`)
  const chain = await choose<PayChain>(
    'On which chain?',
    PAY_CHAIN_NAMES.map((c) => ({ value: c, label: c, hint: `counted ${PAY_CHAINS[c].confirmSec} s after it's mined` })),
    (PAY_CHAIN_NAMES as readonly string[]).includes(state.chain) ? (state.chain as PayChain) : 'base',
  )
  const options = payOptions(chain)
  const token = await choose<PayToken>('Pay with', options.map((o) => ({ value: o.token, label: o.symbol })))
  const { symbol, tiers } = options.find((o) => o.token === token)!
  const amount = await choose('How much?', tiers.map((t) => ({ value: t, label: `${t} ${symbol}` })))
  const prepared = await run('Preparing the payment…', () => preparePayment({ payer: wallet, chain, token, amount }), () => 'Ready')
  p.note(prepared.lines.join('\n'), 'Payment')
  if (!(await yes('Sign and send?', false))) return
  const password = await walletPassword(wallet)
  const r = await run('Paying…', () => executePayment(prepared, { password }), () => 'Paid')
  const label = walletLabel(wallet)
  const balance = r.credits
    ? r.credited
      ? `The account now has ${describeCredits(r.credits)}, this payment included.`
      : `The account has ${describeCredits(r.credits)}, without this payment yet. ${r.note}`
    : r.note
  p.log.success(
    `Paid ${prepared.amount} ${prepared.symbol} from ${label} on ${chains[prepared.chain].name} for zxstim-rpc credits.${agentSigned(r.signedWith, label)}\n${outcome({ ...r, replacedBy: null }, WHILE_WAITING)}\n${balance}`,
  )
}

async function unlockMenu(state: MenuState) {
  const status = process.platform === 'win32' ? undefined : await agentRequest({ type: 'status' }).catch(() => undefined)
  const keys = status?.ok ? (status.keys ?? []) : []
  const links = await listSshLinks()
  const mac = process.platform === 'darwin'
  const touchLinks = mac ? await listTouchIdLinks() : []
  const touch = mac ? await touchIdStatus() : undefined
  p.note(
    [
      'ethnym agent',
      ...(keys.length
        ? keys.map((k) => `  ${k.label}: ${k.expiresAt ? `until ${new Date(k.expiresAt).toLocaleTimeString()}` : 'until locked'}${k.confirm ? ', confirms each signature' : ''}`)
        : [process.platform === 'win32' ? '  not available on Windows yet' : '  nothing unlocked']),
      '',
      'ssh-agent links',
      ...(links.length ? links.map((l) => `  ${l.label} → ${l.key.comment || l.key.fingerprint}`) : ['  none']),
      ...(mac
        ? [
            '',
            'Touch ID links',
            ...(touchLinks.length ? touchLinks.map((l) => `  ${l.label}${l.allowMacPassword ? ' (or the Mac password)' : ''}`) : ['  none']),
            ...(touch?.reason ? [`  ${touch.reason}`] : []),
          ]
        : []),
    ].join('\n'),
    'Unlocking',
  )
  const wallet = state.stored
  const linkable = wallet && !isPasskeyWallet(wallet)
  const touchLinked = wallet ? await hasTouchIdLink(wallet) : false
  const action = await choose('Unlocking', [
    ...(linkable && process.platform !== 'win32' ? [{ value: 'unlock', label: `Unlock ${walletLabel(wallet)} in the ethnym agent…` }] : []),
    ...(keys.length ? [{ value: 'lock', label: 'Lock everything' }] : []),
    ...(linkable && touch?.available ? [{ value: 'touchid', label: `${touchLinked ? 'Relink' : 'Link'} ${walletLabel(wallet)} to Touch ID…`, hint: 'a finger unlocks it' }] : []),
    ...(wallet && touchLinked ? [{ value: 'untouch', label: `Remove ${walletLabel(wallet)}'s Touch ID link` }] : []),
    ...(linkable ? [{ value: 'link', label: `Link ${walletLabel(wallet)} to an SSH key…` }] : []),
    ...(wallet && links.length ? [{ value: 'unlink', label: `Remove ${walletLabel(wallet)}'s SSH link` }] : []),
  ])
  if (action === 'lock') {
    await agentRequest({ type: 'remove-all' })
    return p.log.success('Locked everything. The agent stops when it holds nothing.')
  }
  if (!wallet) return
  if (action === 'unlink') {
    return p.log.success((await unlinkSshKey(wallet)) ? 'Removed the link. The password still works.' : 'It had no SSH link.')
  }
  if (action === 'untouch') {
    return p.log.success((await unlinkTouchId(wallet)) ? 'Removed the Touch ID link. The password still works.' : 'It had no Touch ID link.')
  }
  if (action === 'touchid') {
    const allowMacPassword = await yes("Also accept an Apple Watch or the Mac's password, for when Touch ID can't be reached (lid closed)?", false)
    const password = await walletPassword(wallet, { always: true })
    await run('Linking to Touch ID…', () => linkTouchId(wallet, password, { allowMacPassword }), (l) => `Linked ${l.label}: unlocking it now takes a finger`)
    return
  }
  if (action === 'link') {
    const keysInAgent = await run('Asking your ssh-agent for its keys…', () => listSshIdentities(), (k) => `${k.length} keys`)
    const usable = keysInAgent.filter((k) => k.deterministic)
    if (!usable.length) throw new WalletError('SSH_KEY_NOT_FOUND', 'No Ed25519 or RSA key in the ssh-agent', { hint: 'ECDSA and security keys sign differently every time.' })
    const fingerprint = await choose('Which key?', usable.map((k) => ({ value: k.fingerprint, label: k.comment || k.type, hint: `${k.type} ${k.fingerprint}` })))
    const password = await walletPassword(wallet, { always: true })
    const link = await run('Linking…', async () => linkSshKey(wallet, password, await pickSshKey(fingerprint)), () => 'Linked')
    return p.log.success(
      `Linked ${walletLabel(wallet)} to the SSH key ${link.key.comment || link.key.fingerprint}: while your ssh-agent holds that key, ethnym unlocks ${walletLabel(wallet)} without its password. The password still works too.`,
    )
  }
  const lifetime = await choose<number | null>('For how long?', [
    { value: 3600, label: '1 hour' },
    { value: 900, label: '15 minutes' },
    { value: 28800, label: '8 hours' },
    { value: null, label: 'Until I lock it' },
  ])
  const confirm = await yes('Confirm each signature in a desktop dialog?', true)
  const password = await walletPassword(wallet)
  const key = await run(`Unlocking ${walletLabel(wallet)}…`, async () => {
    const privateKey = await accountPrivateKey(wallet, password)
    await ensureAgent()
    report('Handing the key to the ethnym agent…')
    unwrap(await agentRequest({ type: 'add', address: wallet.address as `0x${string}`, label: walletLabel(wallet), privateKey, lifetimeSeconds: lifetime, confirm }))
    const held = unwrap(await agentRequest({ type: 'status' }))
    return held.keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
  }, () => 'Unlocked')
  p.log.success(
    key
      ? unlockedText(walletLabel(wallet), key, 'Unlock it again and choose to confirm, to approve each one in a desktop dialog.')
      : `Unlocked ${walletLabel(wallet)} for agents.`,
  )
}

function backupSummary(c: BackupCounts): string {
  return `${c.wallets} wallets, ${c.contacts} contacts, ${c.transactions} sent transactions, ${c.safes} Safes, ${c.logs} log entries`
}

function restoredSummary(c: Awaited<ReturnType<typeof restoreBackup>>): string {
  return `Restored ${c.wallets.added} wallets, ${c.contacts.added} contacts, ${c.transactions.added} sent transactions, ${c.safes.added} Safes (${c.wallets.skipped} wallets were already here)`
}

/** Checks for a newer release, and installs it after asking. */
async function updateMenu() {
  const check = await run('Asking GitHub for the latest release…', checkForUpdate, (c) =>
    c.newer ? `ethnym ${c.latest!.version} is out (this is ${c.current})` : c.latest ? `ethnym ${c.current} is the latest release` : 'No release is published yet',
  )
  if (!check.newer) return
  if (check.install.kind !== 'binary') {
    return p.log.info(check.install.kind === 'npm' ? `This ethnym was installed with npm: update with \`${NPM_UPDATE}\`.` : 'This is a dev build: pull and rebuild it.')
  }
  if (!(await yes(`Update to ${check.latest!.version}? It's checked against the release's SHA256SUMS (and its build provenance, with gh logged in), then replaces ${check.install.path}.`, true))) return
  await run('Downloading…', () => applyUpdate(check), (done) =>
    [
      `Updated to ${done.to}. Quit and start ethnym again to use it.`,
      done.provenanceNote ?? 'Provenance verified with gh.',
      done.agentRunning ? 'The ethnym agent still runs the old version until it stops (`ethnym lock --all`).' : '',
    ]
      .filter(Boolean)
      .join(' '),
  )
}
