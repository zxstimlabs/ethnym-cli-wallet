#!/bin/sh
# Installs ethnym, the ETHnym wallet for the terminal, on macOS or Linux.
# https://github.com/zxstimlabs/ethnym-cli-wallet
#
#   curl -fsSL https://install.ethnym.com/cli.sh | sh
#   curl -fsSL https://install.ethnym.com/cli.sh | sh -s -- v0.1.0    a specific release
#
# To read it before it runs:
#
#   curl -fsSL https://install.ethnym.com/cli.sh -o cli.sh && less cli.sh && sh cli.sh
#
# What it does:
#   1. Picks this machine's binary: macOS, or Linux with glibc; arm64 or x64.
#   2. Downloads it and SHA256SUMS from the GitHub release, over HTTPS only,
#      and checks the checksum.
#   3. With the GitHub CLI (gh) logged in, checks the binary's build provenance:
#      that this repository's release workflow built it, from a release tag.
#      ETHNYM_VERIFY=strict refuses to install without that check.
#   4. Installs it to ~/.ethnym/bin (or $ETHNYM_INSTALL_DIR), without sudo.
#   5. Puts that folder on PATH: appends a marked block to your shell's startup
#      file (~/.zshrc, ~/.bashrc or ~/.bash_profile, fish's config.fish, or
#      ~/.profile), once, and says what it changed. ETHNYM_NO_MODIFY_PATH=1
#      changes no file and prints the line to add instead.
#
# Everything is in main(), called on the last line, so a download cut off
# partway runs nothing.

set -eu

REPO="zxstimlabs/ethnym-cli-wallet"
WORKFLOW="$REPO/.github/workflows/release.yml"
# The first gh whose `attestation verify` takes --source-ref. An older one
# refuses the flag, which looked like a download that failed the check.
# src/lib/update.ts (GH_MIN_VERSION) and cli.ps1 check the same.
GH_MIN=2.68.0

say() { printf '%s\n' "$*"; }
fail() {
  printf 'ethnym install: %s\n' "$*" >&2
  exit 1
}

# curl or wget, HTTPS only, failing on HTTP errors.
download() {
  if command -v curl > /dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL "$1" -o "$2"
  elif command -v wget > /dev/null 2>&1; then
    wget --https-only -q "$1" -O "$2"
  else
    fail "needs curl or wget"
  fi
}

# The version `gh --version` reports (2.64.0), or nothing when it doesn't say.
gh_version() {
  gh --version 2> /dev/null | sed -n 's/^gh version \([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1
}

# Whether a gh version is below GH_MIN (2.68.0).
gh_too_old() {
  major=${1%%.*}
  rest=${1#*.}
  minor=${rest%%.*}
  [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 68 ]; }
}

# The tag of the latest release, from where github.com redirects /releases/latest.
latest_tag() {
  if command -v curl > /dev/null 2>&1; then
    url=$(curl --proto '=https' --tlsv1.2 -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")
  else
    url=$(wget --https-only --max-redirect=5 -S --spider "https://github.com/$REPO/releases/latest" 2>&1 | sed -n 's/^ *Location: *//p' | tail -n 1)
  fi
  tag=${url##*/}
  case "$tag" in
    v[0-9]*) say "$tag" ;;
    # With no published release, github.com sends /releases/latest to the list.
    releases) fail "there's no published release yet: see https://github.com/$REPO/releases" ;;
    *) fail "couldn't find the latest release (got $url)" ;;
  esac
}

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "needs sha256sum or shasum to check the download"
  fi
}

platform() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux)
      os=linux
      # The Linux builds use glibc. Alpine and other musl systems can't run them yet.
      if ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* > /dev/null 2>&1; then
        fail "this Linux uses musl (Alpine?), and ethnym's Linux builds need glibc. See https://github.com/$REPO/releases"
      fi
      ;;
    MINGW* | MSYS* | CYGWIN*) fail "on Windows, use PowerShell: irm https://install.ethnym.com/cli.ps1 | iex" ;;
    *) fail "no build for $(uname -s). See https://github.com/$REPO/releases" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "no build for $(uname -m) yet" ;;
  esac
  # A shell running under Rosetta reports x86_64 on Apple silicon: install the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2> /dev/null)" = 1 ]; then
    arch=arm64
  fi
  say "ethnym-$os-$arch"
}

main() {
  tag=${1:-latest}
  case "$tag" in
    latest) tag=$(latest_tag) ;;
    v[0-9]*) ;;
    [0-9]*) tag="v$tag" ;;
    *) fail "a release looks like v0.1.0, not $tag" ;;
  esac
  asset=$(platform)
  dir=${ETHNYM_INSTALL_DIR:-$HOME/.ethnym/bin}

  tmp=$(mktemp -d)
  # Cleans up, keeping the exit status, so a failure never looks like success.
  trap 'status=$?; rm -rf "$tmp"; exit $status' EXIT
  trap 'exit 130' INT TERM

  base="https://github.com/$REPO/releases/download/$tag"
  say "Downloading $asset ($tag) from github.com/${REPO}..."
  download "$base/$asset" "$tmp/$asset" || fail "couldn't download $base/$asset"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "couldn't download $base/SHA256SUMS"

  expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$expected" ] || fail "SHA256SUMS has no line for $asset"
  actual=$(sha256 "$tmp/$asset")
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $asset: expected $expected, got $actual. Nothing was installed."
  say "Checksum OK."

  gh_ready=""
  gh_v=""
  if command -v gh > /dev/null 2>&1 && gh auth status > /dev/null 2>&1; then
    gh_ready=1
    # A version gh doesn't report is tried: if it can't check, that fails safe.
    gh_v=$(gh_version)
  fi
  if [ -n "$gh_v" ] && gh_too_old "$gh_v"; then
    if [ "${ETHNYM_VERIFY:-}" = strict ]; then
      fail "ETHNYM_VERIFY=strict needs GitHub CLI $GH_MIN or later to check the build provenance, and this one is $gh_v. Update gh."
    fi
    say "Provenance not checked: the GitHub CLI here (gh $gh_v) is too old to check the build provenance, so that check was skipped. Update gh to $GH_MIN or later to check it."
  elif [ -n "$gh_ready" ]; then
    if gh attestation verify "$tmp/$asset" --repo "$REPO" --signer-workflow "$WORKFLOW" --source-ref "refs/tags/$tag" \
      --deny-self-hosted-runners > /dev/null 2>&1; then
      say "Provenance OK: built by $WORKFLOW from $tag."
    else
      fail "the build provenance didn't check out: $asset may not come from $REPO's release workflow. Nothing was installed."
    fi
  elif [ "${ETHNYM_VERIFY:-}" = strict ]; then
    fail "ETHNYM_VERIFY=strict needs the GitHub CLI (gh), logged in, to check the build provenance"
  else
    say "Provenance not checked: install the GitHub CLI (gh) and log in to check it."
  fi

  mkdir -p "$dir"
  chmod 755 "$tmp/$asset"
  # Moved into place in one step, so a running ethnym is never half-replaced.
  mv "$tmp/$asset" "$dir/ethnym.new"
  mv -f "$dir/ethnym.new" "$dir/ethnym"
  say "Installed $("$dir/ethnym" --version 2> /dev/null || say "$tag") to $(pretty "$dir/ethnym")"

  add_to_path "$dir"
}

# How a path is shown: ~ for the home folder.
pretty() {
  case "$1" in
    "$HOME"/*) say "~/${1#"$HOME"/}" ;;
    *) say "$1" ;;
  esac
}

# Puts the install folder on PATH for new terminals, and says how to use it now.
add_to_path() {
  dir=$1
  case ":$PATH:" in
    *":$dir:"*)
      say ""
      say "Run ethnym to open the app, or ethnym help to see every command."
      return
      ;;
  esac

  # Written with $HOME when it's under it, so the line still works if the home folder moves.
  case "$dir" in
    "$HOME"/*) entry="\$HOME/${dir#"$HOME"/}" ;;
    *) entry=$dir ;;
  esac
  case "$(basename "${SHELL:-sh}")" in
    zsh)
      rc="${ZDOTDIR:-$HOME}/.zshrc"
      line="export PATH=\"$entry:\$PATH\""
      now="export PATH=\"$dir:\$PATH\""
      ;;
    bash)
      # Terminal on macOS starts bash as a login shell, which reads ~/.bash_profile.
      if [ "$(uname -s)" = Darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi
      line="export PATH=\"$entry:\$PATH\""
      now="export PATH=\"$dir:\$PATH\""
      ;;
    fish)
      rc="${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
      line="fish_add_path \"$entry\""
      now="fish_add_path \"$dir\""
      ;;
    *)
      rc="$HOME/.profile"
      line="export PATH=\"$entry:\$PATH\""
      now="export PATH=\"$dir:\$PATH\""
      ;;
  esac

  if [ -n "${ETHNYM_NO_MODIFY_PATH:-}" ]; then
    say ""
    say "To put ethnym on PATH, add this line to $(pretty "$rc"), then open a new terminal:"
    say ""
    say "  $line"
    then_run
    return
  fi

  if [ -f "$rc" ] && grep -Fq "$line" "$rc"; then
    say "$(pretty "$rc") already puts $(pretty "$dir") on PATH."
  else
    mkdir -p "$(dirname "$rc")"
    printf '\n# ethnym: https://install.ethnym.com\n%s\n' "$line" >> "$rc"
    say "Added $(pretty "$dir") to PATH in $(pretty "$rc"):"
    say ""
    say "  $line"
  fi
  say ""
  say "Open a new terminal to use ethnym, or run this to use it in this one:"
  say ""
  say "  $now"
  then_run
}

then_run() {
  say ""
  say "Then run ethnym to open the app, or ethnym help to see every command."
}

main "$@"
