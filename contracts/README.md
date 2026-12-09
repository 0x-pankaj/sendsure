# SendSure contracts

The AI agent can only *ask* to pay. These contracts decide whether money moves.

| File | What it does |
|---|---|
| [`src/PayeeRegistry.sol`](src/PayeeRegistry.sol) | Payees prove their own payout address by signing with it (or by sending the transaction from it). Binding also needs the one-time invite key the payer sent them. Changing the address needs the old key **and** the new key, and waits out a cooldown. No names or amounts are stored on-chain. |
| [`src/Mandate.sol`](src/Mandate.sol) | One per business. `settle()` is the only code that moves money, and `check()` runs the same rules as a dry run. |
| [`src/MandateFactory.sol`](src/MandateFactory.sol) | Creates one Mandate per business (an EIP-1167 clone) and registers it with the PayeeRegistry. It needs the owner's consent: the owner sends the transaction, or signs the full settings for a relayer to submit. |

## What `settle()` checks before paying

The money stays in the business's own wallet (`treasury`), which gives the Mandate a capped allowance.
`settle()` pays only if **all** of these hold:

1. The payee's address is bound, active, not frozen and not changing.
2. The claim is signed by that payout key, or submitted on-chain from it.
3. The invoice reference was never paid, and the claim is not expired or replayed.
4. The amount fits the per-claim max and the per-payee and per-business caps for the period. Caps
   start at zero, so a business that sets no budget can pay nothing.
5. The allowance and balance cover the amount. The payee, the treasury and the Mandate itself are not on
   the token's blocklist, and the token is not paused.
6. An approver has co-signed on-chain, for the payout address and binding version it was shown, if any of
   these apply:
   - the payee's running total for the period goes above the threshold;
   - it is the first payment to a new or changed address;
   - the address was vouched for by the payer rather than proven.

When a rule fails, nothing moves. `settle()` emits `Refused`, `Escalated` or `AlreadySettled` instead
of reverting, so every decision leaves a trace. Its ABI is flat
(`settle(bytes claim, bytes payeeSig, bytes32 decisionHash)`) because the Circle CLI passes every
argument as a string.

## Who can do what

- **A payee** is the only one who can bind or change its own proven payout address. To bind, it needs the
  invite key the payer sent it. The key signs for one payout address, so nobody else can bind the slot,
  and a signature seen in a pending transaction cannot bind another address.
- **The agent** can ask to pay and can open slots for new payees. It cannot co-sign, change a rule, or
  re-open a slot that the owner or an approver revoked.
- **An approver** co-signs a claim for the payout address it was shown. If the binding changes before the
  co-sign lands, the co-sign is refused. Removing an approver retires every co-sign it made.
- **The owner is the payer.** It sets the caps, the agents, the approvers and the treasury. A new
  Mandate's treasury is its owner; another wallet becomes the treasury only when it accepts.

**What the co-sign protects.** The co-sign is a person's check on the agent and on address changes. It is
not a check on the owner: the owner appoints the approvers and may be one. In the SendSure app the owner's
wallet is also the treasury, and the approver too unless the payer names another. Whoever holds the owner
key can revoke a payee, vouch for another address, appoint an approver and an agent, and pay that address,
up to the treasury's allowance. Each step emits an event. A team that wants the two roles kept apart makes
the owner a multisig and keeps the allowance small.

## What the tests prove

`forge test` runs 132 tests.

| File | Tests |
|---|---|
| [`test/Mandate.t.sol`](test/Mandate.t.sol) | 30 tests (see below). |
| [`test/PayeeRegistry.t.sol`](test/PayeeRegistry.t.sol) | 14 tests: binding needs an open slot, signatures can't be replayed or moved to another business, blocklisted addresses can't bind, changes need both keys, revoke and re-bind. |
| [`test/MandateInvariant.t.sol`](test/MandateInvariant.t.sol) | 3 invariants over random claims, co-signs, allowance changes and time jumps (8,192 calls each). |
| [`test/OlympixFindings.t.sol`](test/OlympixFindings.t.sol) | 31 tests, one section per finding of the Olympix BugPoCer report (Dec 2026). Removing any one of the fixes makes at least one of them fail. |
| [`test/OlympixReview.t.sol`](test/OlympixReview.t.sol) | 17 tests from the Arc Studio review that came before the scan. |
| [`test/Access.t.sol`](test/Access.t.sol) | 14 tests: who may call what, and role conflicts. |
| [`test/Events.t.sol`](test/Events.t.sol) | 9 tests: every decision and every change emits its event with the right values. |
| [`test/Boundaries.t.sol`](test/Boundaries.t.sol) | 14 tests: published constants, set-up checks, cooldown and maturity boundaries, period counting, re-entrancy. |

`test/Mandate.t.sol` covers:
- **The six attacks that broke the pre-window sketch** (see `prior-work/horos-spike/AUDIT.md`), all
  now refused.
- Forged signatures, claims replayed on another business, a revoked allowance, a blocklisted payee.
- A "we changed our wallet" scam, frozen payees, caps and pause.
- A fuzz test showing `check()` always gives the same answer as `settle()`, also when the token would
  refuse the transfer (a blocklisted payee, treasury or Mandate, or a paused token).

The three invariants are:
- money leaves the treasury only to bound payees, and the totals match;
- a paid obligation stays paid;
- the business cap holds in every period.

```bash
cd contracts && forge test
```

## Known limits

- **The owner key.** See "What the co-sign protects" above: the owner is trusted with its own money, has
  no timelock, and can change caps and roles at once. What bounds a Mandate is the treasury's allowance.
- **Real Arc USDC is not in the unit tests.** They use a mock that follows Circle's FiatToken for the
  blocklist and the pause switch. Arc's USDC behaviour is checked by the live smoke test (see
  `deployments/`).
- **No full manual audit.** The contracts had an Arc Studio AI review and one Olympix pre-audit scan
  (BugPoCer and mutation testing, Dec 2026). The answers to that scan are in
  [`OLYMPIX_RESPONSE.md`](../OLYMPIX_RESPONSE.md).
- **This version is not deployed.** Arc mainnet and testnet still run the version from Oct 2026 (source
  commit `80c82a4`). Nothing is upgradeable, so these fixes ship as a new PayeeRegistry and
  MandateFactory, and payees bind again.
