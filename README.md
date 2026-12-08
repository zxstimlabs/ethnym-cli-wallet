# ethnym

The ETHnym wallet for the terminal. One binary serves both people and agents:

- **`ethnym app`**: a full-screen app laid out like the web wallet (Ink), all by keyboard.
- **`ethnym menu`**: one question at a time, with selectors and submenus.
- **Subcommands and flags** for agents, scripts and power users. Output is structured (TOON by default, `--json` for JSON) and errors carry stable codes. The same binary is also an MCP server.

`ethnym` alone opens the app, or the menus after `ethnym settings ui menu`. **`ethnym help`** lists every command, grouped by what it's for, and `ethnym help <command>` (or `--help` after any command) shows what it does, with each option explained. Whatever takes a moment says what it's doing, with a loader: "Looking up vitalik.eth on ENS…", "Estimating gas…", "Waiting for it to be mined (12s)…". In the CLI that's a spinner on stderr, only when a person is at the terminal.

It is the terminal counterpart of the ETHnym web wallet, browser extension and mobile apps. By default it reads from `rpc.zxstim.com`.

## Install

```sh
curl -fsSL https://install.ethnym.com/cli.sh | sh    # macOS and Linux
irm https://install.ethnym.com/cli.ps1 | iex         # Windows (PowerShell)
```

The script picks your machine's binary from the latest [GitHub release](https://github.com/zxstimlabs/ethnym-cli-wallet/releases), checks its SHA-256 and, if the GitHub CLI (`gh`, 2.68 or later) is logged in, its build provenance (that this repository's release workflow built it), then installs it to `~/.ethnym/bin` (Windows: `%LOCALAPPDATA%\ethnym\bin`) without sudo and puts that on your `PATH`: a marked line in your shell's startup file (`~/.zshrc`, `~/.bashrc` or `~/.bash_profile`, fish's `config.fish`, or `~/.profile`; on Windows, your user `PATH`). Open a new terminal afterwards, or run the line it prints. Then run `ethnym` to open the app, or `ethnym help` to see every command. `ETHNYM_NO_MODIFY_PATH=1` changes no file and prints the line instead. `sh -s -- v0.1.0` (Windows: `$env:ETHNYM_VERSION`) picks a release, and `ETHNYM_VERIFY=strict` refuses to install unless the provenance checks out. Read it first with `curl -fsSL https://install.ethnym.com/cli.sh -o cli.sh && less cli.sh && sh cli.sh`. The scripts are [`install/`](install) in this repository, published by GitHub Pages.

With Node or Bun:

```sh
npm install --global @ethnym/cli     # or: bun add --global @ethnym/cli, pnpm add --global @ethnym/cli
npx @ethnym/cli balance vitalik.eth  # without installing
```

The package brings the prebuilt binary for your platform (macOS, Linux with glibc, or Windows; arm64 or x64), so Bun isn't needed. The binaries are also on the [releases page](https://github.com/zxstimlabs/ethnym-cli-wallet/releases). For an MCP client, the command is `npx -y @ethnym/cli --mcp`.

`@ethnym/cli-beta` is the `develop` branch, for testing: `npm install --global @ethnym/cli-beta`. Both install an `ethnym` command, so have one at a time.

### Updating

```sh
ethnym update --check    # is there a newer release?
ethnym update            # install it (asks first; --yes without a terminal)
```

- **Checked like the installer checks it.** The latest release's build for your machine, from github.com, checked against the release's `SHA256SUMS` and, if the GitHub CLI is logged in, its build provenance. An older gh than 2.68, which can't run that check, is skipped with a note. `ETHNYM_VERIFY=strict` refuses without the provenance check. The new binary then runs once (with an empty home of its own, so it can't touch your data before it's the ethnym in use), and replaces the old one in a single step. Any failure leaves the old one as it was. It's also under Settings in the app and the menus.
- **npm installs** update with npm: `npm i -g @ethnym/cli@latest`. ethnym run from source updates with git.
- **A daily check.** At most once a day, in the background, ethnym asks github.com whether a newer release is out, and says so after a command at a terminal, in the app's header and in the menus. It never runs in offline mode or in CI. Turn it off with `ethnym settings update-check off`, or `ETHNYM_NO_UPDATE_CHECK=1`.
- **Your data upgrades itself.** The first run of a newer ethnym upgrades the database, after saving a copy to `~/.ethnym/pre-migration/` (the newest three are kept, for 30 days). An older ethnym refuses a newer database (`DATABASE_TOO_NEW`) rather than misread it: update again, or keep using the newer one.

## Usage

```sh
ethnym                                     # the app (or the menus: ethnym settings ui menu)
ethnym menu                                # selectors and submenus
ethnym help                                # every command, grouped by what it's for
ethnym help send                           # one command: what it does, its options and examples
ethnym balance vitalik.eth                 # Ethereum mainnet
ethnym balance 0xd8dA…6045 --chain base    # any address, any supported chain
ethnym balance vitalik.eth --json          # JSON for scripts
ethnym balance vitalik.eth --rpc https://…  # your own RPC (checked against the chain id)
```

Chains: `ethereum`, `arbitrum`, `base`, `sepolia`, `arbitrum-sepolia`, `base-sepolia`.

### Interactive UI

`ethnym` alone opens the web wallet's five pages, plus Safe accounts and Delegation, all by keyboard: `1`–`7` switch pages, `Tab` moves between panels, `?` lists the keys, `o` logs out, `q` quits.

| Page | Panels |
|---|---|
| Home | **Wallets** (select, create with dice/vanity/Shamir, import, accounts, hidden wallets, Shamir shares, receive QR, export, reveal, delete) · **Send** (ETH, tokens, NFTs, raw JSON, with a review from the transaction itself) · **Balances** (ETH, tokens, NFTs; look up any address) |
| Address book | Contacts: search, add (ENS resolved), delete |
| Activity | Outgoing, with explorer links · Incoming (coming soon, as on the web) · **Logs**: what was done here (t turns them on or off, x clears them) |
| Backup | Keystore tool · Local device backup and restore · Cloud sync (coming soon, as on the web) |
| Settings | Network and offline mode · RPCs per chain · Unlocking (ethnym agent, SSH links, Touch ID) · Update · **Gas station**: the wallet that pays for the others (enter sets it, x turns it off) |
| Safe | **Safe accounts** (create, add existing, details, deploy, forget) · **Send from a Safe** (ETH, tokens, NFTs: runs it, or proposes it to the other signers) · **Pending** (open a link from another signer, approve, run, reject, copy the link) |
| Delegation | The selected wallet's EIP-7702 delegation on the current chain: the three contracts with what each does, delegate (enter), switch, remove (r), and who pays the fee (g: the wallet or the gas station) |

Hidden and Shamir wallets open for the session only: nothing about them is saved, and closing the UI forgets them.

### Wallets

Wallet records use the format the ETHnym web wallet and mobile apps share (`docs/wallet-format.md` in the web wallet), so exports move between them.

```sh
ethnym wallet create --name Main                    # 12 words (or --kind 24-words / private-key)
ethnym wallet create --name Cold --dice d6          # from dice rolls
ethnym wallet create --name Cafe --vanity-prefix cafe
ethnym wallet import --name Main                    # type or paste a phrase or key
ethnym wallet import --keystore Main-DO_NOT_DELETE.json
ethnym wallet list                                  # full addresses, which one is selected
ethnym wallet use "Main · Account 2"                # by label, address or id
ethnym wallet add-account                           # next account of the phrase
ethnym wallet derive --count 20                     # browse its accounts, with balances and sent counts
ethnym wallet derive --path ledger-live             # ...as Ledger Live numbers them
ethnym wallet add-account --path ledger-live --count 3
ethnym wallet add-account --path "m/44'/60'/1'/0/{n}" --index 7
ethnym wallet export --out ~/backups                # the web wallet's -DO_NOT_DELETE.json files
ethnym wallet reveal                                # the phrase or key: terminal only
ethnym wallet delete Main
ethnym keystore encrypt --name Main --out main.json # keystore tool; saves nothing
ethnym shamir create --shares 2of3 --out-dir shares # SLIP-39 shares; saves nothing
ethnym shamir open shares/main-share-1.txt shares/main-share-3.txt
```

A secret phrase has accounts on any derivation path. `--path` takes `standard` (`m/44'/60'/0'/0/{n}`: MetaMask, Rabby, Trezor; the default), `ledger-live` (`m/44'/60'/{n}'/0/0`), `ledger-legacy` (`m/44'/60'/0'/{n}`, MyEtherWallet and MyCrypto too), or a path of your own with `{n}` where the account number goes. Saved accounts are named after their path ("Main · Account 2", "Main · Ledger Live 3", or the path itself), the same in the web wallet. In the app, `a` in Wallets browses the accounts page by page with balances: space picks, enter saves, `p` switches path, `c` takes your own, `g` jumps to an account.

Everything is in one SQLite database, `~/.ethnym/ethnym.db` (or `$ETHNYM_HOME`), readable only by you: wallets (their keys encrypted with their passwords: standard v3 keystores with scrypt, N = 2^18, r = 8, p = 1, so each password guess costs 256 MiB and about half a second), contacts, settings, Safes, sent transactions and logs. Wallets are a row each, found by address or id from an index, so tens of thousands are fine. Every change is a transaction, so the app, the CLI and the agent can all write at once. A newer ethnym upgrades the database itself (see [Updating](#updating)). Versions before the database kept JSON files there; the first run imports them, then deletes them (and the `~/.ethnym/pre-sqlite/` folder earlier versions kept them in) once it's sure the database holds every wallet they had. Deleted data is overwritten in the database, not left in free space. To back up, use `ethnym backup export`, not a copy of the database: a copy taken while ethnym writes can be torn. Secrets are never command-line arguments: they're typed at a masked prompt, or piped with `--stdin`. Without a terminal, a password comes from `ETHNYM_PASSWORD` or `--password-file`, and commands that would show a secret refuse to run. Passkey wallets are listed and their addresses work, but only the web wallet can unlock them. Keystores made with weaker settings (PBKDF2, from the web wallet, another wallet or an ethnym before 0.2.3) are re-encrypted with scrypt the first time their password unlocks them, every account of the wallet together; SSH and Touch ID links keep working.

### Balances, sending and the address book

```sh
ethnym balance                                   # the selected wallet, on your default chain
ethnym tokens --chain base                       # ERC-20 balances (bundled list + tokens you add)
ethnym nfts                                      # ERC-721s in the bundled and added collections
ethnym token add 0x…                             # name, symbol and decimals come from the chain
ethnym send 0.05 vitalik.eth                     # recipient: address, ENS, wallet label or contact name
ethnym send max alice                            # max leaves exactly the network fee
ethnym send 25 alice --token USDC --chain base --speed fast
ethnym send 0.01 alice --message "Thanks for lunch"
ethnym message alice "gm"                        # 0 ETH with the text: costs only the fee
ethnym send-nft 0xCollection… 7 alice
ethnym sign-tx tx.json                           # the web wallet's raw JSON form
ethnym decode 0xContract… 0xCalldata…            # what a contract call does, and who reviewed that description
ethnym transactions                              # what this wallet sent: pending ones first, then mined
ethnym speed-up                                  # send a pending one again, with a higher fee
ethnym cancel 0x5c50…                            # 0 ETH to yourself in its place
ethnym send 0.02 alice --replace 0x5c50…         # something else in its place
ethnym contacts add alice alice.eth              # ENS is resolved when added
```

Every send is EIP-1559, estimated and checked against the balance (or NFT ownership) before signing, and shown for confirmation at a terminal. Without a terminal it needs `--yes`.

**Clear signing.** A call to a contract that ethnym doesn't read itself is described from its ERC-7730 description in the Ethereum Foundation's [clear-signing registry](https://github.com/ethereum/clear-signing-erc7730-registry), in sign-tx, speed-up, Safe proposals and the agent's dialogs: what it does, its amounts with their tokens, and names from your wallets, contacts and Safes. A copy of the registry ships in the binary (`src/data/clear-signing-registry.json`), so what you're about to sign stays on your machine. Anyone can add a description to the registry, so each says who reviewed it: a description is *reviewed* only if a reviewer you trust signed an attestation for it (ERC-8176) that hasn't been withdrawn on Ethereum. Cyfrin is trusted by default; `ethnym settings reviewers` changes that. Unreviewed descriptions are shown, labeled. A call whose data isn't the standard encoding of its arguments isn't described at all.

**Pending transactions.** A send is kept as pending from the moment it's broadcast until it's mined; then it moves into `ethnym transactions`' history. One that's taking too long can be replaced, with its nonce and a fee at least 10% higher (what nodes ask before they swap one for the other):

- `ethnym speed-up` sends the same transaction again. `--speed` (fast by default) or `--max-fee` and `--priority-fee` set the fee.
- `ethnym cancel` sends 0 ETH to yourself in its place.
- `--replace <hash>` on `send`, `message` and `send-nft` sends something else in its place.

Without a hash, `speed-up` and `cancel` take the wallet's pending transaction, if it has only one. Only one transaction can be mined with a nonce: whichever is mined first, the others are dropped. Waiting for a send (`--wait`) notices when another took its place, and says which (`replacedBy`). The app's Send panel offers `s` speed up, `c` cancel and `e` send something else while a send waits; Activity → Outgoing lists the pending ones first, with `s` and `c`. The menus have them under Send and Activity, and after a send that isn't mined in 3 minutes. A transaction carrying a signature that would outlive it, an EIP-7702 authorization or a gas station batch, can be sped up but not cancelled. A gas station batch can be replaced with another one for the same wallet, `--gas-station --replace`, which uses the same batch nonce.

**Messages.** `ethnym send --message` (`-m`) sends up to 1024 bytes of text with ETH (the native currency), from a wallet or a Safe; `ethnym message` sends the text on its own, as 0 ETH. The app and the menus have both (a Message field when sending ETH, and Message as a kind of send). It's the transaction's data, so anyone can read it on-chain, for good: explorers show it as the input data (on Etherscan, "View Input As" UTF-8). Token and NFT sends don't carry one. A contract would read the message as a call, so messages go only to addresses without code: a contract, or an account delegating to one (EIP-7702), is refused before anything is signed. In offline mode that can't be checked, and the gas limit must cover the message: 21,000 plus 40 per byte. Messages can't contain control characters, or characters that reorder text, so the review shows exactly what's sent. `ethnym transactions` lists them.

**Free calls.** Without a custom RPC, ethnym uses rpc.zxstim.com's free tier: a number of JSON-RPC calls per day (10,000 now), per IP, shared by every chain and by everyone on that IP (other apps, devices, a NAT or VPN exit). It resets at 00:00 UTC. The server says how many are left on every answer (`X-Free-Remaining`), so `ethnym rpc usage`, the app's RPC panel and the menus show the count as of the last answer, without making a request. When it's used up, commands fail with the server's reason rather than waiting for midnight.

**Paid calls.** For more than that, rpc.zxstim.com sells prepaid credits: 1 credit is one call, and $1 buys 10,000.

- **Sign in.** `ethnym rpc login` has a wallet sign a fixed message. Nothing goes on-chain. Any wallet or app that signs the same message gets the same account, so there is nothing to register or remember. The device keeps an API key for the account (not the signature), outside backups: on a new device, sign in again. From then on, every chain without a custom RPC uses the paid route on its own. `ethnym rpc logout` goes back to the free tier; the credits stay on the account.
- **Pay.** `ethnym rpc pay` pays the RpcPay contract one fixed amount from any wallet, not only the account's. On Ethereum, Base or Arbitrum: 0.001 to 0.05 ETH, or $2 to $100 in USDC (any of the three), USDT (Ethereum) or USD₮0 (Arbitrum). A stablecoin payment approves RpcPay first. ETH is priced at Chainlink's ETH/USD when it's mined. Testnet payments buy nothing.
- **When the credits arrive.** The server counts a payment once it's a few blocks deep: 36 s after it's mined on Ethereum, 20 s on Base, 5 s on Arbitrum. It credits it the next time you check the balance (`ethnym rpc credits`) or make a paid call, and it looks at most once every 30 s. `ethnym rpc pay --wait` waits that long, then reads the balance. If the balance hasn't moved, it reads again 30 s later: a read within 30 s of the server's last look returns the balance without looking for new payments. `pay` says all this before you confirm, and again in its output (`note`).
- **Running out.** The balance comes back on every paid answer (`X-Credits-Remaining`), so `ethnym rpc usage` and `ethnym rpc account` show it without a request. At zero, calls go to the free tier until you pay. ethnym says so as it happens, and paying still works.
- **In another wallet.** `ethnym rpc key` shows the API key and each chain's paid URL, `https://rpc.zxstim.com/rpc/<chain>/<key>`. Paste that URL into the other wallet (in MetaMask, as a custom network's RPC). It only works at a terminal and never through MCP, since anyone with the key spends the credits. The server keeps no addresses, so there is nothing to add to the account; it allows up to 20 keys. `ethnym rpc new-key` moves to the account's next key and revokes the old one, for a key that leaked.

The app's RPC panel (Settings → RPC) has all of it: `l` signs in, `c` checks the credits, `p` pays, `v` shows the key, and `L` signs out. So does Settings → RPCs in the menus. Errors and outputs never include the key.

For other apps that open the same account:

- Sign the message in `src/lib/rpc-account.ts` (`ACCOUNT_MESSAGE`) with `personal_sign`.
- Take r‖s with low s (drop v). The account secret is `keccak256("zxstim-rpc/secret/v1" ‖ r ‖ s)`.
- API key k is `keccak256("zxstim-rpc/key/v1" ‖ secret ‖ uint256(k))`. Register it with `POST /v1/account/keys`.
- Memos follow zxstim-rpc's `pay/v2` rule. ‖ is `abi.encodePacked`.
- Vectors for Anvil's first key are in `test/rpc-account.test.ts`.

```sh
ethnym settings chain base                       # default chain
ethnym rpc add https://… --chain base --use      # custom RPC, checked against the chain
ethnym rpc usage                                 # free calls left today and credits, from the last answers
ethnym rpc login                                 # sign in for prepaid credits (the selected wallet signs a message)
ethnym rpc pay 5 --token USDC --chain base --wait   # buy 50,000 credits; counted 20 s after it's mined on Base
ethnym rpc credits                               # ask for the balance (picks up new payments)
ethnym rpc key                                   # the API key and paid URLs, for another wallet
ethnym settings offline on                       # no network at all: sends are signed, not sent
ethnym send 0.1 0x… --nonce 4 --gas 21000 --max-fee 30 --priority-fee 1 --yes
ethnym broadcast 0x02f8…                         # later, from an online machine
```

### Safe accounts (multisig)

ethnym creates [Safe](https://safe.global) accounts the way Safe{Wallet} does, over RPC only: no Safe API, nothing sent anywhere but your RPC.

```sh
ethnym safe predict --owner Main --owner alice.eth --owner 0x… --threshold 2 --chain ethereum,base,arbitrum
ethnym safe create --name Team --owner Main,alice.eth,0x… --threshold 2 --chain ethereum,base,arbitrum
ethnym safe create … --deploy base               # deploy on base now; elsewhere it deploys with its first transaction
ethnym safe list                                 # saved Safes and where each is deployed
ethnym safe info Team                            # signers, threshold, nonce, balance, modules and guards, per network
ethnym safe send Team 0.1 vitalik.eth --chain base
ethnym safe send Team 25 alice --token USDC
ethnym safe approve base:0x…                     # approve a proposal from another signer's link (runs it if that completes it)
ethnym safe proposal https://basescan.org/tx/0x… # read one without approving: what it does, who has approved
ethnym safe pending                              # proposals made or opened here, with their approvals
ethnym safe execute base:0x… --wallet Gas        # run a fully approved one from any wallet
ethnym safe reject base:0x…                      # propose an empty transaction at its nonce, so it can never run
ethnym safe deploy Team --chain sepolia          # any network, even one it wasn't created for: the same address
ethnym safe import 0x… --name Old                # an existing Safe (v1.3.0, v1.4.1 or v1.5.0)
ethnym safe remove Team                          # forget it here; nothing changes on-chain
```

- **The same address on every network.** Safes are v1.5.0, set up with SafeToL2Setup as Safe{Wallet} does, so a Safe has one address on mainnet and every L2 ethnym supports. The salt nonce is the first one whose address is free on all the networks you pick. `create` shows the address on each network before saving anything, and checks that Safe's contracts are there with the exact code expected.
- **Pay later.** Creating only reserves the address. A Safe deploys on a network with its first transaction there (one transaction deploys it and runs the send), or with `safe deploy`. Funds can be sent to the address before then. A Safe created here keeps its setup, so it can be deployed on any network later. Safes added with `import` can only be used where they already exist.
- **Signing on one device.** When this device holds enough of the Safe's signers to meet the threshold, `safe send` has each sign the Safe transaction (EIP-712, free), then one wallet sends it and pays the fee: a signer (the selected wallet first), or any wallet you name with `--executor`.
- **Signing from several devices, on-chain.** With fewer signers here, `safe send` proposes the transaction: each signer here approves it on-chain right away with the Safe's own `approveHash`, paying for their own approval. Each approval also carries the whole Safe transaction, after `approveHash`'s argument (the Safe ignores the extra bytes), so the approval is the proposal: no Safe service, no server, nothing that can go down or refuse it. ethnym prints a link to send the other signers any way you like: `base:0x…`, or the same transaction on the explorer. Whoever opens it reads the transaction from the chain, checks it hashes to what was approved and was proposed by a signer, and sees who has approved (the Safe's own state). The signer whose approval completes the threshold runs it instead of approving, in one transaction. Approvals can't be withdrawn; to cancel, `safe reject` proposes an empty transaction at the same nonce, as Safe{Wallet} does. On a network where the Safe isn't deployed yet, proposing deploys it first, since approvals need it there. The Safe can't list pending proposals by itself, which is why the link is passed around: `safe pending` lists the ones made or opened on this device.
- **The agent.** The ethnym agent signs Safe transactions and approvals after showing what they do, worked out from the bytes it signs. It refuses delegatecalls, gas refunds, and approvals that don't carry the transaction they approve.
- **Warnings.** 1-out-of-n and n-out-of-n thresholds are flagged, as in Safe{Wallet}. `info` and every send note modules (they can move funds without the signers), guards and unknown fallback handlers.
- **Saved here, and in backups.** Safes and their proposals are kept in the database, and device backups include them. The web wallet doesn't show them yet. Before you forget a Safe that isn't deployed everywhere, note its signers (in order), threshold and salt nonce: they recreate the same address.

### Delegation (EIP-7702)

Delegating makes an account run a contract's code, on one chain. It keeps its address, its funds and its key, and the key can change or remove the delegation at any time. ethnym delegates to three contracts, each deployed at the same address on every chain it supports:

| Contract | By | What it's for |
|---|---|---|
| `simple7702`: [Simple7702Account](https://github.com/eth-infinitism/account-abstraction/blob/develop/contracts/accounts/Simple7702Account.sol) v0.9, `0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5` | The Ethereum Foundation's account-abstraction team | The leanest: several calls in one transaction, sent and paid for by the account itself. About 70 lines, no storage. Another wallet can pay its gas only through an ERC-4337 bundler. Audited by Cantina (v0.9) and Spearbit (v0.8). MIT. |
| `calibur`: [Calibur](https://github.com/Uniswap/calibur) v1.1.0, `0x000000005c84F8Fd50b21CAC312528A64437030e` | Uniswap Labs | Batches another wallet you name can send and pay for: a signed batch names that wallet and an expiry. Can hold more keys, such as passkeys (ethnym adds none). Audited by OpenZeppelin and Cantina, before v1.1.0. MIT. |
| `ambire`: [AmbireAccount7702](https://github.com/AmbireTech/ambire-common/blob/v2/contracts/AmbireAccount7702.sol), `0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d` | Ambire | Batches any wallet can send and pay for: a signed batch names no sender and doesn't expire. The Ambire wallet's account. AGPL-3.0. |

```sh
ethnym delegation contracts                  # the three, with what each does (offline)
ethnym delegation show --chain base          # what the selected wallet delegates to there
ethnym delegation show vitalik.eth           # any account, including delegations other wallets set
ethnym delegation set calibur --chain base   # delegate, or switch from another contract
ethnym delegation remove --chain base        # back to a plain account
```

The wallet sends the change itself, in a transaction to itself that carries an authorization for that chain only, at its next nonce: nothing else is signed. The review says what it replaces; switching keeps what the old contract stored in the account, since EIP-7702 doesn't clear storage. ethnym never signs an authorization to any other contract, or for every chain (chain 0), and the ethnym agent describes the change and refuses anything else. Any transaction carrying authorizations is described with them, flagged when one is for every chain or for an unknown contract. Messages aren't sent to delegated accounts, since their code would read them as calls.

#### The gas station

One saved wallet can pay the network fees for the others. A wallet delegated to Calibur or Ambire then needs no ETH for gas: it signs a batch of calls with its key, and the gas station sends the batch to the wallet's own address, in a transaction it signs and pays for. The wallet's code checks the signature and makes the calls, so the send still comes from the wallet.

```sh
ethnym settings gas-station Gas                       # the wallet named Gas pays (no wallet: show it; --off: none)
ethnym delegation set calibur --gas-station --yes     # a wallet with no ETH gets delegated; Gas pays
ethnym send 10 vitalik.eth --token USDC --gas-station # the wallet sends 10 USDC; Gas pays the fee
ethnym send max vitalik.eth --gas-station             # the whole balance: the wallet pays no fee
ethnym message vitalik.eth gm --gas-station
```

The app and the menus ask who pays when a gas station is set: a "Network fee paid by" choice when sending, `g` on the Delegation page, and a question in the menus. The review asks for both wallets' passwords when they need them.

- **Delegating.** The wallet signs only an authorization, at its current nonce, and the gas station's transaction carries it. It works for any of the three contracts, and for removing a delegation.
- **Sending.** `--gas-station` works for ETH, token and NFT sends and messages, from a wallet delegated to Calibur or Ambire on that chain. Simple7702Account can't do it without an ERC-4337 bundler, which ethnym doesn't use. Raw transactions, Safe sends and offline mode always pay their own fees.
- **Calibur's batches name the gas station as the only wallet that can send them, and expire after 30 minutes.** Ambire's batches name no sender and don't expire: whoever sends one first pays its gas. Nobody can change what it does, and its nonce stops it from running twice. Until it's sent, sending another batch from the wallet uses up that nonce and cancels it.
- **Checked before anything is sent.** The batch is checked against the chain with its real signature, sent from the gas station, before the gas station signs. If that fails, or needs more gas than you reviewed, nothing is sent. The gas station's fee is checked against its balance, and the wallet's own amount against the wallet's.
- **The ethnym agent** signs batches only for Calibur and Ambire, for the account it holds, with Calibur batches naming one sender and an expiry. It describes the calls inside the batch, refuses Safe approvals in it that it would refuse on their own, and signs authorizations only to ethnym's three contracts, or to remove one, on one chain. The log names the gas station on each send it paid for.

### Logs

Off by default. When on, ethnym logs what you do with it on this device, to look back on: wallets created, imported, deleted or revealed, sends and offline signatures, broadcasts, Safe approvals and runs, backups, contacts and tokens, settings, Touch ID and SSH links, and unlocking for agents.

```sh
ethnym settings logs on                          # start logging (off, clear)
ethnym logs                                      # newest first; --wallet Main, --limit 20
```

- **On this device, and in backups.** They're the `logs` table in `~/.ethnym/ethnym.db`, one row per entry. Device backups include them; restoring adds the entries that aren't here yet.
- **No secrets.** No passwords, keys or phrases, and RPCs by host only (their paths often carry an API key). Each entry says what happened in words, with full addresses, and where it came from: the CLI, MCP, the app, the menus or the agent.
- **No hidden or Shamir wallets.** An entry that involves one is dropped, as is a broadcast or unlock for an address that isn't saved here, so nothing on the device shows those wallets exist.
- **Gaps show.** Turning logs on is their first entry and turning them off their last; clearing leaves a note.
- **Sent transactions** are also kept apart, in the web wallet's format: `ethnym transactions` lists them, and device backups include them.

### Backups and receiving

```sh
ethnym backup export --out ~/backups             # everything on this device, encrypted (web wallet format)
ethnym backup export --plain --out ~/backups     # the same as plain JSON; asks first
ethnym backup restore ethnym-cli-backup-….json   # merges; encrypted or plain, and web wallet backups too
ethnym address                                   # full address, with a QR code at a terminal
```

- **What's in one.** Wallets, contacts, settings (custom RPCs), custom tokens and NFTs, sent transactions, Safes and their proposals, and logs. Touch ID and SSH links stay behind: they only work on this device; link again after restoring.
- **Encrypted** (the default) is the web wallet's format: AES-GCM with a key from your backup password (PBKDF2, 600,000 rounds). Keep it anywhere, a cloud drive included.
- **Plain** is the same contents as readable JSON, for looking through or for other tools. Wallet keys in it are still encrypted with their own passwords, but anyone with the file sees your addresses, contacts, transactions and Safes. It asks first; without a terminal it needs `--yes`.
- **Restoring merges.** Nothing already here is changed: wallets and contacts are matched by address, transactions by hash, Safes by address (a restored Safe whose name is taken here gets "(restored)"). It's one transaction, so a restore that fails changes nothing.

### Unlocking

An agent can't type a password, and you may not want to. The ways to unlock without typing it, from safest:

```sh
ethnym unlock --for 8h --confirm    # like ssh-add -t -c: the ethnym agent holds the key in memory,
                                    # and each signature needs a click in a desktop dialog
ethnym settings confirm --style touchid   # macOS: approve each signature with Touch ID instead
ethnym agent status                 # what's unlocked, until when
ethnym lock --all                   # forget everything; the agent then exits

ethnym touchid link                 # macOS: a finger unlocks the wallet (Secure Enclave)
ethnym touchid status               # whether this Mac can

ethnym ssh link                     # unlock with a key in your ssh-agent (Ed25519 or RSA)
ethnym ssh keys                     # which keys can

ETHNYM_PASSWORD=… ethnym …          # or --password-file: for headless use
```

When a command needs a password it tries, in order: `--password-file`, `ETHNYM_PASSWORD`, an ssh-agent link, a Touch ID link, then a prompt (only at a terminal).

- **The ethnym agent** holds only the unlocked account's key, behind a socket in a folder only you can open. The confirm dialog describes the transaction from its own bytes (recipient, amount, network, fee), so a caller can't show one thing and have another signed. Not available on Windows yet.
- **Touch ID** runs in `ETHnym.app`, a 240 KB helper that ethnym writes to `~/.ethnym` on first use, so the prompt reads "ETHnym is trying to…" with the logo.
- **A Touch ID link** (macOS) makes a key in the Mac's Secure Enclave that only works after Touch ID, and stores the wallet's password encrypted to it (ECDH with a throwaway key whose private half is dropped). Unlocking asks the Secure Enclave for the same result, which takes a finger. The key can't leave the Secure Enclave, so a copy of `~/.ethnym` is useless elsewhere, and nothing running as you can skip the finger. Adding or removing a fingerprint retires the link; link again. `--allow-mac-password` also accepts an Apple Watch or the login password, for when Touch ID can't be reached (lid closed). Cancelling falls back to typing the password at a terminal; agents get `TOUCHID_CANCELLED`.
- **Touch ID approvals** (`ethnym settings confirm --style touchid`) replace the agent's dialog with a Touch ID prompt that names the transaction, full addresses included. A finger, an Apple Watch or the Mac's password approves; enter can't, and neither can a program clicking buttons.
- **An ssh-agent link** works with any agent that sets `SSH_AUTH_SOCK` (OpenSSH, 1Password, Bitwarden, KeePassXC, gpg-agent) and, on Windows, the built-in OpenSSH agent's pipe. It stores the password encrypted with a key derived from your SSH key's signature over a random salt kept on this device. A server you `ssh -A` into can ask your agent to sign, but without the salt it can't open the password. ECDSA and security-key (sk-) keys can't be used: their signatures change every time.

### For agents

`ethnym help` and `--help` are plain text for agents too: every option says what it's for, its choices and its default. These come built in from [incur](https://github.com/wevm/incur):

```sh
ethnym --llms              # command manifest in Markdown (--format json for JSON Schema)
ethnym --mcp               # MCP server over stdio
ethnym mcp add             # register the MCP server with Claude Code, Cursor and others
ethnym skills add          # install generated skill files for agents
```

Errors exit non-zero with a code agents can branch on: `INVALID_TARGET`, `ENS_NOT_FOUND`, `CHAIN_MISMATCH`, `NO_GAS_STATION`, `DELEGATION_REQUIRED`, or `RPC_ERROR` (retryable). Amounts are always decimal or wei *strings*, never JSON numbers.

## Development

Requires [Bun](https://bun.sh) 1.4.5.

```sh
bun install
bun run dev -- balance vitalik.eth   # run from source; `bun run dev` alone opens the UI
bun test
bun run typecheck
bun run build                        # dist/ethnym for this machine
bun run build:all                    # every release target + dist/SHA256SUMS
bun run build:native                 # macOS: ETHnym.app, the Touch ID helper, for running from source
```

Dev builds (`bun run dev`, and `dist/ethnym` from `bun run build`) keep their data in `~/.ethnym-dev`, not `~/.ethnym`. An installed ethnym and the one you're working on never share wallets, the agent or the Touch ID helper, and a dev build can't upgrade the installed one's database past what it knows. Dev builds don't update themselves either. Only `bun run build:all`, which the release workflow runs, makes release builds. `ETHNYM_HOME` overrides both: `ETHNYM_HOME=~/.ethnym dist/ethnym …` runs a dev build on the real data, on purpose.

### Layout

```
src/
  index.ts         entry: UI when run bare in a terminal, CLI otherwise
  cli.ts           the incur CLI; mounts the command groups in commands/
  commands/        incur commands (args, options, output schemas)
  lib/             wallet logic shared by the CLI and the UI; store.ts is the SQLite database
  lib/clear-signing.ts   clear signing over @ethereum-sourcify/clear-signing (patched in patches/ to decode strictly)
  data/            bundled lists: tokens, NFTs, and the clear-signing registry snapshot (scripts/clear-signing-registry.ts <commit> updates it)
  lib/safe/        Safe accounts over RPC: deployments, setup and address prediction, Safe transactions, reading a Safe, on-chain approvals (proposals.ts)
  types/           wallet record types, shared with the web wallet
  menu/            menu mode (@clack/prompts): one question at a time
  tui/             Ink app: App.tsx (shell and keys), state.tsx, pages.ts, panels/, components/ (Form, ScrollList…)
native/macos/      touchid.swift (Secure Enclave and Touch ID) and the icon for ETHnym.app, the Touch ID helper
scripts/build.ts   compiles the standalone executables (and, on macOS, embeds ETHnym.app)
scripts/build-native.ts   builds ETHnym.app: a universal executable, the icon, Info.plist, signed
scripts/npm-packages.ts   lays out the npm packages from the release binaries
npm/ethnym.js      @ethnym/cli's launcher: runs the installed platform package's binary
install/           cli.sh and cli.ps1, served at install.ethnym.com by GitHub Pages (pages.yml, from main)
test/              bun test; RPC calls go to a local mock, never the network
```

## Releases

Only tags release anything: pushing to `develop` or `main` doesn't. Work happens on `develop`; `main` gets it for a release.

**A release:** with `version` in `package.json` at the new version, bring `main` up to `develop` and tag it:

```sh
git switch main && git merge --ff-only develop && git push origin main
git tag -s v0.1.0 -m "ethnym v0.1.0" && git push origin v0.1.0
```

The release workflow then:

1. Builds all targets on macOS, and attests each binary's build provenance.
2. Runs each binary on its own OS after checking it against `SHA256SUMS`.
3. Opens a **draft** GitHub release with the binaries and checksums. Publish the draft by hand.
4. Stages the npm packages from the same binaries (the `npm` job, in the `npm` environment): `@ethnym/cli-<platform>-<arch>` for each one, then `@ethnym/cli`, which depends on all of them optionally and runs the one npm installed (`npm/ethnym.js`). Approve them on npm (below).

**A beta:** tag a commit on `develop` `v<version>-beta.<n>`, with `<n>` counting up from 1. The workflow does the same, without the GitHub release: `@ethnym/cli-beta` at that version (`ethnym --version` says so too: `build.ts` stamps `ETHNYM_VERSION` in), on prerelease versions of the same platform packages, under their `beta` dist-tag so `@ethnym/cli` never picks them up.

```sh
git tag -s v0.2.0-beta.1 -m "ethnym v0.2.0-beta.1" && git push origin v0.2.0-beta.1
```

The workflow refuses any other tag: a release tag must be `package.json`'s version on a commit in `main`, and a beta's must start with it, on a commit in `develop`. After a release, bump `version` on `develop` (to `0.2.0`, say), so the betas lead to the next one.

`bun run build:all && bun run npm:packages` lays the packages out in `dist/npm` locally (`--beta 0.2.0-beta.1` for a beta).

### Approving on npm

The workflow **stages** each version on npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers): npm trusts this repository's `release.yml` in the `npm` environment, so there's no token to leak. It may only stage, so nothing reaches npm until a maintainer approves it with 2FA (npm 11.15 or later):

```sh
npm stage list            # what's waiting, with ids
npm stage download <id>   # the tarball, to look inside first
npm stage approve <id>    # publish it (asks for 2FA); or Approve on npmjs.com
npm stage reject <id>     # a beta you don't want
```

Approve the platform packages before the package that depends on them (`@ethnym/cli` or `@ethnym/cli-beta`).

### Checking provenance

- **npm:** each version's page on npmjs.com shows its provenance: built and signed on GitHub Actions, with links to the commit, the workflow run and the public Sigstore log entry. In a project that depends on it, `npm audit signatures` checks the registry signatures and provenance of what's installed.
- **The binaries:** every release and beta binary has a [build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations). Check a downloaded one, or the one npm installed (the same bytes), with the GitHub CLI:
  ```sh
  gh attestation verify ethnym-darwin-arm64 --repo zxstimlabs/ethnym-cli-wallet
  gh attestation verify "$(npm root -g)/@ethnym/cli/node_modules/@ethnym/cli-darwin-arm64/bin/ethnym" --repo zxstimlabs/ethnym-cli-wallet
  ```

### Setting up npm, once

For the seven packages (and again for any new platform package), with npm 11.10 or later:

1. **Claim the names.** `npm trust` only works on packages that exist. The placeholders have no binary and sit under the `setup` dist-tag at `0.0.0-setup.0`, below any release.
   ```sh
   bun run npm:packages --placeholders
   npm login
   for dir in dist/npm-placeholders/*/; do npm publish "$dir" --tag setup; done
   ```
2. **Trust the workflow to stage, and nothing else:**
   ```sh
   for pkg in @ethnym/cli @ethnym/cli-beta @ethnym/cli-darwin-arm64 @ethnym/cli-darwin-x64 @ethnym/cli-linux-arm64 @ethnym/cli-linux-x64 @ethnym/cli-win32-x64; do
     npm trust github "$pkg" --repo zxstimlabs/ethnym-cli-wallet --file release.yml --env npm --allow-stage-publish --yes
   done
   ```
3. **Lock publishing down:** on npmjs.com, in each package's settings, require two-factor authentication and disallow tokens.

### Binaries

| File | Platform |
|---|---|
| `ethnym-darwin-arm64` | macOS, Apple Silicon |
| `ethnym-darwin-x64` | macOS, Intel |
| `ethnym-linux-arm64` | Linux, arm64 (glibc) |
| `ethnym-linux-x64` | Linux, x64 (glibc) |
| `ethnym-windows-x64.exe` | Windows, x64 |

### Build choices

- **No config from the working directory.** Executables don't autoload `.env` or `bunfig.toml`.
- **ethnym's own updater.** incur's is off: it would poll npm and run `npm i -g` under package.json's name. `ethnym update` checks a release the way the installer does.
- **No React DevTools.** Ink's devtools module is swapped for an empty one at build time, so `DEV=true` can't load `react-devtools-core` from a local `node_modules`.
- **Wide x64 support.** x64 builds use Bun's baseline runtime, which runs on CPUs without AVX2.
- **macOS signatures.** macOS executables are ad-hoc signed. Before wide distribution, switch to Developer ID signing and notarization, and sign the Windows build, or Gatekeeper and SmartScreen will warn.
