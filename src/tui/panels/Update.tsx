import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useLoad } from '../data'
import { loadSettings, setUpdateCheck } from '../../lib/settings-store'
import { applyUpdate, availableUpdate, checkForUpdate, NPM_UPDATE, type UpdateCheck } from '../../lib/update'
import { VERSION } from '../../version'
import { usePanel, useAppState } from '../state'
import { errorText, type Status, toneColor, track } from '../util'
import { useKeys } from '../keys'

/** This ethnym's version, the latest release, and updating to it. */
export function UpdatePanel() {
  const app = useAppState()
  const { active, setHint } = usePanel()
  const [check, setCheck] = useState<UpdateCheck>()
  // The daily check is on unless turned off.
  const daily = useLoad('', loadSettings).data?.updateCheck !== false
  const [busy, setBusy] = useState<string>()
  const [status, setStatus] = useState<Status>()
  const [updated, setUpdated] = useState<string>()
  // What the last check found (the daily one, or one from the CLI), until this panel checks itself.
  const known = availableUpdate()
  const canInstall = check?.newer && check.install.kind === 'binary' && !updated

  useEffect(() => setHint(`c check now${canInstall ? ' · enter update' : ''} · d daily check on/off`), [setHint, canInstall])

  const act = async (run: () => Promise<Status>) => {
    try {
      setStatus(await run())
    } catch (e) {
      setStatus({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }

  useKeys(
    (input, key) => {
      if (input === 'c') {
        return act(async () => {
          const found = await track(setBusy, 'Asking GitHub for the latest release…', checkForUpdate)
          setCheck(found)
          if (!found.latest) return { tone: 'info', text: 'No release is published yet' }
          if (!found.newer) return { tone: 'ok', text: `ethnym ${VERSION} is the latest release` }
          if (found.install.kind === 'npm') return { tone: 'info', text: `ethnym ${found.latest.version} is out. This one was installed with npm: update with \`${NPM_UPDATE}\`.` }
          if (found.install.kind === 'source') return { tone: 'info', text: `ethnym ${found.latest.version} is out. This is a dev build: pull and rebuild it.` }
          return { tone: 'info', text: `ethnym ${found.latest.version} is out. Enter updates.` }
        })
      }
      if (key.return && canInstall && check) {
        return act(async () => {
          const done = await track(setBusy, 'Downloading…', () => applyUpdate(check))
          setUpdated(done.to)
          return {
            tone: 'ok',
            text: [
              `Updated to ${done.to}. Quit (q) and start ethnym again to use it.`,
              done.provenanceNote ?? 'Provenance verified with gh.',
              done.agentRunning ? 'The ethnym agent still runs the old version until it stops (ethnym lock --all).' : '',
            ]
              .filter(Boolean)
              .join(' '),
          }
        })
      }
      if (input === 'd') {
        return act(async () => {
          await setUpdateCheck(!daily)
          app.refresh()
          return { tone: 'ok', text: `The daily update check is ${daily ? 'off' : 'on'}` }
        })
      }
      return undefined
    },
    { isActive: active && !busy },
  )

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text>
          This is ethnym {VERSION}
          {updated ? <Text color="green">; {updated} is installed and starts next time</Text> : null}.
        </Text>
        {!check && known && !updated ? <Text color="yellow">ethnym {known} is out. Press c to check, then enter to update.</Text> : null}
      </Box>
      <Text dimColor>
        Updates come from the GitHub release: checked against its SHA256SUMS and, with the GitHub CLI logged in, its build provenance, run once, then swapped in for this
        binary.
      </Text>
      <Text>
        Daily update check: {daily ? 'on' : 'off'}
        <Text dimColor> (d) asks GitHub once a day, in the background; never in offline mode</Text>
      </Text>
      {busy && <Text color="yellow">{busy}</Text>}
      {status && !busy && <Text color={toneColor[status.tone]}>{status.text}</Text>}
    </Box>
  )
}
