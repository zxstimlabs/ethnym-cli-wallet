import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import type { Wallet } from '@/types/wallet'
import { isPasskeyWallet, needsPassword, walletLabel } from '@/lib/wallet-meta'
import { agentRequest } from '../../lib/agent/client'
import type { AgentKey } from '../../lib/agent/protocol'
import { unlockInAgent, unlockPurpose } from '../../lib/agent/unlock'
import { chainNames, chains, defaultRpcUrl } from '../../lib/chains'
import { creditsSeen, describeCredits, describeFreeAllowance, freeAllowanceFor, keyHashOf } from '../../lib/rpc-usage'
import { checkCredits, rpcAccount, signIn, signOut } from '../../lib/rpc-account'
import { executePayment, PAY_CHAIN_NAMES, PAY_CHAINS, PAY_WAIT_TEXT, type PayChain, type PayToken, payOptions, type PreparedPayment, preparePayment } from '../../lib/rpc-pay'
import { activeRpcFor, addRpc, loadSettings, removeRpc, resetRpc, selectRpc } from '../../lib/settings-store'
import { linkSshKey, listSshLinks, pickSshKey, unlinkSshKey } from '../../lib/ssh-link'
import { type Field, Form, type FormValues } from '../components/Form'
import { Menu } from '../components/Menu'
import { moveCursor, ScrollList } from '../components/ScrollList'
import { usePanel, useAppState } from '../state'
import { ANSWER_TEXT, previewConfirmDialog } from '../../lib/agent/preview'
import { type ConfirmStyle, confirmPrefs, setConfirmPrefs } from '../../lib/settings-store'
import { touchIdStatus } from '../../lib/touchid'
import { linkTouchId, listTouchIdLinks, unlinkTouchId } from '../../lib/touchid-link'
import { BLANK_FOR_TOUCH_ID, errorText, knownPassword, passwordFor, type Status, toneColor, track } from '../util'
import { WHILE_WAITING } from '../components/OutcomeText'
import { agentSigned, CONFIRM_SETTINGS_LATER, outcome, unlockedText } from '../../lib/explain'
import { useKeys } from '../keys'

/** The default chain, and offline mode. */
export function NetworkPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  useEffect(() => setHint('↑↓ move · enter use this chain · f offline mode on/off'), [setHint])
  useKeys(
    (input) => {
      if (input === 'f') return app.setOffline(!app.offline)
      return undefined
    },
    { isActive: active },
  )
  return (
    <Box flexDirection="column" gap={1}>
      <Menu
        items={chainNames.map((name) => ({ label: name === app.chain ? `${name} (current)` : name, value: name }))}
        initialIndex={chainNames.indexOf(app.chain)}
        active={active}
        onSelect={(name) => app.setChain(name)}
      />
      <Text>
        Offline mode: {app.offline ? <Text color="yellow">on</Text> : 'off'}
        <Text dimColor> (f) {app.offline ? 'no network requests; sends are signed, not sent' : ''}</Text>
      </Text>
    </Box>
  )
}

/** The current chain's RPC: custom ones, or zxstim-rpc, free or with the signed-in account's credits. */
export function RpcPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [cursor, setCursor] = useState(0)
  const [mode, setMode] = useState<'view' | 'add' | 'login' | 'pay' | 'review'>('view')
  const [review, setReview] = useState<{ prepared: PreparedPayment; password: string }>()
  const [showKey, setShowKey] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const chainId = chains[app.chain].id
  const wallet = app.active
  const account = rpcAccount()
  const settings = useLoad(String(chainId), loadSettings).data
  const rpcs = settings?.rpcList.filter((r) => r.chainId === chainId) ?? []
  const current = settings ? activeRpcFor(settings, chainId) : null
  const known = useKnownPassword(wallet)

  useEffect(
    () =>
      setHint(
        mode === 'review'
          ? 'enter pay · esc cancel'
          : mode !== 'view'
            ? undefined
            : `enter use · a add · x remove · d back to zxstim-rpc · ${account ? 'c credits · p pay · v view the key · L sign out' : 'l sign in for credits'}`,
      ),
    [mode, setHint, account],
  )

  const act = async (first: string, run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await track(setBusy, first, run) })
      setMode('view')
      app.refresh()
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input, key) => {
      if (mode === 'review' && review) {
        if (key.escape) return (setMode('view'), setReview(undefined))
        if (key.return) {
          return act('Paying…', async () => {
            const result = await executePayment(review.prepared, { password: review.password })
            setReview(undefined)
            const label = walletLabel(review.prepared.payer)
            return `Paid ${review.prepared.amount} ${review.prepared.symbol} from ${label} on ${chains[review.prepared.chain].name} for zxstim-rpc credits.${agentSigned(result.signedWith, label)}\n${outcome({ ...result, replacedBy: null }, WHILE_WAITING)}\n${result.note}`
          })
        }
        return
      }
      const moved = moveCursor(input, key, cursor, rpcs.length)
      if (moved !== undefined) return setCursor(moved)
      const rpc = rpcs[cursor]
      if (input === 'a') return setMode('add')
      const network = chains[app.chain].name
      if (input === 'd') return act('Saving…', async () => (await resetRpc(app.chain), `${network} uses zxstim-rpc again.`))
      if (key.return && rpc) return act('Saving…', async () => (await selectRpc(rpc.id), `${network} now uses ${rpc.url} for every request, in place of zxstim-rpc.`))
      if (input === 'x' && rpc) {
        const inUse = current?.id === rpc.id
        return act('Removing…', async () => (await removeRpc(rpc.id), `Removed the RPC ${rpc.url}.${inUse ? ` ${network} uses zxstim-rpc again.` : ''}`))
      }
      if (input === 'l' || (input === 'p' && account)) {
        if (!wallet) return setStatus({ tone: 'error', text: 'Select a wallet first' })
        if (isPasskeyWallet(wallet)) return setStatus({ tone: 'error', text: 'Passkey wallets only sign in the web wallet' })
        if (input === 'p' && !(app.chain in PAY_CHAINS)) {
          return setStatus({ tone: 'error', text: `Credits are bought on ${PAY_CHAIN_NAMES.join(', ')}: switch the chain in Network first. Testnet payments buy nothing.` })
        }
        return setMode(input === 'l' ? 'login' : 'pay')
      }
      if (!account) return
      if (input === 'c') return act('Asking for the balance…', async () => describeCredits(await checkCredits()))
      if (input === 'v') return setShowKey((shown) => !shown)
      if (input === 'L') return act('Signing out…', async () => (await signOut(), 'Signed out: chains use the free tier again'))
    },
    { isActive: active && (mode === 'view' || mode === 'review') && !busy },
  )

  if (mode === 'add') {
    const submit = (v: FormValues) =>
      act('Saving the RPC…', async () => {
        const entry = await addRpc({ url: v.url ?? '', name: v.name, chain: app.chain })
        return `Saved ${entry.name ?? entry.url}. Enter on it to use it.`
      })
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>New RPC for {app.chain}</Text>
        <Form
          fields={[
            { key: 'url', label: 'URL (http or https)', kind: 'text' },
            { key: 'name', label: 'Name', kind: 'text', optional: true, placeholder: 'Alchemy' },
          ]}
          onSubmit={submit}
          onCancel={() => setMode('view')}
          busy={busy}
          error={status?.tone === 'error' ? status.text : undefined}
          submitLabel="Save"
        />
      </Box>
    )
  }

  if ((mode === 'login' || mode === 'pay') && wallet) {
    const asks = needsPassword(wallet) && known === undefined
    const password = asks ? [{ key: 'password', label: `Password for ${walletLabel(wallet)}`, kind: 'secret' as const }] : []
    const passwordOf = async (v: FormValues) => (!needsPassword(wallet) ? '' : asks ? await passwordFor(wallet, v.password, undefined) : (known ?? ''))
    if (mode === 'login') {
      const submit = (v: FormValues) =>
        act(`Signing in with ${walletLabel(wallet)}…`, async () => {
          const summary = await signIn(wallet, { password: await passwordOf(v) })
          return `Signed in with ${summary.wallet ?? summary.address}: every chain without a custom RPC now spends its credits. p buys some.`
        })
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Sign in to zxstim-rpc with {walletLabel(wallet)}</Text>
          <Text dimColor>The wallet signs a fixed message (nothing on-chain): the same account in any wallet or app that signs it.</Text>
          <Form fields={password} onSubmit={submit} onCancel={() => setMode('view')} busy={busy} error={status?.tone === 'error' ? status.text : undefined} submitLabel="Sign in" />
        </Box>
      )
    }
    const chain = app.chain as PayChain
    const options = payOptions(chain)
    const fields = (v: FormValues): Field[] => {
      const token = options.find((o) => o.token === v.token) ?? options[0]!
      return [
        { key: 'token', label: 'Pay with', kind: 'choice', options: options.map((o) => ({ label: o.symbol, value: o.token })) },
        { key: `amount-${token.token}`, label: 'Amount', kind: 'choice', options: token.tiers.map((t) => ({ label: `${t} ${token.symbol}`, value: t })) },
        ...password,
      ]
    }
    // Prepares, then shows what it will do: enter on that screen signs and sends.
    const submit = async (v: FormValues) => {
      const token = (v.token ?? options[0]!.token) as PayToken
      const amount = v[`amount-${token}`] ?? options.find((o) => o.token === token)!.tiers[0]!
      try {
        const typed = await passwordOf(v)
        const prepared = await track(setBusy, 'Preparing the payment…', () => preparePayment({ payer: wallet, chain, token, amount }))
        setStatus(undefined)
        setReview({ prepared, password: typed })
        setMode('review')
      } catch (e) {
        setStatus({ tone: 'error', text: errorText(e) })
      } finally {
        setBusy(undefined)
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Buy zxstim-rpc credits on {chain}, from {walletLabel(wallet)}</Text>
        <Text dimColor>$1 buys 10,000 credits (1 credit = 1 call). {PAY_WAIT_TEXT}</Text>
        <Form fields={fields} onSubmit={submit} onCancel={() => setMode('view')} busy={busy} error={status?.tone === 'error' ? status.text : undefined} submitLabel="Review" />
      </Box>
    )
  }

  if (mode === 'review' && review) {
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {review.prepared.lines.map((line) => (
            <Text key={line}>{line}</Text>
          ))}
        </Box>
        {busy ? <Text color="yellow">{busy}</Text> : <Text dimColor>enter signs and sends · esc cancels</Text>}
        {status?.tone === 'error' && <Text color="red">{status.text}</Text>}
      </Box>
    )
  }

  // From the RPC's last answers (rpc-usage.ts): no request.
  const paid = account && !current
  const credits = account ? creditsSeen(keyHashOf(account.apiKey)) : undefined
  // Out of credits, the paid route sends calls to the free tier.
  const allowance = paid && credits?.remaining !== 0 ? undefined : freeAllowanceFor(current?.url ?? defaultRpcUrl(app.chain))
  const owner = account && app.wallets.find((w) => w.address.toLowerCase() === account.address.toLowerCase())
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text>
          {app.chain} uses{' '}
          <Text color="cyan">
            {current?.name ?? (current ? 'custom' : !paid ? 'zxstim-rpc, free' : credits?.remaining === 0 ? 'zxstim-rpc, free until you buy credits' : 'zxstim-rpc, paid')}
          </Text>
        </Text>
        <Text dimColor>{current?.url ?? defaultRpcUrl(app.chain)}</Text>
        {allowance ? <Text color={allowance.refused ? 'yellow' : undefined}>{describeFreeAllowance(allowance)}</Text> : null}
        {account ? (
          <>
            <Text>
              zxstim-rpc account: {owner ? `${walletLabel(owner)} ` : ''}
              {account.address}
            </Text>
            <Text>Credits: {credits ? describeCredits(credits) : <Text dimColor>not seen yet (c asks)</Text>}</Text>
          </>
        ) : (
          <Text dimColor>Prepaid credits: l signs in with the selected wallet.</Text>
        )}
        {account && showKey ? (
          <>
            <Text dimColor>API key (anyone with it spends the credits; v hides it):</Text>
            <Text color="yellow">{account.apiKey}</Text>
            <Text dimColor>In another wallet, the RPC URL is {defaultRpcUrl(app.chain)}/ then the key.</Text>
          </>
        ) : null}
      </Box>
      <ScrollList
        index={cursor}
        active={active}
        height={4}
        empty={<Text dimColor>No saved RPCs for {app.chain}. a adds one.</Text>}
        items={rpcs.map((r) => ({
          key: r.id,
          node: (
            <Text>
              {r.name ?? 'custom'} <Text dimColor>{r.url}</Text>
              {current?.id === r.id ? <Text color="green"> ✓</Text> : null}
            </Text>
          ),
        }))}
      />
      {busy ? <Text color="yellow">{busy}</Text> : status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}

const DURATIONS = [
  { label: '15 min', value: '900' },
  { label: '1 hour', value: '3600' },
  { label: '8 hours', value: '28800' },
  { label: 'Until locked', value: '0' },
]

const MAC = process.platform === 'darwin'
/** The confirmation styles, in the order s cycles through them. Touch ID is macOS only. */
const STYLES: ConfirmStyle[] = MAC ? ['dialog', 'alert', 'touchid'] : ['dialog', 'alert']

/** The keys the ethnym agent holds; none when it isn't running. */
async function agentStatusKeys(): Promise<AgentKey[]> {
  try {
    const status = await agentRequest({ type: 'status' })
    return status?.ok ? (status.keys ?? []) : []
  } catch {
    return []
  }
}

/** The wallet's password if this session already knows it, else undefined. */
function useKnownPassword(wallet: Wallet | null): string | undefined {
  return useLoad(wallet?.id ?? '', async () => (wallet ? knownPassword(wallet) : undefined)).data
}

/** Unlocking: the ethnym agent, ssh-agent links, and Touch ID links. */
export function UnlockPanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [mode, setMode] = useState<'view' | 'unlock' | 'link' | 'touchid'>('view')
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState<string>()
  const [tick, setTick] = useState(0)
  const wallet = app.stored
  // Read again after every change here (tick) and in the app.
  const version = String(tick)
  const prefs = useLoad(version, confirmPrefs).data
  const links = useLoad(version, listSshLinks).data ?? []
  const touchLinks = useLoad(version, listTouchIdLinks, { skip: !MAC }).data ?? []
  const touch = useLoad(version, touchIdStatus, { skip: !MAC }).data
  const agentKeys = useLoad(version, agentStatusKeys, { skip: process.platform === 'win32' }).data
  // No agent on Windows; null while it's being asked.
  const keys = process.platform === 'win32' ? [] : (agentKeys ?? null)
  const known = useKnownPassword(wallet)
  useEffect(
    () =>
      setHint(
        mode === 'view'
          ? `u unlock the selected wallet · l lock all · k link an SSH key · K unlink${MAC ? ' · t link Touch ID · T unlink' : ''} · d enter-key default · s style · p preview`
          : undefined,
      ),
    [mode, setHint],
  )
  const touchLinked = Boolean(wallet && touchLinks.some((l) => l.address.toLowerCase() === wallet.address.toLowerCase()))

  const act = async (first: string, run: () => Promise<string>) => {
    try {
      setStatus({ tone: 'ok', text: await track(setBusy, first, run) })
      setMode('view')
      setTick((t) => t + 1)
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input) => {
      if (input === 'd' && prefs) return act('Saving…', async () => (await setConfirmPrefs({ defaultButton: prefs.defaultButton === 'deny' ? 'sign' : 'deny' }), `Saved. ${CONFIRM_SETTINGS_LATER}`))
      if (input === 's' && prefs) {
        const style = STYLES[(STYLES.indexOf(prefs.style) + 1) % STYLES.length]!
        return act('Saving…', async () => (await setConfirmPrefs({ style }), `${style === 'touchid' ? 'Saved: Touch ID approves each signature.' : 'Saved.'} ${CONFIRM_SETTINGS_LATER}`))
      }
      if (input === 'p') return act('Showing the dialog on your desktop…', async () => ANSWER_TEXT[await previewConfirmDialog()])
      if (input === 'l') return act('Locking everything…', async () => (await agentRequest({ type: 'remove-all' }), 'Locked everything: signing asks for a password again, or Touch ID or the ssh-agent where a wallet is linked to one. The agent stops, as it holds nothing.'))
      const needsWallet = input === 'u' || input === 'k' || (MAC && input === 't')
      if (!wallet) return needsWallet ? setStatus({ tone: 'error', text: 'Select a saved wallet first' }) : undefined
      if (isPasskeyWallet(wallet) && needsWallet) return setStatus({ tone: 'error', text: 'Passkey wallets only unlock in the web wallet' })
      if (input === 'u') return setMode('unlock')
      if (input === 'k') return setMode('link')
      if (input === 'K') return act('Removing the SSH link…', async () => ((await unlinkSshKey(wallet)) ? `Removed ${walletLabel(wallet)}'s SSH link. The password still works.` : `${walletLabel(wallet)} had no SSH link.`))
      if (MAC && input === 't') {
        return touch?.available ? setMode('touchid') : setStatus({ tone: 'error', text: touch?.reason ?? "Touch ID isn't available" })
      }
      if (MAC && input === 'T') {
        return act('Removing the Touch ID link…', async () => ((await unlinkTouchId(wallet)) ? `Removed ${walletLabel(wallet)}'s Touch ID link. The password still works.` : `${walletLabel(wallet)} had no Touch ID link.`))
      }
    },
    { isActive: active && mode === 'view' && !busy },
  )

  if (wallet && mode !== 'view') {
    const asks = needsPassword(wallet) && known === undefined
    // Unlocking can leave the field blank for Touch ID; linking always takes the password itself.
    const blankForTouchId = mode === 'unlock' && touchLinked
    const fields = [
      ...(asks
        ? [{ key: 'password', label: `Password for ${walletLabel(wallet)}${blankForTouchId ? BLANK_FOR_TOUCH_ID : ''}`, kind: 'secret' as const, optional: blankForTouchId }]
        : []),
      ...(mode === 'touchid'
        ? [
            {
              key: 'mac',
              label: "Also accept an Apple Watch or the Mac's password (when Touch ID can't be reached)",
              kind: 'choice' as const,
              options: [
                { label: 'No', value: 'no' },
                { label: 'Yes', value: 'yes' },
              ],
            },
          ]
        : mode === 'unlock'
        ? [
            { key: 'for', label: 'For', kind: 'choice' as const, options: DURATIONS },
            {
              key: 'confirm',
              label: 'Confirm each signature in a desktop dialog',
              kind: 'choice' as const,
              options: [
                { label: 'No', value: 'no' },
                { label: 'Yes', value: 'yes' },
              ],
            },
          ]
        : [{ key: 'key', label: 'SSH key fingerprint or comment (blank: the only usable one)', kind: 'text' as const, optional: true }]),
    ]
    const submit = (v: FormValues) =>
      act(mode === 'link' ? 'Linking to your SSH key…' : mode === 'touchid' ? 'Linking to Touch ID…' : `Unlocking ${walletLabel(wallet)}…`, async () => {
        const unlock = { lifetimeSeconds: Number(v.for) || null, confirm: v.confirm === 'yes' }
        const purpose = mode === 'unlock' ? unlockPurpose(walletLabel(wallet), unlock) : undefined
        const password = !needsPassword(wallet) ? '' : asks ? await passwordFor(wallet, v.password, undefined, purpose) : (known ?? '')
        if (mode === 'touchid') {
          const link = await linkTouchId(wallet, password, { allowMacPassword: v.mac === 'yes' })
          return `Linked ${link.label} to Touch ID: from now on a finger unlocks it on this Mac. The password still works too.`
        }
        if (mode === 'link') {
          const link = await linkSshKey(wallet, password, await pickSshKey(v.key || undefined))
          return `Linked ${link.label} to the SSH key ${link.key.comment || link.key.fingerprint}: while your ssh-agent holds that key, ethnym unlocks ${link.label} without its password. The password still works too.`
        }
        const held = await unlockInAgent(wallet, password, unlock)
        return unlockedText(walletLabel(wallet), held, 'Unlock it again with "Confirm each signature" on, to approve each one in a desktop dialog.')
      })
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>
          {mode === 'unlock'
            ? `Unlock ${walletLabel(wallet)} in the ethnym agent`
            : mode === 'touchid'
              ? `Link ${walletLabel(wallet)} to Touch ID`
              : `Link ${walletLabel(wallet)} to a key in your ssh-agent`}
        </Text>
        <Form key={mode} fields={fields} initial={{ for: '3600' }} onSubmit={submit} onCancel={() => setMode('view')} busy={busy} error={status?.tone === 'error' ? status.text : undefined} />
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold>ethnym agent</Text>
        {keys === null ? (
          <Text dimColor>…</Text>
        ) : keys.length === 0 ? (
          <Text dimColor>{process.platform === 'win32' ? 'Not available on Windows yet.' : 'Not running: nothing is unlocked.'}</Text>
        ) : (
          keys.map((k) => (
            <Text key={k.address}>
              {k.label} <Text dimColor>{k.expiresAt ? `until ${new Date(k.expiresAt).toLocaleTimeString()}` : 'until locked'}{k.confirm ? ' · confirms each signature' : ''}</Text>
            </Text>
          ))
        )}
      </Box>
      {prefs && (
        <Box flexDirection="column">
          <Text bold>Confirmation dialog</Text>
          {prefs.style === 'touchid' ? (
            <Text>
              <Text color="green">Touch ID</Text> approves each signature<Text dimColor> (s) · p preview</Text>
            </Text>
          ) : (
            <Text>
              Enter presses <Text color={prefs.defaultButton === 'sign' ? 'yellow' : 'green'}>{prefs.defaultButton === 'sign' ? 'Sign' : 'Deny'}</Text>
              <Text dimColor> (d)</Text> · {prefs.style} style<Text dimColor> (s) · p preview</Text>
            </Text>
          )}
        </Box>
      )}
      <Box flexDirection="column">
        <Text bold>ssh-agent links</Text>
        {links.length === 0 ? (
          <Text dimColor>None.</Text>
        ) : (
          links.map((l) => (
            <Text key={`${l.address}${l.key.fingerprint}`}>
              {l.label} <Text dimColor>→ {l.key.comment || l.key.fingerprint}</Text>
            </Text>
          ))
        )}
      </Box>
      {MAC && (
        <Box flexDirection="column">
          <Text bold>Touch ID links</Text>
          {touchLinks.length === 0 ? (
            <Text dimColor>{touch?.reason ?? 'None.'}</Text>
          ) : (
            touchLinks.map((l) => (
              <Text key={l.address}>
                {l.label} <Text dimColor>{l.allowMacPassword ? '→ Touch ID or the Mac password' : '→ Touch ID'}</Text>
              </Text>
            ))
          )}
        </Box>
      )}
      {busy && <Text color="yellow">{busy}</Text>}
      {status && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
