# SendSure on Walrus

**Check any payment SendSure's agent made, without trusting SendSure.**

SendSure's AI agent pays vendors in USDC on Arc. Every decision it makes (the contract's rule check, what Claude
flagged, the final call) is a record in a hash-chained log, and the record's hash is the `decisionHash` the agent
passes to `Mandate.settle()` on Arc. Until now those records lived only in SendSure's database.

Now the agent writes each decision to **Walrus through Morse before it pays**, and anyone can check a payment
on Arc against it, in a browser, with no SendSure server:

**Video (1:15):** https://youtu.be/GIYPMwLuE0I

**Verifier:** https://sendsure-walrus.0xpankaj.workers.dev. Start with the Dec 6 payment
[`0xbb100ab0…`](https://sendsure-walrus.0xpankaj.workers.dev/?q=0xbb100ab0b037060124562aad48ab17aef0d8c1a844db677db3455183aca676df)
(0.3 USDC from a business Claude reviewed; on its next bill Claude caught "urgent payment to a new wallet"), then press **change one byte** on a card.

**On Arc mainnet and Walrus mainnet too (Dec 13).** SendSure's first real payment on Arc mainnet (1 USDC) is checked
against its decision record on **Walrus mainnet**, through Morse on Sui mainnet, with the same page:
[the "Arc mainnet" tab](https://sendsure-walrus.0xpankaj.workers.dev/?net=mainnet&q=0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae).
Details in [Arc mainnet and Walrus mainnet](#arc-mainnet-and-walrus-mainnet).

**Or don't trust our examples: make the agent pay yourself, in one click.** Open
https://sendsure.0xpankaj.workers.dev/try?walrus=1 (no wallet needed; it is the "Try it" link on the verifier). It
makes a payee prove an address and has the agent pay them 0.05 USDC on Arc testnet, about a minute in all, then
shows one button: **Check your payment on Walrus**. The check takes a few seconds, even on that demo business's
log of 140+ decisions (it reads Sui in batches and the records from seven aggregators side by side). Run on Dec 9
with three visitors at once and another flow competing for the same keys: all three paid and verified.

| | |
|---|---|
| Morse publication | `sendsure`, [`0x46c0…7c2c`](https://suiscan.xyz/testnet/object/0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c) on Sui testnet |
| Collection | `decisions`: **one entry per business** (named by its Mandate address on Arc), **one revision per decision**, so revision *i* is decision *i+1* |
| Writer | the agent's own Sui key, holding a revocable PublisherCap `0x7dbc…82ce` (the owner key keeps the OwnerCap) |
| Storage | Walrus testnet, 53 epochs, uploaded through a public publisher and read back before it is registered |

It is the public receipt page that [Morse Receipts](https://receipts.morsecms.xyz) lists as planned, built for agent
payments, and it uses the [Morse Agent Publisher](https://agentpublisher.morsecms.xyz) recipe as designed: the agent
has its own Sui key and a PublisherCap for one publication, and the owner can revoke it with one call.

## Arc mainnet and Walrus mainnet

| | |
|---|---|
| Payment | [`0x6122b62e…`](https://explorer.arc.io/tx/0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae) on **Arc mainnet**: 1 USDC, Oct 17, from SendSure's own business `0x279D…7B56` (first-party test wallets, not a customer) |
| Morse publication | `sendsure`, [`0x11fa…58e7`](https://suiscan.xyz/mainnet/object/0x11fa4f43bcf60c4f55a6cc597cdadcc315ed57cfb19efeeadd56e02d4df158e7) on **Sui mainnet**, collection `decisions`, entry 0 |
| Records | revision 0 = decision 1 (held for a co-sign), blob `gYuf1mgnqLsTpEaxuR4bWiNxWqeb3v12gZDLtINsCQ4` ([Sui tx](https://suiscan.xyz/mainnet/tx/kMhnwTjdqyJaapdQT3nzgyxpNEb5HXondXFD3tq64UL)); revision 1 = decision 2 (the payment), blob `JA7yuoRX7rPaMmIHRpklEMd5bFSuZScmHStkF6wMg8I` ([Sui tx](https://suiscan.xyz/mainnet/tx/2niqSHrcHvFMd2CkuRiqd4FKPGWkk7Rs65zPyoF2dhYQ)) |
| Writer | a new mainnet agent key `0xd67b…a93f` with its own PublisherCap `0x3b4e…f50d`; a separate owner key holds the OwnerCap and can revoke it |
| Storage | **Walrus mainnet**, 53 epochs (about two years), paid by the agent itself: 0.40 WAL per record, through the upload relay |

Check it: [the verifier's "Arc mainnet" tab](https://sendsure-walrus.0xpankaj.workers.dev/?net=mainnet&q=0x6122b62e987efe480740cba5d8ebfafd0e231a95ea8c03cf1770a875459c5bae),
or `SENDSURE_NETWORK=mainnet pnpm --filter @sendsure/walrus verify 0x6122b62e…`. The page reads Arc mainnet, Sui
mainnet and six Walrus mainnet aggregators from your browser; "change one byte" works there too.

What is and is not on mainnet, plainly:

- **These two records were written 56 days after the payment**, and the page says so ("written to Walrus 56 days
  after (backfilled)"). The hash check is the same: the payment on Arc mainnet has carried this record's hash since
  October, and the bytes now on Walrus hash to it.
- **The "record first, or no payment" rule runs on testnet today.** For mainnet it is built and tested but not
  switched on: the publisher Worker has a mainnet setup (`wrangler deploy --env mainnet`: only businesses on an
  allowlist, no timer, the agent pays its own WAL) and the gate for the mainnet app is on the branch
  [`mainnet-walrus`](https://github.com/0x-pankaj/sendsure/tree/mainnet-walrus). Putting it live means changing an
  app that handles real money, which we did not want to rush.
- **Sealed mode stays on testnet**: Seal has no open key servers on mainnet.

How it was done: one network setting (`SENDSURE_NETWORK=mainnet`, [`src/config.ts`](src/config.ts)),
[`scripts/setup-publication.ts`](scripts/setup-publication.ts) (publication, collection and the agent's cap) and
[`scripts/backfill.ts`](scripts/backfill.ts). On mainnet both print what they will spend and do nothing without
`--yes`. Everything was rehearsed first on testnet under a throwaway publication, including the two real mainnet
records and the agent-paid upload inside a Cloudflare Worker. Canteen covered the SUI; thank you.

## How a payment is checked

1. **Arc**: read the transaction's Mandate events. `Settled` carries the business (the Mandate address), the
   amount, the payee's proven address and the `decisionHash`.
2. **Sui**: find the business's entry in the Morse publication.
3. **Walrus**: download every revision and recompute each record's hash:
   `keccak256(abi.encode(prevHash, keccak256(recordBytes)))`. Each record names the hash before it, back to the
   genesis hash, so a missing, edited or reordered record breaks the chain.
4. **Match** ([`src/analyze.ts`](src/analyze.ts), a pure function): every payment, refusal and escalation on Arc must
   carry the hash of a linked revision (a payment with no record is reported, not skipped), and every log head the
   agent anchored on Arc after a run must be the hash of a linked revision, so a missing tail fails too.
   [`test/analyze.test.ts`](test/analyze.test.ts) feeds it a changed byte, swapped records, a missing tail, an orphan
   payment and a record from another business.
5. **When**: for each payment, the Sui checkpoint time of the revision against the Arc block time: "on Walrus 2 s
   before this payment", or "backfilled" for decisions made before Dec 4.

Arc events come from Arc's explorer (every log of the Mandate, paged) plus the RPC for the newest blocks, which the
explorer can lag on. Arc's public RPC no longer returns old transactions by hash, so a tx lookup falls back to the
explorer for the block.

## The rule this adds to the agent

**No Walrus receipt, no payment** ([`apps/web/lib/agent.ts`](../web/lib/agent.ts), [`apps/web/lib/walrus.ts`](../web/lib/walrus.ts)):
before the agent sends `settle()`, the decision behind that hash is on Walrus. If the write fails, nothing is paid
and the next run tries again. The money still moves only if the Arc contract's rules pass. Walrus makes the agent's
reasoning public and checkable; it does not decide. (Tested live on the paths where SendSure's own agent pays: a
manual run, autopilot and `/try`. The plan-only path, where another wallet such as the Circle agent wallet sends
`settle()` itself, is gated by the same code but has not been run live since the gate was added.)

**Where this rule lives, honestly:** in SendSure's agent, not in the Mandate on Arc. The Mandate can't see Walrus, so
any key the business authorized can still call `settle()` directly. What makes that visible is the verifier: a
payment whose decision hash is on no Walrus record is an **orphan**, and the business stops verifying.
[`scripts/walrus-orphan-demo.ts`](../../scripts/walrus-orphan-demo.ts) does it for real on a fresh sandbox business
([result](../../deployments/walrus-orphan-demo.json)): one normal decision on Walrus (verified), then the agent key
pays 0.1 USDC straight through the Mandate with a hash in no log, and the verifier answers **NOT verified: a payment
on Arc carries a hash that matches no decision on Walrus**. It's the "payment sent around SendSure" example on the
page.

Sandbox and first-party test businesses are published in the clear, because Walrus is public and a record carries
payout addresses, amounts and the model's reasoning. A real business can opt into **sealed mode** instead (below);
any other business is skipped and pays as before.

## Sealed mode: private records, checked by the auditors a business picks

[`src/sealed.ts`](src/sealed.ts). A business that opts in (owner key: [`scripts/sealed-business.ts`](scripts/sealed-business.ts)
`<org> --auditor <sui address>`) gets its decisions written to Walrus **encrypted with Seal**, one Morse **recipient
file** per decision, readable only by the auditors listed for it:

- `sealed-config` (public): one entry per business; its latest revision lists the auditors. It is the opt-in switch.
- Recipient files: the Seal-encrypted record. Members can decrypt; nobody but the file's owner (the agent) can
  change it, and a removed member is refused by Seal's key servers at their next decrypt.
- `sealed` (public): one entry per business, revision *i* a pointer to decision *i+1*'s file (file id, Walrus blob,
  Seal prefix and nonce, decision hash). No contents.

The Worker reads the config before it writes anything and **fails closed**: if it can't tell whether a business is
sealed, nothing is published and the agent pays nothing.

- **The public** can check that every payment on Arc has a sealed record with its decision hash, written by the
  agent before the money moved. The page shows that as **Sealed**, never "Verified".
- **An auditor** runs [`scripts/audit.ts`](scripts/audit.ts) `<org>` with their own Sui key: it decrypts every record,
  runs the same `analyze()` as the public log (hash chain, anchors, every payment) and checks each record against
  its public pointer.
- `e2e:agent` with `SEALED=1` runs it end to end: opt in, pay, public check, audit, remove the auditor, refused
  ([17/17 on Dec 4](../../deployments/agent-e2e-sealed.json)). That test business, `0x1e06…d498`, is the "sealed
  business" example on the verifier page; SendSure's demo auditor key can audit it.

Why recipient files and not a PublisherCap for the auditor: on Morse a PublisherCap is a write key for the whole
publication. [`scripts/cap-scope-demo.ts`](scripts/cap-scope-demo.ts) showed that a second cap holder can append a
revision to another writer's entry, and delete it ([result](../../deployments/walrus-cap-scope.json)). Our public log is
safe because only SendSure's two keys hold caps there; an auditor holding one could delete a business's records.

Seal and Walrus here are testnet services: only test records are sealed.

## The owner's off switch, proven

[`scripts/revoke-demo.ts`](scripts/revoke-demo.ts) runs it on a throwaway key, never the agent's, in a separate
`cap-demo` collection ([result](../../deployments/walrus-revoke-demo.json)): the owner issues a PublisherCap, the key
writes an entry, the owner revokes the cap, and the key's next write is refused on Sui with
`publication::EPublisherCapRevoked`. The same call stops the agent: `morse cap revoke 0x7dbc…82ce`. (Then the agent
can't write receipts, so it pays nothing.)

## Files

| File | What it does |
|---|---|
| [`src/publish.ts`](src/publish.ts) | `DecisionPublisher`: uploads a record's exact bytes to Walrus, reads them back, and registers the revision on Morse with the agent's PublisherCap. Safe to retry; refuses gaps and out-of-order writes. |
| [`src/verify.ts`](src/verify.ts) | `verifyArcTx`, `verifyOrg`, `loadOrgLog`: reads Sui, Walrus and Arc. Runs the same in Node, a Worker and a browser. |
| [`src/analyze.ts`](src/analyze.ts) | The verdict, as a pure function of what was read. |
| [`src/log.ts`](src/log.ts) | The decision hash, copied from [`apps/web/lib/decisionLog.ts`](../web/lib/decisionLog.ts). [`test/log.test.ts`](test/log.test.ts) pins them together, with a real Walrus record as the fixture. |
| [`src/worker.ts`](src/worker.ts) | The `sendsure-walrus` Worker: `POST /api/publish` for the agent (service binding + secret), one Durable Object per business so writes stay in order, a cron that catches up, and the verifier page. |
| [`src/ui.ts`](src/ui.ts), [`public/`](public/) | The verifier page. |
| [`scripts/verify.ts`](scripts/verify.ts), [`scripts/verify-org.ts`](scripts/verify-org.ts) | The same checks from a terminal. |
| [`scripts/backfill.ts`](scripts/backfill.ts) | Publishes a business's existing log, oldest first. |
| [`scripts/revoke-demo.ts`](scripts/revoke-demo.ts) | Issue, write, revoke, refused: the PublisherCap off switch on a throwaway key. |

## Try it

```bash
# no key, no account: read a decision with the stock Morse CLI
morse --network testnet entry list -P 0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c -C decisions
morse --network testnet entry read 9 1 -P 0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c -C decisions --via-aggregator

# check a payment or a whole business from a terminal
pnpm --filter @sendsure/walrus verify 0xbb100ab0b037060124562aad48ab17aef0d8c1a844db677db3455183aca676df
pnpm --filter @sendsure/walrus verify:org --all
pnpm --filter @sendsure/walrus test
```

## What we found building it (sent to the Morse team: issues [#44](https://github.com/arcadiasystems/morse-dcms/issues/44), [#45](https://github.com/arcadiasystems/morse-dcms/issues/45), [#46](https://github.com/arcadiasystems/morse-dcms/issues/46))

- **A PublisherCap can append to and delete other writers' entries** (#45, with on-chain proof). It is a write key
  for the whole publication, so auditors here get recipient files, not caps.
- **Fresh blobs and Mysten's testnet aggregator.** Measured Dec 8: `aggregator.walrus-testnet.walrus.space` hangs
  for about 40 s on a blob uploaded seconds ago, while six other public aggregators serve it at once. Asking it
  first stalled our read-back until the agent refused a payment, and made a fresh payment's check fail for half a
  minute. Reads now go to the fast six first, with timeouts.
- **One Sui key, one queue.** The agent's PublisherCap and gas coin are owned objects, so two writes signed at the
  same moment conflict. All Morse writes go through a single Durable Object.
- **Mainnet has no free publishers, so the agent pays.** A 1.5 KB record costs 0.40 WAL for 53 epochs, plus a relay
  tip of about 0.003 SUI. In a Worker the Walrus client's WebAssembly must be imported as a module
  ([`scripts/copy-wasm.mjs`](scripts/copy-wasm.mjs)); with that, one upload is 21 subrequests.
- **Walrus testnet stopped taking writes for hours on Dec 13.** Every public publisher timed out, the relay stored
  blobs but answered after the client's 30 s limit, and direct writes failed. The agent refused to pay meanwhile,
  as designed; reads and mainnet were unaffected. The relay now gets two minutes.
- **Old receipts on Arc mainnet.** One provider RPC has pruned them and answers "not found", which a fallback
  transport takes as an answer, so the verifier asks each RPC in turn for an old transaction.
- **One RPC for sending on Arc.** What we saw on Dec 9: from our Cloudflare Worker, Arc's public testnet RPC
  answered `eth_sendRawTransaction` with -32005 "Request exceeds defined limit" (its rate-limit error), so sends
  went out through a fallback provider, and one of them, sent while another flow used the same key, was accepted
  and never mined. Our reading (not proven): providers don't share pending transactions, so a nonce read from one
  and a send through another can strand a transaction. Sends and nonce reads now use one provider; reads may fall
  back ([`apps/web/lib/relayer.ts`](../web/lib/relayer.ts)). The demo steps go on only when Arc shows each step
  done, and a second click, or a reload half-way, resumes instead of failing (tested live in Chromium and WebKit).
- Morse rejects non-deletable blobs (`entry::EBlobNotDeletable`, "platform policy"). For an audit log, a blob the
  writer cannot delete would be stronger. Here, deleting one would leave an Arc hash with no matching revision,
  which the verifier reports.
- An entry's revisions live in one vector, so one entry holds a bounded number of decisions. A busy business would
  roll over to a new entry per period.
- Sui's public fullnodes dropped JSON-RPC; the SDK's gRPC client works in a Worker and in the browser as is. Pass a
  bound `fetch` to the HTTP adapters in a Worker, or they throw "Illegal invocation".
