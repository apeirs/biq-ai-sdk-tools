# biq-ai-sdk-tools

[Blockchain IQ](https://www.blockchainiq.co)'s Circle USDC/EURC data as [Vercel AI SDK](https://ai-sdk.dev) tools, paid per
call over [x402](https://x402.org) in USDC on Base (no account, no API key), plus one agent flow built on them:
the **counterparty guard**.

Agents that pay and get paid in USDC have a risk most of them never check: Circle can blacklist (freeze) any
address, and can pause or upgrade the token contract. USDC sent to a blacklisted address is stuck; a payment from
one can be frozen in your hands. The guard answers, before money moves: *is this counterparty frozen, and is the
token itself healthy?* It returns **PROCEED**, **CAUTION** or **HOLD** with dated, linkable evidence.

| Tool (`tool()` + zod schema) | What it gives the model | Blockchain IQ resource | Price |
|---|---|---|---|
| `counterpartyGuard` | PROCEED / CAUTION / HOLD for 1-25 addresses on Ethereum, Base or Arbitrum | `/stablecoins` + `/stablecoins/events` | $0.04 |
| `stablecoinSnapshot` | USDC/EURC supply, 1/7/30-day change, net issuance by minter class, paused flag, last upgrade, roles, blacklist size | `/stablecoins` | $0.02 |
| `stablecoinControlEvents` | Dated blacklistings, reversals, pauses, minter, role and upgrade events (90 days, 500/page) | `/stablecoins/events` | $0.02/page |
| `stablecoinHistory` | Daily supply, mints, burns and control events for one token-chain (1-365 days) | `/stablecoins/history` | $0.02 |

## Quickstart (about 5 minutes, $0.04)

Needs Node.js 20+ and git. The paid step needs a wallet holding at least $0.04 of USDC on Base. It needs no ETH:
x402 payments are gasless EIP-3009 authorizations. Use a small, dedicated wallet.

```bash
git clone https://github.com/apeirs/biq-ai-sdk-tools
cd biq-ai-sdk-tools
npm ci

npm test                                           # 46 offline tests, no network, nothing paid
npm run guard -- --quote                           # free: reads the live prices, signs nothing

read -rs BIQ_PRIVATE_KEY && export BIQ_PRIVATE_KEY # paste your wallet's 0x private key (hidden, not in history)
npm run guard -- --chain base 0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e 0xdB0845207e61e132D3153358966B552284C194B5
```

The last command runs the `counterpartyGuard` tool's own `execute()` directly (no LLM, no AI key). It makes two paid
calls ($0.02 each), prints each settlement transaction to stderr, then the verdict. The first address is Blockchain
IQ's own payee; the second is one Circle blacklisted on Base on 2026-11-19, so the verdict is HOLD (exit code 11).
This is the verbatim output of that command from a fresh clone on 2026-12-01:

```
[x402] paid $0.02 USDC on Base for /stablecoins | tx 0xc2dc37adbd6a7aa5f0c87d4da2c519165009dbbdb369d9e6414e94887f45cadb | https://basescan.org/tx/0xc2dc37adbd6a7aa5f0c87d4da2c519165009dbbdb369d9e6414e94887f45cadb
[x402] paid $0.02 USDC on Base for /stablecoins/events | tx 0xbf6b860dab329a4f8f7cb5918f00eb24d8499770a214547f9af455ccf015941d | https://basescan.org/tx/0xbf6b860dab329a4f8f7cb5918f00eb24d8499770a214547f9af455ccf015941d
HOLD  USDC on base (0x833589fcd6edb6e08f4c7c32d4f71b54bda02913), data as of 2026-11-30, blacklist events 2026-09-02..2026-11-30
why:
  - 0xdB0845207e61e132D3153358966B552284C194B5 is blacklisted by Circle: USDC sent to or from it is frozen
addresses:
  CLEAR      0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e  not blacklisted on chain; no blacklist events in the window
  FROZEN     0xdB0845207e61e132D3153358966B552284C194B5  blacklisted by Circle (2026-11-19T14:48:16.000Z), still blacklisted on chain
             2026-11-19T14:48:16.000Z Blacklisted tx 0x707697a0dfaede67958f6fd5a71fd4f49037b0323840deef9bcb90a4bb37c742
context:
  supply $4.24B; 7d -$45.7M (-1.07%), 30d -$64.1M
  Circle blacklist: 524 addresses, +10/-0 in 30 days; 84 blacklistings since 2026-09-02
  last control event: MinterConfigured at 2026-11-30T02:30:02.000Z
paid: $0.02 tx 0xc2dc37adbd6a7aa5f0c87d4da2c519165009dbbdb369d9e6414e94887f45cadb, $0.02 tx 0xbf6b860dab329a4f8f7cb5918f00eb24d8499770a214547f9af455ccf015941d
```

Options: `--token EURC`, `--chain ethereum|arbitrum`, `--days 1-90` (blacklist history window), `--json` (the full
tool output, for scripts). Exit codes: `0` PROCEED, `10` CAUTION, `11` HOLD, `2` error before any payment,
`1` error after a payment settled (the tx is in the message). Each receipt is appended to `~/.biq-x402/receipts.jsonl`.

A key file works too: `BIQ_PRIVATE_KEY_FILE=~/biq.key` (a chmod 600 file holding the 0x key).

## How the guard decides

| Check | Source | Effect |
|---|---|---|
| Address blacklisted now | live `isBlacklisted()` read on Circle's contract (free) | HOLD |
| Address blacklisted in the window, with date and tx | `/stablecoins/events?type=blacklist` | history shown; HOLD if still frozen |
| Address blacklisted and later removed | events + live read | CAUTION (WAS_FROZEN) |
| Token paused | `/stablecoins` `paused` | HOLD |
| Data names a contract other than Circle's pinned one | `/stablecoins` `contract` | HOLD |
| Implementation upgraded in the last 30 days | `/stablecoins` `lastUpgradeAt` | CAUTION |
| Stale snapshot, open data gaps, incomplete event days, more than one page of events | both | CAUTION |
| Supply fell 10% or more in 7 days (redemption run) | `/stablecoins` `supplyChange.d7` | CAUTION |
| Live read unavailable (RPC down) | | judged from events only, and a clean address becomes CAUTION, not PROCEED |

The live contract read covers blacklistings older than the 90-day event window; the Blockchain IQ events give the
when and the transaction, which the contract cannot. RPCs can be set with `BIQ_RPC_BASE`, `BIQ_RPC_ETHEREUM`,
`BIQ_RPC_ARBITRUM`.

## With a model (optional)

The same four tools in a `ToolLoopAgent`. The CLI uses the [Vercel AI Gateway](https://vercel.com/ai-gateway), so any
gateway model works with one key:

```bash
export AI_GATEWAY_API_KEY=...                       # BIQ_MODEL defaults to anthropic/claude-haiku-4.5
npm run agent -- "We're about to accept 2,000 USDC on Base from 0xdB0845207e61e132D3153358966B552284C194B5. Safe?"
```

An agent run may spend at most `BIQ_AGENT_BUDGET_USD` (default $0.10) on top of the per-call and daily caps, and tool
calls run one at a time.

In your own code, with any AI SDK provider:

```ts
import { generateText, stepCountIs } from "ai";
import { createBiqTools } from "./src/index.js";

const { tools, payer } = createBiqTools({ budgetUsd: "0.10" }); // wallet from BIQ_PRIVATE_KEY(_FILE)
const { text } = await generateText({
  model: "anthropic/claude-haiku-4.5", // or openai("..."), anthropic("..."), ...
  tools,
  stopWhen: stepCountIs(5),
  prompt: "Has Circle frozen anything on Arbitrum USDC this month, and is the contract healthy?",
});
console.log(text, `spent ${payer.spentThisSession} atomic USDC`);
```

## Payment handling

All tools share one pinned payer ([`src/x402.ts`](src/x402.ts)). For each call it:

1. GETs the resource unpaid. 200 is returned as is (free). Any status other than 402 is an error and nothing is signed
   (a 400 passes the server's reason through; a 503 means the data was too old to sell).
2. Checks the 402 quote against local pins: x402 version 2; the quote's `resource.url` is exactly the URL requested
   (query order ignored); exactly one option on Base mainnet (`eip155:8453`); scheme `exact`; asset Circle USDC
   `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; payee Blockchain IQ's `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e`
   (from the [catalog](https://www.blockchainiq.co/api/x402/v1)'s `paymentRails`); EIP-712 domain "USD Coin" v2;
   EIP-3009 only (no Permit2 approvals); price at or under the per-call cap; timeout 1-600 s.
3. Checks spend: today's ledger total plus this price at or under the daily cap, the run budget if one is set, and the
   wallet's USDC balance (one free RPC read).
4. Signs **one** `transferWithAuthorization` for exactly that price with the maintained
   [`@x402/evm`](https://www.npmjs.com/package/@x402/evm) client, given only the validated option, then re-checks the
   signed authorization (from, to, value) before sending.
5. Sends it once. There are no payment retries. A 200 with `PAYMENT-RESPONSE` is paid: the tx hash is returned, logged
   to stderr and appended to the ledger. A non-200 says whether a payment settled (`charged`) and with which tx.

Paid calls in one process run one at a time, so concurrent tool calls cannot overshoot the caps.

| Variable | Default | |
|---|---|---|
| `BIQ_PRIVATE_KEY` / `BIQ_PRIVATE_KEY_FILE` | none | wallet; read only when a paid call needs it, used only to sign locally, never printed or sent |
| `BIQ_MAX_USD_PER_CALL` | `0.05` | refuse any quote above this (hard ceiling $1.00) |
| `BIQ_MAX_USD_PER_DAY` | `1.00` | refuse when today's ledger plus the price would pass this |
| `BIQ_LEDGER` | `~/.biq-x402/receipts.jsonl` | one JSON line per settled payment |
| `BIQ_AGENT_BUDGET_USD` | `0.10` | cap for one `npm run agent` run |

## Tests

`npm test` runs 46 [vitest](https://vitest.dev) tests offline (they also pass with the network namespace removed):
a real signature round-trip (EIP-712 recovery of the signed authorization against USDC's domain on Base), the
real Blockchain IQ 402 quote and responses as fixtures, every pin refusal (each asserting nothing was signed), daily
cap, run budget, concurrency, balance, missing and malformed keys (the key is never echoed), a rejected payment
(not charged, not retried), a settled payment with a failed response (charged, logged), 400/503/network errors, every
guard rule, and the tools inside an AI SDK `generateText` loop with a mock model. `npm run typecheck` runs `tsc`.

## Proof of paid calls

Every call below settled on Base (receipt status 1, one USDC `Transfer` of 20000 = $0.02 from
`0x00dC04a4DbB13C9fe3bf20c98f18fAcfd18Cdd2B` to Blockchain IQ's payee `0x617dA938…7C9e`), 2026-12-01:

| Run | `/stablecoins` | `/stablecoins/events` |
|---|---|---|
| Fresh clone, the Quickstart command above | [0xc2dc37ad…cadb](https://basescan.org/tx/0xc2dc37adbd6a7aa5f0c87d4da2c519165009dbbdb369d9e6414e94887f45cadb) | [0xbf6b860d…941d](https://basescan.org/tx/0xbf6b860dab329a4f8f7cb5918f00eb24d8499770a214547f9af455ccf015941d) |
| First run (`--json`, two clean addresses: PROCEED) | [0xfc7f2fe9…a4e5](https://basescan.org/tx/0xfc7f2fe9bf4cf22a9cf57fb3bfdf89a91fe9eb031cfc7f6fe09fafdd6b2da4e5) | [0x6f19ac5f…27ef](https://basescan.org/tx/0x6f19ac5fd8933ae211db5789618a7fb13c20bd489e3d6f8b9a3b544367ed27ef) |
| Capturing the test fixtures | [0x550ee8d0…a1ce](https://basescan.org/tx/0x550ee8d07ddfa1991fe3f647edf66715dc3452d6709f186019cbc63763aea1ce) | [0xf7a6f081…40de](https://basescan.org/tx/0xf7a6f08123b2d6650fa3371852ad784715115be3a63895be201916ee6c7940de) |

## Notes

- Blockchain IQ data is market data and analysis, not investment or compliance advice
  ([terms](https://www.blockchainiq.co/terms)). A PROCEED means no Circle freeze and no contract alarm, nothing more.
- Built with AI assistance by apeir for the Blockchain IQ Happy Holidays Build Contest (Vercel AI SDK slot).
- License: [MIT](LICENSE).
