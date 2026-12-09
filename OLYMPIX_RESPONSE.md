# SendSure: response to the Olympix BugPoCer report and mutation testing

- **Report:** BugPoCer Lite Scan Report on commit [`3da8e37`][scanned] (branch `olympix-scan`), scanned Dec 7,
  2026: 10 issues at 19 sites. Mutation Testing Results: 60% (145 of 241 killed).
- **Response:** Dec 10, 2026, Pankaj Singh (SendSure).
- **Fixes:** branch [`olympix-fixes`][branch], one commit per issue on top of `3da8e37`
  ([full diff][diff]).
- **Tests:** `cd contracts && forge test` runs 132 tests, all passing (64 at the scanned commit).

## Summary

All ten issues describe real behavior. We reproduced each one on `3da8e37` before changing anything: the nine
reproduction tests are in [`contracts/reproductions/`][repro], and 5.2.1 and 5.2.2 were already shown by two
tests at that commit.

- **Eight are fixed in the contracts.** Each fix has regression tests. We removed each fix again, one change
  at a time, and at least one test failed every time (33 of 33, see "Mutation testing").
- **One is a design decision (5.1.4).** The code is unchanged, and the documentation that overstated the
  design is corrected.
- **One is fixed in part (5.2.5).** The rest of it is the same design decision as 5.1.4.
- **None is a false positive.**
- **Nothing is deployed yet.** See "Deployment" at the end.

| # | Issue | Sites | Verdict | Status | Commit |
|---|---|---|---|---|---|
| 5.1.1 | Binding version reuse after revoke skips the new-payout co-sign | 1 | True positive | Fixed | [`af3209c`][c511] |
| 5.1.2 | Agent can reopen slots revoked by owner or approver | 2 | True positive | Fixed | [`1a79823`][c512] |
| 5.1.3 | Co-sign binds to the inclusion-time binding, not the approved one | 1 | True positive | Fixed | [`f6fbe63`][c513] |
| 5.1.4 | Owner key can appoint its own co-sign approver | 4 | Design decision | Documented | [`ccc3586`][c514] |
| 5.1.5 | Owner overwrites the payee's proven real-account commitment | 1 | True positive | Fixed | [`94f84f1`][c515] |
| 5.2.1 | Public `payeeRef` lets anyone squat an open payee slot | 3 | True positive | Fixed | [`e005a1a`][c521] |
| 5.2.2 | `check()` reports PAYABLE when a token pause or spender blocklist reverts `settle()` | 3 | True positive | Fixed | [`bbe96c7`][c522] |
| 5.2.3 | Permissionless `createMandate` spoofs a victim's treasury or owner | 2 | True positive | Fixed | [`2a5276a`][c523] |
| 5.2.4 | Removed approver's co-signs revive when it is re-added | 1 | True positive | Fixed | [`c5370ab`][c524] |
| 5.2.5 | Unbounded instant policy change | 1 | True positive in part, design decision in part | Fixed in part | [`2bbfc68`][c525] |

The regression tests are in [`contracts/test/OlympixFindings.t.sol`][findings-tests], one section per issue.
Test names below start with the issue number. Most of them use the new function signatures, so they do not
compile on `3da8e37`; the reproductions above are what ran there.

## Medium

### 5.1.1 Binding version reuse after revoke skips the new-payout co-sign

**Verdict: True positive. Fixed in [`af3209c`][c511].**

The report is right: `payeeOf` reported a matured but unfinalised change as `version + 1`, `settle` stored that
number, and `revoke` neither wrote the change nor moved the version. A later binder landed on a version the
Mandate had already paid.

- `PayeeRegistry.revoke` now writes a matured change first, then moves the version on. A version that views
  have reported is never issued again.
- `Mandate` remembers the last paid binding (payout address and version), not the version alone.
  `lastPaidBinding` replaces `lastPaidVersion`. Any other binding is a first payment.
- Tests: `test_511_ARebindAfterRevokeStillNeedsTheFirstPaymentCosign` (your attack path),
  `test_511_RevokeWritesAMaturedChangeAndNeverReissuesAVersion`,
  `test_511_RevokingAnUnboundInviteAlsoMovesTheVersionOn`.

### 5.1.2 Agent can reopen slots revoked by owner or approver

**Verdict: True positive at both sites (a, b). Fixed in [`1a79823`][c512].**

- `PayeeRegistry.openSlots` now only opens slots that were never used. A new function, `reopenSlots`, only
  re-opens revoked ones.
- `Mandate.openSlots` stays open to the owner and agents. `Mandate.reopenSlots` is owner only.
- Still possible, as stated during context validation: an agent can open a slot that was never used. Binding
  it now needs the invite key (5.2.1), and the first payment to any binding still needs a co-sign.
- Tests: `test_512_AnAgentCannotReopenARevokedSlot` (your attack path),
  `test_512_ReopenIsOnlyForRevokedSlots`.

### 5.1.3 Co-sign binds to the inclusion-time binding, not the approved binding

**Verdict: True positive. Fixed in [`f6fbe63`][c513].**

- `cosign(claim, expectedPayout, expectedVersion)` now names the binding the approver reviewed. It reverts
  with `BindingChanged` unless the payee is bound to exactly that address and version, with no change
  pending.
- Tests: `test_513_ACosignForAnOldBindingIsRefusedAfterARebind` and
  `test_513_ACosignForAnOldBindingIsRefusedAfterAMaturedChange` (your two scenarios),
  `test_513_ACosignMustNameTheCurrentBinding`.

### 5.1.4 Owner key can appoint its own co-sign approver

**Verdict: Design decision at all four sites (a, b, c, d). No contract change. Documentation corrected in
[`ccc3586`][c514].**

The behavior is exactly as you describe: one owner key can revoke a payee, attest another address, appoint an
approver (itself included) and an agent, and pay. We keep it, for these reasons:

- **The owner is the payer.** In every org the SendSure app creates, the owner's wallet is also the
  treasury, and it is the approver too unless the payer names another wallet. A stolen owner key there
  already holds the money, so a rule against the owner would protect nothing.
- **The co-sign is a check on the agent and on address changes.** It makes a person look before the AI
  agent pays a new, changed or vouched-for address, or goes above the threshold. It was never a check on the
  owner.
- **The allowance bounds the loss** where the treasury is a separate wallet. A team that wants the roles
  kept apart can make the owner a multisig.

**A correction on our side.** The report lists this as an invariant stated during context validation: "A
single owner key must never be able to silently redirect a PROVEN payee's payments without an independent
human approver or the payee's own wallet signature." We withdraw that sentence. It follows from our README's
"owners cannot silently redirect them", which promised more than the contracts do. What does hold:

- Nobody but the payee can bind or change a PROVEN payout address.
- The owner can only revoke it and vouch for another address, which is then marked ATTESTED, not PROVEN.
- Every step emits an event (`Revoked`, `SlotOpened`, `Bound` with tier ATTESTED, `ApproverSet`, `Cosigned`).

[`contracts/README.md`][readme] now says this under "Who can do what", and so does the Mandate's NatSpec.
The same correction is on the `mainnet` branch ([`3f0a2e8`][g3]): in its contracts README and in the roles
table of `OLYMPIX_CONTEXT.md`, the context page you were given.

Three fixes for other issues narrow what a mistake or a stolen approver key can do, without changing the
owner's role: 5.1.3 (a co-sign names its binding), 5.2.4 (a removed approver's co-signs are retired) and
5.2.5 (caps must be consistent).

### 5.1.5 Owner overwrites the payee's proven real-account commitment

**Verdict: True positive. Fixed in [`94f84f1`][c515].**

- In `PayeeRegistry.setRealAccount`, the org can record a commitment only where the payee has not recorded
  one itself. Otherwise it reverts with `PayeeSetCommitment`.
- The org can still correct its own record, and it still records the account of an attested payee. The payee
  can always replace a record the org made.
- Nothing off-chain relied on the commitment yet: the SendSure app does not set or read it today.
- Tests: `test_515_TheOwnerCannotOverwriteAPayeesOwnCommitment`,
  `test_515_ACommitmentGivenAtBindIsProtectedToo`, `test_515_TheOwnersRecordGivesWayToThePayees`,
  `test_515_AnAttestedPayeesAccountIsStillThePayersToRecord`.

## Low

### 5.2.1 Public `payeeRef` lets anyone squat an open payee slot

**Verdict: True positive at all three sites (a, b, c). This was our open item F-05. Fixed in
[`e005a1a`][c521].**

- `openSlots` takes the address of a fresh, one-time invite key for each slot and stores it. The payer sends
  the private key to the payee inside the invite link.
- `bind` and `bindWithSig` take `inviteSig`: the invite key's EIP-712 signature over
  `Invite(org, payeeRef, payout, version)`.
  - It names the payout address, so a signature seen in a pending transaction cannot bind another address.
    That is why we chose a signature over revealing a preimage.
  - It names the slot's version, so it is dead after a revoke and re-open, even if the payer reuses the key.
- The key is spent on bind, attest and revoke.
- Tests: `test_521_AWatcherCannotBindAnOpenSlot` (your attack path),
  `test_521_AnInviteSignatureOnlyWorksForItsPayout`, `test_521_AnInviteCannotBeReusedAfterRevokeAndReopen`,
  `test_521_EverySlotNeedsAnInviteKey`, `test_521_InviteDigestMatchesAnIndependentHasher`.

### 5.2.2 `check()` reports PAYABLE when a token pause or spender blocklist reverts `settle()`

**Verdict: True positive at all three sites (a, b, c). The spender blocklist was our open item F-08; the
token pause is new from your report. Fixed in [`bbe96c7`][c522].**

- `_evaluate` now refuses with `SPENDER_BLOCKLISTED` when the token blocklists the Mandate, and with
  `TOKEN_PAUSED` when the token's `paused()` is true. Arc's USDC has `paused()`. A token without it counts
  as not paused.
- Both reasons are added at the end of the `Reason` enum, so the existing numbers do not change.
- `check()` and `settle()` agree again, and `settle()` emits `Refused` instead of reverting.
- Our mock token did not refuse a blocklisted spender or a paused transfer, so no test could show the gap.
  It now follows FiatToken there, and the check-equals-settle fuzz also blocklists the Mandate, the payee or
  the treasury, or pauses the token.
- Tests: `test_522_ABlocklistedMandateIsRefusedNotReverted`, `test_522_APausedTokenIsRefusedNotReverted`,
  `test_522_ATokenWithoutPausedCountsAsNotPaused`, `test_522_TheNewReasonsAreAtTheEndOfTheList`, and
  `test_CheckMatchesSettle` in `Mandate.t.sol`.

### 5.2.3 Permissionless `createMandate` spoofs a victim's treasury or owner

**Verdict: True positive at both sites (a, b). Fixed in [`2a5276a`][c523], and guarded on the live mainnet
site since Dec 10.**

This one reached further than the report could see. Our own web app listed an org for a wallet by the `owner`
in `MandateCreated`, and its budget relay checked only `isMandate` and `treasury()`. So the app itself would
have offered a spoofed org to its victim.

In the contracts:

- **Owner's consent (site a).** `createMandate` needs `msg.sender` to be the owner in the settings.
  `createMandateWithSig` takes the owner's EIP-712 signature over every setting, with a nonce and an expiry,
  so a relayer can still pay the gas but cannot change a role, a cap, a token or a time.
- **Treasury's consent (site b).** A Mandate is created with its owner as treasury. `setTreasury` now only
  proposes another wallet, which takes over when it calls `acceptTreasury` from its own address.
- So `owner()` and `treasury()` of a factory Mandate always name addresses that agreed.
- The signature path is for externally owned accounts. An owner that is a contract, such as a multisig,
  calls `createMandate` itself.
- Tests: `test_523_AStrangerCannotCreateAMandateInSomeoneElsesName`,
  `test_523_AMandateCannotNameATreasuryThatDidNotAgree` (your two attack paths),
  `test_523_ARelayerCreatesWithTheOwnersSignatureOnce`, `test_523_TheOwnersSignatureExpires`,
  `test_523_TheOwnersSignatureCoversEverySetting`, `test_523_CreateDigestMatchesAnIndependentHasher`.

On the live mainnet site, which still runs the old contracts (branch `mainnet`, commits [`51fa72c`][g1] and
[`3b54e0b`][g2]):

- The app lists an org for a wallet, and relays a budget for it, only if the org was created through our
  relayer or from the owner's own wallet.
- The budget relay also requires the signer to be the org's owner, on the chain and at creation.
- The testnet site, which holds test money only, gets the same guard after Dec 13.

### 5.2.4 Removed approver's co-signs revive when it is re-added

**Verdict: True positive. Fixed in [`c5370ab`][c524].**

- `approverEpoch` moves on each time an address stops being an approver. A co-sign records the approver and
  its epoch along with the payout and version, and `_evaluate` compares all of them.
- Tests: `test_524_ARemovedApproversCosignsStayDeadWhenItIsReadded`,
  `test_524_TheEpochOnlyMovesWhenAnApproverIsRemoved`.

### 5.2.5 Unbounded instant policy change

**Verdict: True positive for the missing relations between the caps, fixed in [`2bbfc68`][c525]. Design
decision for the missing timelock.**

- `setCaps`, and the caps given at creation, must now satisfy `claimMax <= payeePeriodCap <= orgPeriodCap`
  and `coSignThreshold <= payeePeriodCap`. Otherwise they revert with `BadCaps`.
- Not changed: the owner can still change caps at once, including setting the threshold equal to the payee's
  cap. That is the design decision explained under 5.1.4: the owner is the payer.
- The new-payout co-sign and the attested-payee co-sign do not depend on any cap, as your report notes.
- Tests: `test_525_CapsMustBeConsistent`, `test_525_InconsistentCapsAreRefusedAtCreationToo`.

## Mutation testing

The 60% score was a fair picture of the tests. Of the 96 surviving mutants:

| Kind of change | Survivors |
|---|---|
| A deleted `emit` | 36 |
| A deleted access modifier (22) or `initializer` (1) | 23 |
| A changed condition or arithmetic | 24 |
| A changed constant | 9 |
| `storage` swapped with `memory` | 3 |
| A deleted `nonReentrant` | 1 |

No test asserted an event, and most role checks had no test: 22 functions could lose their access modifier
without any test failing.

**What we did** (commit [`fb909db`][ctests], which changes no source file):

- [`test/Access.t.sol`][t-access], 13 tests: who may call what, role conflicts, claim submission and
  withdrawal.
- [`test/Events.t.sol`][t-events], 9 tests: every decision and every change emits its event with the right
  values.
- [`test/Boundaries.t.sol`][t-bounds], 14 tests: published constants, set-up checks, cooldown and maturity
  boundaries, period counting, and a token that calls `settle()` again from inside `transferFrom`.

**Result.** We replayed each of the 96 listed survivors ourselves: apply the CSV's mutated code at the CSV's
file and line on `3da8e37`, run `forge test`, and record which tests fail.

- 93 of the 96 are now killed.
- None of the 96 is killed by the tests that existed at scan time, which matches your run.
- The 3 that remain behave the same as the original, so no test can kill them:
  - `PayeeRegistry.sol:294` and `:378`: `Binding storage b` becomes `Binding memory b` in code that only
    reads `b` (`proposeNewPayout` and the view `payeeOf`).
  - `Mandate.sol:545`: `Caps memory k` becomes `Caps storage k` in code that only reads `k`.

This is a replay of your list, not a new mutation score.

**The fixes.** We also broke each fix on purpose, one change at a time (33 changes, such as removing the
invite check or the version bump in `revoke`), and ran the tests each time. All 33 make at least one test
fail.

## What changes for anyone calling the contracts

| Contract | Change |
|---|---|
| `PayeeRegistry` | `openSlots(bytes32[], address[] inviteKeys)`; new `reopenSlots`; `bind` and `bindWithSig` take a final `bytes inviteSig`; new view `inviteDigest`; `SlotOpened` carries the invite key; `Binding` has `inviteKey`; new errors `BadInvite`, `PayeeSetCommitment` |
| `Mandate` | `cosign(bytes claim, address expectedPayout, uint32 expectedVersion)`; `openSlots` takes the invite keys; new `reopenSlots` (owner only); `setTreasury` only proposes and `acceptTreasury` completes; `lastPaidBinding` replaces `lastPaidVersion`; new `approverEpoch`, `pendingTreasury`; `Reason` gains `SPENDER_BLOCKLISTED` and `TOKEN_PAUSED` at the end; new errors `BindingChanged`, `NotTreasury`, `BadCaps` |
| `MandateFactory` | `createMandate` needs `msg.sender == owner` and `treasury == owner`; new `createMandateWithSig`, `createDigest`, `nonceUsed`, `domainSeparator` |

## What was not done

- **No re-scan.** The grant covers one run, so BugPoCer has not seen these fixes. The evidence for each fix is
  its regression tests and the 33 deliberate breakages above.
- **Slither was not re-run** on the fix branch.
- **Nothing else uses the new contracts yet.** The web app, the shared ABI in `packages/chain`, the smoke test
  (`contracts/script/smoke_test.py`) and the scripts in `scripts/` still call the old function signatures.
  They need the invite keys, the new co-sign arguments, the creation signature and the two new reasons, and
  they change together with the deployment.

## Deployment

- **Nothing here is deployed.** The contracts on Arc mainnet and testnet are an earlier version (source
  commit `80c82a4`), which also lacks the fixes from the review before your scan.
- **Exposure today is small.** The mainnet site is a limited beta: the app allows at most 10 USDC a bill and
  100 USDC per org per period, and the factory has created one org, our own.
- **Plan.** Update the web app for the new contracts, deploy a new PayeeRegistry and MandateFactory, verify
  them on Sourcify, and have payees bind again. Nothing is upgradeable, so this is a new deployment.

[scanned]: https://github.com/0x-pankaj/sendsure/tree/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85
[branch]: https://github.com/0x-pankaj/sendsure/tree/olympix-fixes
[diff]: https://github.com/0x-pankaj/sendsure/compare/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85...olympix-fixes
[findings-tests]: https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/contracts/test/OlympixFindings.t.sol
[repro]: https://github.com/0x-pankaj/sendsure/tree/olympix-fixes/contracts/reproductions
[readme]: https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/contracts/README.md
[t-access]: https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/contracts/test/Access.t.sol
[t-events]: https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/contracts/test/Events.t.sol
[t-bounds]: https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/contracts/test/Boundaries.t.sol
[ctests]: https://github.com/0x-pankaj/sendsure/commit/fb909dbe9c71851a6b4d6e2f5cf466604acea7d0
[c511]: https://github.com/0x-pankaj/sendsure/commit/af3209c039425ed733860e10696745bbdc56d7d3
[c512]: https://github.com/0x-pankaj/sendsure/commit/1a798236683fc091d8b8f3bd10f30e64414af39d
[c513]: https://github.com/0x-pankaj/sendsure/commit/f6fbe6340355ba1a52bf6122ed6e4aadfecac26a
[c514]: https://github.com/0x-pankaj/sendsure/commit/ccc358661ff22b77aa9c193f5e6a69322a9ee4f3
[c515]: https://github.com/0x-pankaj/sendsure/commit/94f84f1eddeaa566a52a368533cad7d5017c6e04
[c521]: https://github.com/0x-pankaj/sendsure/commit/e005a1a402250fed0893b184f10ac932b52ffc00
[c522]: https://github.com/0x-pankaj/sendsure/commit/bbe96c745cda6d2a27a8f2373f01bb0e65f1156d
[c523]: https://github.com/0x-pankaj/sendsure/commit/2a5276a94846cde8616b612a8fbd010da7fc49a3
[c524]: https://github.com/0x-pankaj/sendsure/commit/c5370abdf4d7be350a09e07e7e54a50eeb736117
[c525]: https://github.com/0x-pankaj/sendsure/commit/2bbfc68c0d969669ba9ec5883b27e4256176f17e
[g1]: https://github.com/0x-pankaj/sendsure/commit/51fa72c
[g2]: https://github.com/0x-pankaj/sendsure/commit/3b54e0b
[g3]: https://github.com/0x-pankaj/sendsure/commit/3f0a2e8
