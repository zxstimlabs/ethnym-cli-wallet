# Installs ethnym, the ETHnym wallet for the terminal, on Windows.
# https://github.com/zxstimlabs/ethnym-cli-wallet
#
#   irm https://install.ethnym.com/cli.ps1 | iex
#   $env:ETHNYM_VERSION = 'v0.1.0'; irm https://install.ethnym.com/cli.ps1 | iex    a specific release
#
# To read it before it runs:
#
#   irm https://install.ethnym.com/cli.ps1 -OutFile cli.ps1; notepad cli.ps1; .\cli.ps1
#
# What it does:
#   1. Downloads ethnym-windows-x64.exe and SHA256SUMS from the GitHub release,
#      and checks the checksum. (On Windows on Arm it runs under emulation.)
#   2. With the GitHub CLI (gh) logged in, checks the binary's build provenance:
#      that this repository's release workflow built it, from a release tag.
#      $env:ETHNYM_VERIFY = 'strict' refuses to install without that check.
#   3. Installs it to %LOCALAPPDATA%\ethnym\bin (or $env:ETHNYM_INSTALL_DIR),
#      without admin rights.
#   4. Adds that folder to your user PATH, for new terminals and this one, and
#      says so. $env:ETHNYM_NO_MODIFY_PATH = '1' changes nothing and prints the
#      command to run instead.
#
# Everything is in one function, called on the last line, so a download cut
# off partway runs nothing.

function Install-Ethnym {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $repo = 'zxstimlabs/ethnym-cli-wallet'
  $workflow = "$repo/.github/workflows/release.yml"
  # The first gh whose `attestation verify` takes --source-ref. An older one
  # refuses the flag, which looked like a download that failed the check.
  # src/lib/update.ts (GH_MIN_VERSION) and cli.sh check the same.
  $ghMin = [version]'2.68.0'
  $asset = 'ethnym-windows-x64.exe'

  $tag = if ($env:ETHNYM_VERSION) { $env:ETHNYM_VERSION } else { 'latest' }
  if ($tag -eq 'latest') {
    # Where github.com redirects /releases/latest: the latest release's tag.
    $response = Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/releases/latest"
    $tag = ($response.BaseResponse.ResponseUri, $response.BaseResponse.RequestMessage.RequestUri | Where-Object { $_ } | Select-Object -First 1).Segments[-1]
  }
  # With no published release, github.com sends /releases/latest to the list.
  if ($tag -eq 'releases') { throw "ethnym install: there's no published release yet: see https://github.com/$repo/releases" }
  if ($tag -match '^[0-9]') { $tag = "v$tag" }
  if ($tag -notmatch '^v[0-9]') { throw "ethnym install: a release looks like v0.1.0, not $tag" }

  $dir = if ($env:ETHNYM_INSTALL_DIR) { $env:ETHNYM_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'ethnym\bin' }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("ethnym-" + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $base = "https://github.com/$repo/releases/download/$tag"
    Write-Host "Downloading $asset ($tag) from github.com/$repo..."
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile (Join-Path $tmp $asset)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')

    $line = Get-Content (Join-Path $tmp 'SHA256SUMS') | Where-Object { ($_ -split '\s+')[1] -in @($asset, "*$asset") } | Select-Object -First 1
    if (-not $line) { throw "ethnym install: SHA256SUMS has no line for $asset" }
    $expected = ($line -split '\s+')[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $asset)).Hash.ToLower()
    if ($actual -ne $expected) { throw "ethnym install: checksum mismatch for ${asset}: expected $expected, got $actual. Nothing was installed." }
    Write-Host 'Checksum OK.'

    $gh = Get-Command gh -ErrorAction SilentlyContinue
    $ghReady = $false
    if ($gh) { & gh auth status *> $null; $ghReady = ($LASTEXITCODE -eq 0) }
    # A version gh doesn't report is tried: if it can't check, that fails safe.
    $ghVersion = $null
    if ($ghReady) {
      $found = [regex]::Match((& gh --version | Out-String), 'gh version (\d+\.\d+\.\d+)')
      if ($found.Success) { $ghVersion = [version]$found.Groups[1].Value }
    }
    if ($ghVersion -and $ghVersion -lt $ghMin) {
      if ($env:ETHNYM_VERIFY -eq 'strict') { throw "ethnym install: ETHNYM_VERIFY=strict needs GitHub CLI $ghMin or later to check the build provenance, and this one is $ghVersion. Update gh." }
      Write-Host "Provenance not checked: the GitHub CLI here (gh $ghVersion) is too old to check the build provenance, so that check was skipped. Update gh to $ghMin or later to check it."
    } elseif ($ghReady) {
      & gh attestation verify (Join-Path $tmp $asset) --repo $repo --signer-workflow $workflow --source-ref "refs/tags/$tag" --deny-self-hosted-runners *> $null
      if ($LASTEXITCODE -ne 0) { throw "ethnym install: the build provenance didn't check out: $asset may not come from $repo's release workflow. Nothing was installed." }
      Write-Host "Provenance OK: built by $workflow from $tag."
    } elseif ($env:ETHNYM_VERIFY -eq 'strict') {
      throw 'ethnym install: ETHNYM_VERIFY=strict needs the GitHub CLI (gh), logged in, to check the build provenance'
    } else {
      Write-Host 'Provenance not checked: install the GitHub CLI (gh) and log in to check it.'
    }

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $target = Join-Path $dir 'ethnym.exe'
    Move-Item -Force (Join-Path $tmp $asset) $target
    $version = & $target --version
    Write-Host "Installed $version to $target"

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $command = "[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';$dir', 'User')"
    if (($userPath -split ';') -contains $dir) {
      Write-Host ''
      Write-Host 'Run ethnym to open the app, or ethnym help to see every command.'
    } elseif ($env:ETHNYM_NO_MODIFY_PATH) {
      Write-Host ''
      Write-Host 'To put ethnym on PATH for your user, run this, then open a new terminal:'
      Write-Host ''
      Write-Host "  $command"
      Write-Host ''
      Write-Host 'Then run ethnym to open the app, or ethnym help to see every command.'
    } else {
      $newPath = if ($userPath) { "$($userPath.TrimEnd(';'));$dir" } else { $dir }
      [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
      # This window too: the script runs in it.
      $env:Path = "$env:Path;$dir"
      Write-Host "Added $dir to your user PATH."
      Write-Host ''
      Write-Host 'Run ethnym to open the app, or ethnym help to see every command.'
      Write-Host '(Other open terminals need restarting first.)'
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

Install-Ethnym
