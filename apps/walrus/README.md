# SendSure on Walrus

**Check any payment SendSure's agent made, without trusting SendSure.**

SendSure's AI agent pays vendors in USDC on Arc. Every decision it makes (the contract's rule check, what Claude
flagged, the final call) is a record in a hash-chained log, and the record's hash is the `decisionHash` the agent
passes to `Mandate.settle()` on Arc. Until now those records lived only in SendSure's database.

Now the agent writes each decision to **Walrus through Morse before it pays**, and anyone can check a payment
on Arc against it, in a browser, with no SendSure server:

**Verifier:** https://sendsure-walrus.0xpankaj.workers.dev. Start with the Dec 4 payment
[`0xbad8b8b7…`](https://sendsure-walrus.0xpankaj.workers.dev/?q=0xbad8b8b721ede711204b1c304cf1aea695fab43b9887826452712e1ca25dad4a)
(0.3 USDC; its decision went to Walrus 2 s before the money moved), then press **change one byte** on a card.

| | |
|---|---|
| Morse publication | `sendsure`, [`0x46c0…7c2c`](https://suiscan.xyz/testnet/object/0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c) on Sui testnet |
| Collection | `decisions`: **one entry per business** (named by its Mandate address on Arc), **one revision per decision**, so revision *i* is decision *i+1* |
| Writer | the agent's own Sui key, holding a revocable PublisherCap `0x7dbc…82ce` (the owner key keeps the OwnerCap) |
| Storage | Walrus testnet, 53 epochs, uploaded through a public publisher and read back before it is registered |

It is the public receipt page that [Morse Receipts](https://receipts.morsecms.xyz) lists as planned, built for agent
payments, and it uses the [Morse Agent Publisher](https://agentpublisher.morsecms.xyz) recipe as designed: the agent
has its own Sui key and a PublisherCap for one publication, and the owner can revoke it with one call.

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
before the agent sends `settle()`, or hands the owner's browser a settle call, the decision behind that hash is on
Walrus. If the write fails, nothing is paid and the next run tries again. The money still moves only if the Arc
contract's rules pass. Walrus makes the agent's reasoning public and checkable; it does not decide.

Only sandbox and first-party test businesses are published, because Walrus is public and a record carries payout
addresses, amounts and the model's reasoning. For outside businesses this would be opt-in, and it is not built.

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
morse --network testnet entry read 4 1 -P 0x46c010e936864202b3c1b698e2c7be6830c0e0a851941f6dbea59142806d7c2c -C decisions --via-aggregator

# check a payment or a whole business from a terminal
pnpm --filter @sendsure/walrus verify 0xbad8b8b721ede711204b1c304cf1aea695fab43b9887826452712e1ca25dad4a
pnpm --filter @sendsure/walrus verify:org --all
pnpm --filter @sendsure/walrus test
```

## What we found building it (sent to the Morse team)

- Morse rejects non-deletable blobs (`entry::EBlobNotDeletable`, "platform policy"). For an audit log, a blob the
  writer cannot delete would be stronger. Here, deleting one would leave an Arc hash with no matching revision,
  which the verifier reports.
- An entry's revisions live in one vector, so one entry holds a bounded number of decisions. A busy business would
  roll over to a new entry per period.
- Sui's public fullnodes dropped JSON-RPC; the SDK's gRPC client works in a Worker and in the browser as is. Pass a
  bound `fetch` to the HTTP adapters in a Worker, or they throw "Illegal invocation".
