import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// install/cli.sh against a fake release: stand-ins for curl (serving files
// from a folder, logging the URLs) and gh. Never touches the network.

const ASSETS = ['ethnym-darwin-arm64', 'ethnym-darwin-x64', 'ethnym-linux-arm64', 'ethnym-linux-x64']
let dir = ''
let release = ''
let bin = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ethnym-install-'))
  release = join(dir, 'release')
  bin = join(dir, 'fake-bin')
  mkdirSync(release)
  mkdirSync(bin)
  const sums: string[] = []
  for (const asset of ASSETS) {
    const body = `#!/bin/sh\necho 9.9.9\n`
    writeFileSync(join(release, asset), body)
    sums.push(`${new Bun.CryptoHasher('sha256').update(body).digest('hex')}  ${asset}`)
  }
  writeFileSync(join(release, 'SHA256SUMS'), `${sums.join('\n')}\n`)
  // curl: -I with -w prints where /releases/latest "redirects"; otherwise copies the URL's file name from the release folder to -o.
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
url=""; out=""; head=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift ;;
    -fsSLI) head=1 ;;
    https://*) url=$1 ;;
  esac
  shift
done
echo "$url" >> "${dir}/urls"
if [ $head = 1 ]; then printf 'https://github.com/zxstimlabs/ethnym-cli-wallet/releases/tag/v9.9.9'; exit 0; fi
cp "${release}/$(basename "$url")" "$out" 2> /dev/null || exit 22
`,
  )
  chmodSync(join(bin, 'curl'), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function install(args: string[] = [], env: Record<string, string> = {}) {
  const run = Bun.spawnSync(['sh', 'install/cli.sh', ...args], {
    // A UTF-8 locale, as in most terminals: shells read some characters differently in one.
    env: {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: dir,
      ETHNYM_INSTALL_DIR: join(dir, 'installed'),
      SHELL: '/bin/zsh',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() }
}
const installed = () => join(dir, 'installed/ethnym')
const urls = () => readFileSync(join(dir, 'urls'), 'utf8').trim().split('\n')

test('the installers are plain ASCII: a shell can read other characters as part of a variable name', () => {
  for (const file of ['install/cli.sh', 'install/cli.ps1']) {
    const text = readFileSync(file, 'utf8')
    // Windows checkouts may end lines with CR; the characters are what matter.
    const line = text.split(/\r?\n/).findIndex((l) => /[^\t\x20-\x7e]/.test(l))
    expect(line === -1 ? 'ascii' : `${file}:${line + 1}`).toBe('ascii')
  }
})

describe.skipIf(process.platform === 'win32')('install/cli.sh', () => {
  test('installs the latest release for this machine after checking the checksum', () => {
    const { code, out } = install()
    expect(code).toBe(0)
    expect(out).toContain('Checksum OK.')
    expect(out).toContain('Provenance not checked')
    expect(out).toContain('Installed 9.9.9 to ~/installed/ethnym')
    expect(Bun.spawnSync([installed()]).stdout.toString()).toBe('9.9.9\n')
    // It asked where latest points, then downloaded from that tag only.
    expect(urls()[0]).toBe('https://github.com/zxstimlabs/ethnym-cli-wallet/releases/latest')
    expect(urls().slice(1).every((u) => u.startsWith('https://github.com/zxstimlabs/ethnym-cli-wallet/releases/download/v9.9.9/'))).toBe(true)
  })

  test("puts it on PATH in the shell's startup file, once, and says how to use it now", () => {
    const { out } = install()
    const zshrc = readFileSync(join(dir, '.zshrc'), 'utf8')
    // Written with $HOME, so it survives the home folder moving.
    expect(zshrc).toBe('\n# ethnym: https://install.ethnym.com\nexport PATH="$HOME/installed:$PATH"\n')
    expect(out).toContain('Added ~/installed to PATH in ~/.zshrc')
    expect(out).toContain('Open a new terminal to use ethnym, or run this to use it in this one:')
    expect(out).toContain(`export PATH="${join(dir, 'installed')}:$PATH"`)
    expect(out).toContain('Then run ethnym to open the app, or ethnym help to see every command.')

    const again = install()
    expect(again.out).toContain('~/.zshrc already puts ~/installed on PATH')
    expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe(zshrc)
  })

  test("each shell's own file and syntax", () => {
    install([], { SHELL: '/bin/zsh', ZDOTDIR: join(dir, 'zdot') })
    expect(readFileSync(join(dir, 'zdot/.zshrc'), 'utf8')).toContain('export PATH="$HOME/installed:$PATH"')

    install([], { SHELL: '/bin/bash' })
    const bashrc = process.platform === 'darwin' ? '.bash_profile' : '.bashrc'
    expect(readFileSync(join(dir, bashrc), 'utf8')).toContain('export PATH="$HOME/installed:$PATH"')

    const fish = install([], { SHELL: '/usr/local/bin/fish' })
    expect(readFileSync(join(dir, '.config/fish/config.fish'), 'utf8')).toContain('fish_add_path "$HOME/installed"')
    expect(fish.out).toContain(`fish_add_path "${join(dir, 'installed')}"`)

    install([], { SHELL: '/bin/dash' })
    expect(readFileSync(join(dir, '.profile'), 'utf8')).toContain('export PATH="$HOME/installed:$PATH"')
  })

  test('ETHNYM_NO_MODIFY_PATH changes no file; a folder already on PATH needs nothing', () => {
    const manual = install([], { ETHNYM_NO_MODIFY_PATH: '1' })
    expect(existsSync(join(dir, '.zshrc'))).toBe(false)
    expect(manual.out).toContain('add this line to ~/.zshrc, then open a new terminal')
    expect(manual.out).toContain('export PATH="$HOME/installed:$PATH"')
    expect(manual.out).toContain('Then run ethnym to open the app, or ethnym help to see every command.')

    const onPath = install([], { PATH: `${bin}:${join(dir, 'installed')}:/usr/bin:/bin:/usr/sbin:/sbin` })
    expect(onPath.out).toContain('Run ethnym to open the app, or ethnym help to see every command.')
    expect(existsSync(join(dir, '.zshrc'))).toBe(false)
  })

  test('says so when nothing is published yet', () => {
    writeFileSync(join(bin, 'curl'), readFileSync(join(bin, 'curl'), 'utf8').replace('releases/tag/v9.9.9', 'releases'))
    const { code, err } = install()
    expect(code).not.toBe(0)
    expect(err).toContain("there's no published release yet")
  })

  test('a specific release, with or without the v', () => {
    expect(install(['0.1.0']).code).toBe(0)
    expect(urls().every((u) => u.includes('/download/v0.1.0/'))).toBe(true)
    expect(install(['nightly']).err).toContain('a release looks like v0.1.0')
  })

  test('a checksum that doesn\'t match installs nothing', () => {
    writeFileSync(join(release, 'SHA256SUMS'), ASSETS.map((a) => `${'0'.repeat(64)}  ${a}`).join('\n'))
    const { code, err } = install()
    expect(code).not.toBe(0)
    expect(err).toContain('checksum mismatch')
    expect(existsSync(installed())).toBe(false)
  })

  test('strict mode needs gh, and a failed provenance check installs nothing', () => {
    const strict = install([], { ETHNYM_VERIFY: 'strict' })
    expect(strict.code).not.toBe(0)
    expect(strict.err).toContain('ETHNYM_VERIFY=strict needs the GitHub CLI')

    // gh logged in, but the attestation doesn't verify.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n[ "$1" = auth ] && exit 0\necho "$@" > "${dir}/gh-args"\nexit 1\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    const refused = install()
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain("the build provenance didn't check out")
    expect(existsSync(installed())).toBe(false)
    const args = readFileSync(join(dir, 'gh-args'), 'utf8')
    expect(args).toContain('--signer-workflow zxstimlabs/ethnym-cli-wallet/.github/workflows/release.yml')
    expect(args).toContain('--source-ref refs/tags/v9.9.9')
    expect(args).toContain('--deny-self-hosted-runners')

    // A gh too old to take --source-ref is skipped with a note, and never asked to verify.
    rmSync(join(dir, 'gh-args'))
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n[ "$1" = --version ] && { echo "gh version 2.64.0 (2025-01-01)"; exit 0; }\n[ "$1" = auth ] && exit 0\necho "$@" > "${dir}/gh-args"\nexit 1\n`)
    const old = install()
    expect(old.code).toBe(0)
    expect(old.out).toContain('the GitHub CLI here (gh 2.64.0) is too old to check the build provenance, so that check was skipped')
    expect(existsSync(join(dir, 'gh-args'))).toBe(false)
    const oldStrict = install([], { ETHNYM_VERIFY: 'strict' })
    expect(oldStrict.code).not.toBe(0)
    expect(oldStrict.err).toContain('needs GitHub CLI 2.68.0 or later')

    // And one that does.
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n')
    const verified = install([], { ETHNYM_VERIFY: 'strict' })
    expect(verified.code).toBe(0)
    expect(verified.out).toContain('Provenance OK')
  })
})
