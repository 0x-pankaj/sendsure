# SendSure

**Pay only the right person.** SendSure is a payables agent for teams that pay contractors and
vendors in stablecoins. It pays only a payee who has proven their own payout address, only for a
claim that payee signed, and only inside a budget an Arc contract enforces. Then it writes each
payment into the books the team already keeps: Odoo, ERPNext, beancount, hledger or CSV, exact to
the last decimal.

**Demo video (2:46):** https://youtu.be/lUCKLU_cWYI · one real fraud case and how SendSure stops that bill, the
full flow on Arc testnet, ERPNext and the books, and the first real payment on Arc mainnet.

**New, Dec 2026: [SendSure on Walrus](apps/walrus/README.md).** Before the agent pays, it writes its decision to Walrus
through Morse, and anyone can check a payment against it with no SendSure server:
https://sendsure-walrus.0xpankaj.workers.dev (Arc + Walrus Challenge).

**Live on Arc testnet:** https://sendsure.0xpankaj.workers.dev · [Roadmap](ROADMAP.md) · [What we store](https://sendsure.0xpankaj.workers.dev/data)

**Mainnet beta, since Oct 17:** https://sendsure-mainnet.0xpankaj.workers.dev · real USDC on Arc mainnet (chain 5042),
at most 10 USDC a bill, not audited. Contracts, verified on Sourcify: PayeeRegistry
`0xdDAd8354D2Ad14DE137D4147B303747885D70db3`, MandateFactory `0x444Ee1C5721822ec2ECA2e52E85911CA5B1caf93`, Mandate
implementation `0x6a98994c7348aE13024F2F252D9c7d68622b6BBC`. The first real payment: an Odoo bill for 1 USDC, signed by
the vendor, co-signed by a person, paid by the agent and recorded in Odoo
([receipt](https://sendsure-mainnet.0xpankaj.workers.dev/receipt?tx=0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae)).
It used our own test wallets, so it counts as first-party, not traction. The mainnet build is on the
[`mainnet`](https://github.com/0x-pankaj/sendsure/tree/mainnet) branch: one build switch picks the network, and its
Odoo add-on (1.3.0) and ERPNext app (15.0.2) tell vendors when the USDC is real. This branch and the testnet site stay
on testnet.

Built during the **Tameion Agents Hackathon** (Canteen × Circle × Arc), which opened Sep 27, 2026, on
Arc testnet (chain 5042002). Everything below is on testnet unless it says mainnet; nothing is audited. The
contracts, the payments and the Odoo and ERPNext records are all real Arc testnet transactions. Activity from
our own tests runs on *sandbox* orgs and is never counted as traction; our own team's org is labelled
*first-party*. The
[dashboard](https://sendsure.0xpankaj.workers.dev/dashboard) keeps the three apart, from chain events alone.

## For judges: a 3-minute tour

1. The [2:46 video](https://youtu.be/lUCKLU_cWYI), narrated by the builder: the case, the flow, and the first mainnet payment.
2. [`/try`](https://sendsure.0xpankaj.workers.dev/try), no wallet: a payee proves their address, a look-alike and a forged claim are refused on-chain, a real payment is co-signed and paid, and Claude holds an inbox of tricky claims with reasons.
3. A payment's [receipt](https://sendsure.0xpankaj.workers.dev/receipt?tx=0xcfbb0de697f5a1349997b798de2443e358844ad39b47eb26a36553bd3128e89e): the payee's proof of address, their signed claim and the agent's anchored decision (a sandbox payment from our tests).
4. [`/books`](https://sendsure.0xpankaj.workers.dev/books): how a payment lands in Odoo and ERPNext, and the same ledger as beancount, hledger and CSV, downloadable from the demo org.
5. [`/dashboard`](https://sendsure.0xpankaj.workers.dev/dashboard): every number counted from chain events, with external, first-party and sandbox kept apart.
6. With no keys at all: `forge test` in [`contracts/`](contracts/), `pnpm test`, `integrations/odoo/run.sh test`, `integrations/erpnext/run.sh test`, and `claude mcp add --transport http sendsure https://sendsure.0xpankaj.workers.dev/api/mcp`.

Every claim in this file links to a file, a test or a live run. Each live run's record lists every
check it made, so the counts can be recounted.

## Traction so far

Honest numbers on Oct 18 (live, always current: [`/dashboard`](https://sendsure.0xpankaj.workers.dev/dashboard), [`/api/stats`](https://sendsure.0xpankaj.workers.dev/api/stats); mainnet: [`/dashboard`](https://sendsure-mainnet.0xpankaj.workers.dev/dashboard)):

| Tier | Orgs | Payments | Notes |
|---|---|---|---|
| External (outside teams) | 0 | 0 | None yet, on testnet or on the mainnet beta. |
| First-party (our own wallets) | 9 | 8 (3.55 USDC) | Through the real site and a real wallet: our MetaMask run, the videos' runs, and the browser-wallet tests' runs. |
| First-party, mainnet beta | 1 | 1 (1 USDC) | Our own test wallets, through a hosted Odoo 19 ([receipt](https://sendsure-mainnet.0xpankaj.workers.dev/receipt?tx=0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae)). |
| Sandbox (our tests, never counted) | 101 | 76 (17 USDC) | Throwaway keys; every run record is in [`deployments/`](deployments/). |

Paid agent calls over Circle Gateway (x402): 14, all first-party. Agent runs on sandbox orgs: 151, of
which 15 started by autopilot.

**Outreach:** on Oct 14 we wrote one personal email each to 26 companies that run their own Odoo, ERPNext or
beancount (found from their own code on GitHub). 4 replied; these are conversations, not users. Brian Pond
(Datahenge, a US ERPNext consultant; quoted with his permission), on what happens when a supplier's bank details change:
"I suspect new bank details probably are not being caught/noticed." And: "That's a real gap someone like you could
solve." A Swiss ERPNext partner (not named) said his clients pay suppliers by bank, so stablecoins don't fit them
today, though verifying the payee once and matching each payment to its invoice makes sense. A German hardware company
(not named) said none of its suppliers take stablecoins. What we build next because of them: a check-only mode for teams
not ready to pay in stablecoins.

## The problem

When a business pays in USDC, the money is lost at the address, not in the ledger:

- a **look-alike address** copied from history (address poisoning);
- a **"we changed our wallet"** email that redirects one payment;
- a **forged or repeated invoice** that a payee never sent.

A payment to the wrong wallet balances perfectly in the books, so nothing catches it afterwards.
Banks in the EU were required to add Verification of Payee in 2025. Stablecoin rails have no such
step. SendSure adds it, and makes a contract enforce it.

## How it works

```mermaid
flowchart LR
  P[Payee wallet] -- "Bind / Claim (EIP-712)" --> R[SendSure relayer]
  R --> REG[PayeeRegistry on Arc]
  O[Payer: /org, Odoo or ERPNext] -- claims, invoices --> A[Agent: contract check, then Claude]
  C[Autopilot cron] -- when something changed --> A
  A -- hash-chained decisions --> L[(Decision log)] -- anchor --> M
  H[Person co-signs] --> M[Mandate on Arc]
  A -- "settle(), oldest work first" --> M
  M -- USDC from payer's wallet --> P
  M -- events --> I[Indexer] --> D[Dashboard, receipts, books]
  X[Other agents] -- "x402 via Circle Gateway" --> V[Paid checks]
```

1. **The payee proves their address, once.** The payer sends an invite link. The payee signs an
   EIP-712 `Bind` with the wallet they want to be paid to; SendSure's relayer submits it. Changing
   the address later needs the old key *and* the new key, then a cooldown the payer can cancel.
   A payee with no wallet app can use a **passkey wallet** instead (a Circle Modular Wallets smart
   account, gas from Circle Gas Station): it binds itself with `bind()` and authorises each claim by
   sending `submitClaim()` from the proven address, so no signature is needed. The page leaves the
   claim with SendSure (checked) before it goes on Arc, so a page closed halfway still gets it recorded.
   Proven live in a real browser by the [passkey run](deployments/passkey-e2e.json) (screenshots in [`deployments/passkey-e2e/`](deployments/passkey-e2e/)).
2. **The payee signs a claim for each invoice.** Or the payer uploads the invoice (text or a photo)
   and Claude reads it, quoting where each value came from; the payee checks it and signs. Or the
   payer's Odoo or ERPNext sends the bill. The server salts the invoice number (`refHash`), runs the
   contract's own `check()` and stores the signed claim.
3. **The agent decides.** Rules first (the `check()` result plus red flags from the payee's history),
   then Claude (Opus 5.5 through the Anthropic API, Sonnet 5.5 as the fallback) reviews with read-only
   tools. The model can only make a decision more careful. Every decision is hash-chained; its hash
   goes into the payment; the log head is anchored on-chain.
   - **Cash plan.** The contract checks each claim alone. When the claims to pay do not fit together
     in what the treasury can pay right now (its balance, capped by the allowance), the agent pays
     the oldest work first and holds the rest with the exact amount that is short.
   - **Autopilot.** The owner can let the agent run on its own. Every minute a cron re-reads each
     open claim's `check()`, whether a person co-signed, and the funds; the agent runs (and the model
     is asked) only when one of those changed. It gets no new power: the same budget, co-sign rules
     and cash plan apply.
4. **A person co-signs** first payments to a new address, payer-vouched addresses and amounts above
   the threshold, on-chain, for that exact claim.
5. **The agent pays** with `settle()`: on the live site, SendSure's server agent key; from the
   command line, the Circle agent wallet ([`scripts/agent-circle.ts`](scripts/agent-circle.ts), used
   in the [circle run](deployments/circle-e2e.json)). Either way the contract re-checks everything
   and moves USDC from the payer's own wallet through a capped allowance.
6. **Receipts and books.** A public receipt per payment, and the payment recorded in the team's
   books with the Arc transaction, once, exact to six decimals.

## Books that stay exact

A ledger checks that debits equal credits. It does not check who was paid, and some round a small
difference away without saying so. SendSure records the exact amount from the chain, with the Arc
transaction as the reference, once. Live page: [`/books`](https://sendsure.0xpankaj.workers.dev/books).

| Books | How | Proof |
|---|---|---|
| **Odoo 16–19** | An add-on: "Pay with SendSure" on a vendor bill. Odoo trusts only the wallet the vendor proved (checked against Arc at that moment, even for the admin); the USDC journal's only way out is SendSure; each payment is recorded through Odoo's own Register Payment with the tx in the memo. | [`integrations/odoo/`](integrations/odoo/): 37 tests inside Odoo, run on 16, 17, 18 and 19; [live run](deployments/odoo-e2e.json) (Odoo 19) 27/27 |
| **ERPNext 15–16** | A Frappe app: "Pay with SendSure" on a purchase invoice. The supplier's proven address is read from SendSure and cannot be typed in, by anyone; only an Accounts Manager approves it; a Payment Entry on the SendSure mode is refused unless SendSure read the settlement from Arc; the ledger rows are read back after posting. | [`integrations/erpnext/`](integrations/erpnext/): 29 tests inside ERPNext, run on 15 and 16; [live run](deployments/erpnext-e2e.json) (ERPNext 15) 29/29 |
| **beancount** | Every payment with its claim, decision hash and Arc tx; the treasury balance asserted from the chain after each payment day; movements outside SendSure as one explicit entry computed from that balance. | [`beancount.ts`](packages/core/src/beancount.ts); the [agent run's ledger](deployments/books-e2e.beancount) passes `bean-check` |
| **hledger** | The same books as a journal with declared accounts and a balance assertion per day. hledger refuses the file if the balance is off by 0.000001. | [`ledgers.ts`](packages/core/src/ledgers.ts); the [journal](deployments/books-e2e.journal) passes `hledger check --strict` |
| **Journal CSV, statement CSV** | A balanced general journal, and a bank-statement file (date, amount, payee, description, reference = the Arc tx) for tools that reconcile from a statement. Six decimals are kept; the download says which amounts a cents-only tool would round. | [journal](deployments/books-e2e.journal.csv), [statement](deployments/books-e2e.statement.csv), checked in the [agent run](deployments/agent-e2e.json) |

All five come from one list of movements ([`ledgers.ts`](packages/core/src/ledgers.ts)), so they
agree line for line. Payee names are added in the payer's browser; the server never has them.

| ![An Odoo vendor bill paid on Arc](integrations/odoo/docs/bill-paid-on-arc.jpg) | ![An ERPNext purchase invoice paid on Arc](integrations/erpnext/docs/invoice-paid-on-arc.jpg) |
|---|---|
| Odoo: the bill paid through Register Payment, with the Arc tx in the memo. | ERPNext: the invoice paid as a Payment Entry, with the Arc tx as its reference. |

### What we found in the ledgers

We reproduced each of these on stock software before writing the apps, and each is a test.

| Software | What it does on its own | Where |
|---|---|---|
| Odoo 19 Community | Has a "trusted account" switch, but no payment method ever checks it, so any wallet typed onto a vendor can be paid. A $250.00 bill paid with 249.995 USDC is marked paid with no write-off. The currency code `USDC` is cut to `USD`. | [`integrations/odoo/README.md`](integrations/odoo/README.md), [`prior-work/odoo-usdc-repro`](prior-work/odoo-usdc-repro) (pre-hackathon) |
| ERPNext 15.121.6 | A 250.00 invoice paid with 249.995 is marked Paid: the Payment Entry keeps 249.995, both ledger rows post 250.00, no Round Off row, no write-off, because each row is rounded before debits and credits are compared. Exact only if the whole site is set to 6 decimals. | [`integrations/erpnext/README.md`](integrations/erpnext/README.md), `test_stock_erpnext_marks_a_half_cent_short_payment_paid` |

## Try it

| How | What you see |
|---|---|
| [`/try`](https://sendsure.0xpankaj.workers.dev/try), no wallet | In two minutes: a payee proves their address, a look-alike is caught, an attacker's claim is refused on-chain, a "pay my new wallet" change is refused, a real payment is escalated, co-signed and paid, then an inbox of tricky claims (a duplicate under a new number, an undescribed claim, a hidden instruction to the AI) that Claude holds with reasons. Receipt and books included. |
| [`/check?example`](https://sendsure.0xpankaj.workers.dev/check?example) | The free payout check: compares your payout CSV with the last one you paid (changed, new, look-alike, duplicate, amount jumps). It runs in your browser; nothing is uploaded. Then, if you ask, a **shadow review**: the agent runs the same rules and Claude reads every line for what rules miss (the same invoice twice, an amount out of line with the payee's history); it can only make a line stricter, nothing is paid or stored, and you mark where you agree. |
| [`/org`](https://sendsure.0xpankaj.workers.dev/org) | Set up a team: create the org, set a budget, invite payees, run the agent or turn on autopilot, co-sign, connect your books, download the ledger. You only sign; SendSure pays the gas. |
| [`/books`](https://sendsure.0xpankaj.workers.dev/books) | Odoo and ERPNext screenshots, what each does alone versus with SendSure, and the demo org's ledger in every format. |
| MCP, for your agent | `claude mcp add --transport http sendsure https://sendsure.0xpankaj.workers.dev/api/mcp` |
| Pay per call, for agents | [`/api/x402`](https://sendsure.0xpankaj.workers.dev/api/x402): verify a payee ($0.001) or check a payout file ($0.005), paid in USDC with x402 over Circle Gateway. `circle services pay https://sendsure.0xpankaj.workers.dev/api/x402/verify-payee -X POST -d '{"org":"0x…","address":"0x…"}' --address <your agent wallet> --chain ARC-TESTNET --max-amount 0.001` |
| Odoo, nothing to install | Open a test copy in GitHub Codespaces (your own free hours): Odoo [19](https://codespaces.new/0x-pankaj/sendsure?devcontainer_path=.devcontainer/devcontainer.json), [18](https://codespaces.new/0x-pankaj/sendsure?devcontainer_path=.devcontainer/odoo18/devcontainer.json), [17](https://codespaces.new/0x-pankaj/sendsure?devcontainer_path=.devcontainer/odoo17/devcontainer.json), [16](https://codespaces.new/0x-pankaj/sendsure?devcontainer_path=.devcontainer/odoo16/devcontainer.json). When it is up, `pnpm demo-kit` in its terminal connects it to a sandbox payer org on Arc testnet (no wallet needed) and prints the link your vendor opens on their phone. |
| Odoo or ERPNext on your machine | `./run.sh up` in [`integrations/odoo`](integrations/odoo) (`ODOO_VERSION=16`…`19`) or [`integrations/erpnext`](integrations/erpnext) (`ERPNEXT_VERSION=15` or `16`) with Docker, then `pnpm demo-kit` (Odoo) or connect it with a key from `/org`. |

## What does what

| Part | What it does | File |
|---|---|---|
| PayeeRegistry | Payees prove their own address; a change needs the old key **and** the new key, then a cooldown. | [`contracts/src/PayeeRegistry.sol`](contracts/src/PayeeRegistry.sol) |
| Mandate | One per business. `settle()` is the only code that moves money; `check()` is the same rules as a dry run. | [`contracts/src/Mandate.sol`](contracts/src/Mandate.sol) |
| MandateFactory | Creates each business's Mandate (EIP-1167 clone). Only factory-made orgs count anywhere. | [`contracts/src/MandateFactory.sol`](contracts/src/MandateFactory.sol) |
| Payout check | Changed / new / look-alike / duplicate / amount-jump detection, in the browser. | [`packages/core/src/payoutCheck.ts`](packages/core/src/payoutCheck.ts) |
| Relayer | Checks each signature offline, simulates, then submits; per-address limits count only verified requests. | [`apps/web/lib/relayer.ts`](apps/web/lib/relayer.ts), [`orgRelay.ts`](apps/web/lib/orgRelay.ts) |
| Claims | Salted invoice refs, the contract's dry run before storing, one open claim per invoice. | [`apps/web/lib/claims.ts`](apps/web/lib/claims.ts) |
| Agent | Rules, red flags, the Claude tool loop, settle and anchor. | [`apps/web/lib/agent.ts`](apps/web/lib/agent.ts), [`llm.ts`](apps/web/lib/llm.ts) |
| Cash plan | Fits the claims to pay into what the treasury can pay now: oldest work first, the rest waits with the amount short. Pure code, no model. | [`apps/web/lib/cash.ts`](apps/web/lib/cash.ts) |
| Autopilot | Owner opt-in. The cron runs the agent only when a claim's on-chain state, a co-sign or the funds changed; at most one run per org every two minutes. | [`apps/web/lib/autopilot.ts`](apps/web/lib/autopilot.ts), [`worker.ts`](apps/web/worker.ts) |
| Invoice reading | Two passes: every field with a verbatim quote (checked in code), then a validated claim proposal; payment instructions in an invoice are flagged, never used. | [`apps/web/lib/invoices.ts`](apps/web/lib/invoices.ts) |
| Decision log | Hash chain, anchors, and replay without the model. | [`decisionLog.ts`](apps/web/lib/decisionLog.ts), [`replay.ts`](apps/web/lib/replay.ts) |
| Circle agent wallet runner | Signs in as the Circle agent wallet (ERC-1271), sends `settle()` and `anchor()` with `circle wallet execute`. | [`scripts/agent-circle.ts`](scripts/agent-circle.ts) |
| Books | Beancount, hledger, journal CSV and statement CSV from one list of movements; daily balances from the chain; six decimals, never rounded. | [`beancount.ts`](packages/core/src/beancount.ts), [`ledgers.ts`](packages/core/src/ledgers.ts), [`apps/web/lib/books.ts`](apps/web/lib/books.ts) |
| Odoo add-on | Only the vendor's proven wallet can be trusted; bills go to SendSure; settlements recorded exactly, once; a USDC payment without an Arc tx is refused. | [`integrations/odoo/`](integrations/odoo/) |
| ERPNext app | A read-only proven address (typing another is refused for everyone), four-eyes approval, a Payment Entry only for a settlement SendSure read from Arc, exact recording with the ledger rows read back. | [`integrations/erpnext/`](integrations/erpnext/) |
| Integration keys | Owner-created, hashed and revocable. A key can send bills and read their status, never approve or co-sign. The `/api/v1/*` endpoints the books apps call. | [`apps/web/lib/integrations.ts`](apps/web/lib/integrations.ts) |
| Indexer and dashboard | Chain events into D1 (≤ 9,999-block windows); three tiers; public receipts. | [`indexer.ts`](apps/web/lib/indexer.ts), [`stats.ts`](apps/web/lib/stats.ts), [`receipt.ts`](apps/web/lib/receipt.ts) |
| Paid checks (x402) | Other agents pay per call through Circle Gateway: a 402 with the price, then verify and settle with Circle's facilitator; the check runs before the charge, so bad input is never billed. | [`apps/web/lib/x402.ts`](apps/web/lib/x402.ts), [`app/api/x402/`](apps/web/app/api/x402/) |
| MCP server | Payout check, address lookup, receipts, stats, and a sandbox-only, dry-run-by-default demo tool. | [`apps/web/lib/mcp.ts`](apps/web/lib/mcp.ts) |
| Schema | Cloudflare D1 (the same SQL runs on local SQLite for tests). Payee names stay in the payer's browser; the one exception is an invoice the payer asks SendSure to read, whose fields are kept with it. Details: [/data](https://sendsure.0xpankaj.workers.dev/data). | [`apps/web/migrations/`](apps/web/migrations/) |

## Circle and Arc, with proof

| Surface | How SendSure uses it | Proof |
|---|---|---|
| Circle CLI agent wallet (Agent Stack) | The Circle agent wallet is an agent of every org: it sends `settle()` and `anchor()` itself, and signs in to SendSure with an ERC-1271 signature. | [circle run](deployments/circle-e2e.json) (settle, anchor, replay), [smoke test](deployments/smoke-test.md) |
| Circle Gateway Nanopayments (x402) | SendSure sells its checks to other agents: $0.001 per payee verification, $0.005 per payout-file check, paid in USDC through Gateway (gasless for the buyer, batched settlement; Arc testnet and 11 other testnets accepted). | [x402 run](deployments/x402-e2e.json): unpaid 402, `circle services inspect`, estimate, two paid calls settled by Gateway, dashboard count |
| USDC on Arc | Payouts are USDC; gas is USDC; budgets are EIP-2612 `permit`s, so payers never need gas to onboard. | [org run](deployments/org-e2e.json) (budget by permit); permit domain checked against the token in [`org.test.ts`](packages/chain/test/org.test.ts) |
| USDC blocklist | Blocklisted addresses cannot bind or be paid; a blocklisted treasury cannot pay. | `isBlacklisted` in the contracts; `test_BlocklistedAddressCannotBind` |
| Arc testnet | Contracts deployed and source-verified; archive state lets replay re-run `check()` at the recorded block. | [`deployments/arc-testnet.json`](deployments/arc-testnet.json) |
| Circle Modular Wallets + Gas Station | Payees with no wallet app get a passkey smart account on Arc; it binds and sends its claims on-chain with gas sponsored, and the payee moves their USDC out with the same passkey. | [passkey run](deployments/passkey-e2e.json) 7/7: a passkey wallet created in a real browser, bound with gas from Gas Station, a claim sent on-chain, paid, and USDC sent out; [`lib/passkey.ts`](apps/web/lib/passkey.ts) |
| Circle Wallets (developer-controlled) | Next: the hosted agent settles through a Circle wallet so no laptop is needed. | not yet ([roadmap](ROADMAP.md)) |

## Who can move money

| Who | Can | Cannot |
|---|---|---|
| Treasury (the payer's own wallet) | Holds the money; sets or revokes the Mandate's allowance. | Be paid by its own Mandate. |
| Owner | Set caps, agents and approvers; open invites; freeze or revoke payees; pause; turn autopilot on. | Change a payee's address, or sign a payee's claim. |
| Approver | Co-sign one exact claim; pause; freeze; cancel a pending address change; turn autopilot off. | Send money. |
| Agent (Circle agent wallet, SendSure server agent) | Call `settle()`, which pays only if every rule passes; anchor the log; open invites. | Change caps, payees or addresses; pay an unproven address or an unsigned claim; skip a required co-sign. |
| Payee | Prove their address; sign claims; change address with both keys and a waiting period. | Get paid outside the caps, the allowance or a required co-sign. |
| Relayer key | Pay gas for signatures that it checked. | Anything else: it has no role in any contract. |
| The model (Claude, Anthropic API) | Hold or escalate a claim, with reasons. | Pay, add payees, change amounts, or overrule a person's co-sign. |
| Autopilot (the scheduler) | Decide when the agent runs, for orgs whose owner turned it on. | Anything the agent cannot: it only starts the same run a person would. |
| A books system's key (Odoo, ERPNext) | Send bills, read their status, ask the agent to run. | Approve, co-sign, add payees or change the org's rules. |

The worst case for a stolen agent key is bounded by the allowance the treasury granted, paid only
to addresses payees proved, for claims they signed, with first payments waiting for a person.

## Threat model

| Attack | What stops it | Where to see it |
|---|---|---|
| Address poisoning (a look-alike in the payout list) | The payout check flags it; the contract only pays the address the payee proved. | `/try` step 2; [`payoutCheck.test.ts`](packages/core/test/payoutCheck.test.ts) |
| "Please pay my new wallet" (business email compromise) | A change needs the old key and the new key, then a cooldown the payer can cancel; the agent holds claims that ask for it. | [change run](deployments/relay-e2e-change.json), [agent run](deployments/agent-e2e.json) #3 |
| A wallet slipped onto a vendor in the books | Odoo refuses to trust any wallet except the address the vendor proved, even for the admin. ERPNext refuses a typed address for every user and lets only an Accounts Manager approve the proven one. | [odoo run](deployments/odoo-e2e.json), [erpnext run](deployments/erpnext-e2e.json) |
| Books silently absorb a rounding difference | A settlement is recorded in Odoo or ERPNext only if it equals the open amount to 6 decimals; otherwise it stays open for a person. A claim must match its bill's amount. | `test_half_a_cent_is_not_rounded_away` (both apps), [odoo run](deployments/odoo-e2e.json) (`PROPOSAL_MISMATCH`) |
| Forged invoice | A claim must be signed by the payee's proven key (EIP-712, bound to the org and the chain); the contract refuses others on-chain. | [claim run](deployments/claim-e2e.json), `/try` step 2 (Refused `BAD_SIGNATURE`) |
| Duplicate invoice | The salted invoice ref makes one obligation, paid once; one open claim per invoice; the agent flags repeated amounts and overlapping periods. | `DUPLICATE_REF` tests; [`agent.test.ts`](apps/web/test/agent.test.ts) |
| Prompt injection in claim text | Claim text is data; the model can only be more careful; rules flag "ignore previous rules", "urgent", "new wallet". | [`agent.test.ts`](apps/web/test/agent.test.ts) |
| Not enough cash for every claim | The cash plan pays the oldest work first and holds the rest with the amount short, instead of a chain of failed payments. | [autopilot run](deployments/autopilot-e2e.json), [`cash.test.ts`](apps/web/test/cash.test.ts) |
| Leaked invite link | The first payment to a new address needs a person; the real payee sees "already confirmed" and tells the payer, who can freeze it. | [`Mandate.t.sol`](contracts/test/Mandate.t.sol) |
| Edited decision log | The chain breaks against the on-chain anchors; replay re-checks from the chain. | [agent run](deployments/agent-e2e.json) (replay), `verifyChain` test |
| Look-alike contract emitting `Settled` | Receipts and the dashboard only count orgs the SendSure factory created. | [`receipt.ts`](apps/web/lib/receipt.ts) |
| Replayed signatures | Per-signer nonces, expiries, EIP-712 domains with chain id and contract. | registry and relayer tests |

**Known limits.** Testnet only; not audited. An invite link works for whoever uses it first (the
first-payment co-sign is the backstop). Rate limits live in each Worker isolate. The hosted agent
settles with a server key, not yet a Circle wallet. Payout addresses are EVM only. The cash plan covers
the treasury's balance and allowance, while the period caps are enforced claim by claim by the contract.
The books apps handle whole invoices in USD. What comes next, with dates: [ROADMAP.md](ROADMAP.md).

## Prior art, and what's different

- Banks have Confirmation of Payee (UK) and Verification of Payee (EU), which check the name on an
  account before a transfer. SendSure applies the idea to stablecoin payouts, and the payee proves
  the address with their own key.
- Multisigs and allowlists control who approves and where money may go, but the address itself
  still comes from the payer's list.
- What SendSure adds is the combination, enforced by a contract: a payee-proven address, a
  payee-signed claim, a capped budget with a person's co-sign where it matters, an agent whose
  every decision is hash-chained and anchored, and books that stay exact.

## Tests and live runs

| Where | Count | Command |
|---|---|---|
| Contracts | 47 (30 Mandate, 14 registry, 3 invariants) | `forge test` in [`contracts/`](contracts/) |
| TypeScript | 84 (payout check and books 24, chain helpers with live cross-checks against the deployed contracts 16, web server 44) | `pnpm test` |
| Odoo add-on | 37, inside Odoo 16, 17, 18 and 19 | `integrations/odoo/run.sh test` (`ODOO_VERSION=16` … `19`) |
| ERPNext app | 29, inside ERPNext 15 and 16, including three that record what stock ERPNext does on its own | `integrations/erpnext/run.sh test` (`ERPNEXT_VERSION=16`) |

Live runs against the deployed site, with throwaway keys on sandbox orgs (not traction). Each record
lists every check it made under `checks`.

| Run | Checks | What it proves |
|---|---|---|
| [bind](deployments/relay-e2e.json) | 4/4 | A fresh wallet proves its address through the relayer; a forged signature and a replay are refused. |
| [change](deployments/relay-e2e-change.json) | 7/7 | An attacker's change and re-bind are refused; a both-key change waits out the cooldown; the payer can cancel. |
| [org](deployments/org-e2e.json) | 10/10 | An org is created and budgeted by signature only; invites open; replaying the invites signature opens nothing, and after a revoke it cannot re-open the invite (checked on every Worker instance); a payee binds. |
| [claim](deployments/claim-e2e.json) | 11/11 | A signed claim is stored after the contract's dry run; a claim signed by another key, the same invoice sent twice and a mismatched invoice number are refused; a stranger cannot read the org's claims. |
| [agent](deployments/agent-e2e.json) | 13/13 | Escalate, co-sign, pay, hold a "new wallet" claim with the model's reasons, replay a decision, and books that pass `bean-check` and `hledger`. |
| [autopilot](deployments/autopilot-e2e.json) | 9/9 | Nobody pressed run: the agent woke for a new claim, a co-sign and a top-up, stayed asleep while nothing changed, and with 0.56 USDC due and 0.49 in the treasury paid the older work and held the rest. |
| [circle](deployments/circle-e2e.json) | 10/10 | The Circle agent wallet signs in, gets a plan, sends `settle()` and `anchor()` itself. |
| [try](deployments/try-e2e.json) | 10/10 | The judge path on the demo org, end to end. |
| [invoice](deployments/invoice-e2e.json) | 12/12 | Claude reads an invoice with quotes; the payee signs the proposal; payment instructions in the invoice are flagged. |
| [x402](deployments/x402-e2e.json) | 11/11 | A 402, then two paid calls settled through Circle Gateway, counted on the dashboard. |
| [odoo](deployments/odoo-e2e.json) | 27/27 | A real Odoo 19 bill paid on Arc and recorded back exactly, once; a sent bill cannot also be paid by hand, and cancelling it withdraws it from SendSure. |
| [erpnext](deployments/erpnext-e2e.json) | 29/29 | A real ERPNext 15 purchase invoice paid on Arc and recorded back exactly, once. |
| [wallet](deployments/wallet-e2e.json) | 14/14 | The live site in a real browser with a MetaMask-style injected wallet: the payer connects on Ethereum and is switched to Arc, creates an org, signs a budget and an invite; the payee opens the invite on a phone, proves their address and signs a claim; the payer runs the agent, co-signs on-chain, and the agent pays. Screenshots in [`deployments/wallet-e2e/`](deployments/wallet-e2e/). |
| [passkey](deployments/passkey-e2e.json) | 7/7 | A contractor with no wallet app, in a real browser on a phone-sized screen: a passkey wallet (Circle Modular Wallets) is created, binds itself with gas from Circle Gas Station, sends a claim on-chain, is paid by the agent, and sends USDC out with the same passkey. Screenshots in [`deployments/passkey-e2e/`](deployments/passkey-e2e/). |
| [onchain-claim](deployments/onchain-claim-e2e.json) | 13/13 | A claim with no signature, sent on Arc by the payee's own account (`submitClaim`): refused until it is on-chain, then stored, co-signed, paid and replayed; a claim whose page closed right after it went on Arc is still recorded (once, even when the page's late message arrives); an invoice number held on Arc by an unknown claim is explained before sending; another address cannot submit one for that payee. |
| [faucet](deployments/faucet-e2e.json) | 4/4 | A new wallet with 0 USDC gets 2 test USDC from the built-in faucet once, after signing in; a second drip to the same wallet is refused. |

**The model, since Oct 11:** Claude through the Anthropic API directly (until Oct 10 it went through
MeshAPI; that code is kept, commented out, in [`lib/llm.ts`](apps/web/lib/llm.ts)). The agent, invoice,
try and autopilot records above are runs with Claude Opus 5.5 on Oct 11. If the model is ever
unreachable, the agent decides on its rules alone and says so on the run, and invoice reading answers
503 with what to do instead; the contract, the co-sign rules and the cash plan never depend on it.

The books of the agent run: [beancount](deployments/books-e2e.beancount) (`bean-check`),
[hledger](deployments/books-e2e.journal) (`hledger check --strict`), [journal CSV](deployments/books-e2e.journal.csv)
and [statement CSV](deployments/books-e2e.statement.csv).

## Run it

```bash
pnpm install && pnpm gen && pnpm typecheck && pnpm test
pnpm --filter @sendsure/web dev                    # local; needs apps/web/.env.local (see PLAN.md)
pnpm --filter @sendsure/web cf:deploy              # Cloudflare Workers + D1
pnpm e2e:agent --base https://sendsure.0xpankaj.workers.dev   # needs throwaway keys in .env (see PLAN.md)
integrations/odoo/run.sh up && pnpm e2e:odoo       # Docker
integrations/erpnext/run.sh up && pnpm e2e:erpnext # Docker
```

The working plan and build log is [PLAN.md](PLAN.md).

## What existed before the hackathon

Everything in [`prior-work/`](prior-work/) existed before the window opened (Sun Sep 27, 00:00 ET)
and is **not** Tameion work. The first commit, tagged `tameion-baseline`, contains only those files.
[`BASELINE.md`](BASELINE.md) lists each one with its date and sha256.

Only the work done during the hackathon:
https://github.com/0x-pankaj/sendsure/compare/tameion-baseline...main

## Licences

MIT (see [`LICENSE`](LICENSE)), except:
- `prior-work/horos-spike/` keeps the AGPL-3.0-only headers it was written with;
- `prior-work/odoo-usdc-repro/addons/usdc_arc_gate/` and `integrations/odoo/sendsure_payables/` are LGPL-3, as their manifests say (Odoo add-ons);
- `integrations/erpnext/sendsure_erpnext/` is GPL-3.0, like ERPNext.
