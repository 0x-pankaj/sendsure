# OLYMPIX_SUBMISSION

## 1. Summary

- Project: SendSure (`contracts/`, Foundry project)
- Date: 2026-12-01
- Review level: max (Critical, High, Medium, Low), plus Slither static analysis and Foundry unit tests. Three review rounds.
- Solidity compiler: 0.8.30 (`contracts/foundry.toml`: `solc_version = "0.8.30"`, `evm_version = "cancun"`, optimizer 200 runs). Dependencies unchanged: OpenZeppelin v5.7.0, forge-std v1.16.2.
- Target chain for the review: Arc mainnet, chain ID 5042 (the contracts are deployed there; see `deployments/arc-mainnet.json`).
- Line numbers in this file refer to the files after the fixes.

| File | SHA-256 before the review | SHA-256 after the fixes |
|---|---|---|
| `contracts/src/Mandate.sol` | `57d3fea73b3e5dea626fb4ec389ca406cb789b216a90d93473145a503203515f` | `5ac16522ae0cebe7501895b82060e4712d110004e0e74782e6e98214cd13bbd1` |
| `contracts/src/MandateFactory.sol` | `f0b52c21e4f3f4446ed8c78dde6202e17cfcd01f20034cbc09b582fb3981d6db` | `9f75351779eda601ee5dd87b44f5ce22f511898f1b4aa12ba01a61c4989d87fb` |
| `contracts/src/PayeeRegistry.sol` | `71c8eeb4031504a30433aa0ad10cd1aa944731e75ec173eff8c4571e24525030` | `87520a4d6e3608f47d50f06d5be77a7641145529228142dde70c5d47ac888444` |
| `contracts/src/interfaces/IFiatTokenBlocklist.sol` | `07909db2e68bc322b440e9a642f740003e63a5517813bde40a4983203eedb9a8` | `e522e411455ff2ff59a648b34464ebcd420c334c91b7b8090994a36980c622bc` |

Important: the contracts on Arc mainnet still run the code from before this review. Nothing was deployed. Shipping these fixes means deploying a new PayeeRegistry and MandateFactory (the registry's factory link can be set only once and the Mandate code is fixed), then moving each org to a new Mandate. Payees would bind again in the new registry.

Behavior changes made by the fixes:

1. A co-sign now counts only for the payout address and binding version the approver saw (F-01). A co-sign that predates a payout change, a revoke and re-attest, or the payee's first binding no longer releases the payment. The claim escalates and needs a new co-sign. New public getter `cosignedFor(bytes32)`. Existing `cosign`, `revokeCosign` and `cosignedBy` keep their signatures.
2. `PayeeRegistry.cancelChange` reverts with the new error `ChangeAlreadyEffective` once the change cooldown has passed (F-02). Before that it works as before for the payout and the org.
3. `PayeeRegistry.setRealAccount` and `PayeeRegistry.setAnchors` first write a matured payout change to storage, then act on the effective payout (F-03, F-04).
4. `Mandate.acceptOwnership` reverts with `RoleConflict` if the pending owner has become an agent (F-06).
5. `PayeeRegistry.revoke` now also clears the real-account commitment and its proof type (F-07).
6. The `MandateFactory` constructor reverts with the new error `BadRegistry` if the registry address has no code (F-18). `PayeeRegistry.setFactory` reverts with the new error `BadFactory` unless the address is a contract whose `registry()` is this registry (F-21). The existing `FactoryAlreadySet` and `ZeroAddress` checks still run first.
7. The pragma is pinned to `0.8.30` (was `^0.8.24`) in all four files (F-09), and `@custom:upgrade-strategy` NatSpec was added to the three contracts (F-19). Neither changes behavior.

No existing function signature, event or enum was changed. The web app and scripts outside `contracts/` were not touched.

## 2. Findings

IDs F-01 to F-17 come from the first review round and the first Slither run. F-18 to F-21 were found by the re-reviews of the fixed code and are numbered after them. Severity is my triage; where the two reviewers rated a finding differently, the description says so.

| ID | Severity | Source | Title | File and line | Status | Fix, or why it is still open |
|---|---|---|---|---|---|---|
| F-01 | High | Review | A co-sign survives a change of payout and authorises the new address | `src/Mandate.sol:149`, `:323-329`, `:560-565` | Fixed | The co-sign now stores the payout and version it was given for (`cosignedFor`) and is ignored when the binding differs. |
| F-02 | High | Review | The former payout (or the org) can cancel a payout change that is already in force | `src/PayeeRegistry.sol:340-348` | Fixed | `cancelChange` reverts with `ChangeAlreadyEffective` once the cooldown has passed. This also stops the payout version from rolling back, which would have skipped the new-payout co-sign. |
| F-03 | Medium | Review | `setRealAccount` checks the caller against a stale payout after a change took effect | `src/PayeeRegistry.sol:360-363` | Fixed | A matured change is written first, so only the effective payout (or the org) can set the commitment. |
| F-04 | Low | Review | `setAnchors` on a binding with an effective change is wiped when the change is written later | `src/PayeeRegistry.sol:224-227` | Fixed | A matured change is written first, so the anchor applies to the effective payout and stays. |
| F-05 | Medium | Review | The slot reference is published when the slot opens, so anyone can bind it first (reviewers rated it Medium and Critical) | `src/PayeeRegistry.sol:197-204`, `:265` | Open | Fixing it needs a new invitation design (payer authorises the intended payout). That changes intended behavior and is a documented known limit. Needs your decision. |
| F-06 | Medium | Review | Ownership acceptance can leave one address as both owner and agent | `src/Mandate.sol:464-466` | Fixed | `acceptOwnership` reverts with `RoleConflict` if the caller is an agent. |
| F-07 | Low | Review | Revoking a binding keeps the old real-account commitment | `src/PayeeRegistry.sol:247-258` | Fixed | `revoke` clears the commitment and proof type. |
| F-08 | Medium | Review | The dry run and `settle()` do not check whether the token blocklists the Mandate itself as spender | `src/Mandate.sol:534-536`, `:304` | Open | `check()` can say PAYABLE while `settle()` reverts (no funds move, no decision event). A fix needs a new `Reason` value, and the web app mirrors that enum. Needs your decision. |
| F-09 | Informational | Review | Floating pragma `^0.8.24` while the build and deployment use 0.8.30 | `src/*.sol:2` | Fixed | Pinned to `0.8.30` in all four files. |
| F-10 | Low | Review | Period caps use fixed windows, so up to twice a cap can be paid across a window boundary | `src/Mandate.sol:497-499` | Accepted risk | Design choice of fixed periods; the per-claim max and the allowance still bound each payment. |
| F-11 | Low | Review | The owner is a single key with no timelock (it can raise caps, add agents and approvers, re-attest payees) | `src/Mandate.sol:434-470` | Accepted risk | Documented trust model: the owner is the payer. Losses are bounded by the treasury allowance. Use a multisig as owner. |
| F-12 | Low | Review | An allowed token that has no `isBlacklisted` makes every claim for it revert (both reviewers noted it) | `src/Mandate.sol:594-598`, `:533-536` | Accepted risk | Owner configuration only, no funds at risk, reversible with `allowToken(token, false)`. Tokens are meant to be Circle FiatTokens. |
| F-13 | Informational | Review | `periodStart` and `periodEnd` are signed but only checked for order | `src/Mandate.sol:523` | Accepted risk | They are descriptive fields for the payer's books; nothing in the rules depends on them. |
| F-14 | High | Slither | `arbitrary-send-erc20`: `settle` uses a stored `treasury` as the `from` of `transferFrom` | `src/Mandate.sol:304` | False positive | `treasury` is the payer's own wallet set by the owner. The call runs only for agents, only after every rule passes, and the destination is the payee's proven payout. |
| F-15 | Medium | Slither | `unused-return`: the third value of `ECDSA.tryRecover` is ignored (2 places) | `src/Mandate.sol:583-587`, `src/PayeeRegistry.sol:481-485` | False positive | The ignored value is the hash-length output. The error code and the recovered address are both checked. |
| F-16 | Low | Slither | `reentrancy-events`: events emitted after the external call in `initialize` and `createMandate` | `src/Mandate.sol:232-233`, `src/MandateFactory.sol:37-38` | False positive | The callee is this system's own registry, which only writes state. No state is written after the call. |
| F-17 | Low | Slither | `timestamp`: time comparisons in the Mandate and registry (7 places) | `src/Mandate.sol:522,530`, `src/PayeeRegistry.sol:280,318,343,354,388,457` | False positive | Deadlines and cooldowns are at least an hour, far larger than any block-time drift. |
| F-18 | Low | Review | The factory accepts a zero or code-less registry and could never create a Mandate (one reviewer rated it Medium) | `src/MandateFactory.sol:27-29` | Fixed | The constructor reverts with `BadRegistry` if the registry has no code. |
| F-19 | Low | Review | Deployment mutability is not documented in the contracts | `src/Mandate.sol:13`, `src/MandateFactory.sol:8`, `src/PayeeRegistry.sol:12` | Fixed | Added `@custom:upgrade-strategy` NatSpec to all three contracts. |
| F-20 | Low | Review | Custom errors carry no values (for example `BadCooldown`, `NonceUsed`, `BadSequence`) | `src/Mandate.sol:186-197`, `src/PayeeRegistry.sol:131-155` | Accepted risk | Changing error signatures changes the ABI that the web app and scripts decode. No security impact. |
| F-21 | Low | Review | `setFactory` can lock in an EOA or a factory built on another registry, and cannot be repeated | `src/PayeeRegistry.sol:162-175` | Fixed | `setFactory` reverts with `BadFactory` unless the address has code and its `registry()` is this registry. Found in the last review round and not re-reviewed afterwards. |

## 3. Tests

Command, run from `contracts/`:

```
cd contracts && forge test
```

Result: 64 passed, 0 failed, 0 skipped (4 test suites). Forge 1.7.1, Solc 0.8.30. Before this review the suite had 47 tests, all passing; the 17 new ones are in `test/OlympixReview.t.sol`.

| Test file | Tests | Passed | Failed | Finding IDs covered |
|---|---|---|---|---|
| `test/OlympixReview.t.sol` (new) | 17 | 17 | 0 | F-01 to F-08, F-18, F-21 (see below) |
| `test/Mandate.t.sol` (existing) | 30 | 30 | 0 | Regression for F-01, F-06 (co-sign and role rules unchanged for normal use) |
| `test/PayeeRegistry.t.sol` (existing) | 14 | 14 | 0 | Regression for F-02, F-03, F-07, F-21 |
| `test/MandateInvariant.t.sol` (existing) | 3 | 3 | 0 | Regression for F-01 (money only goes to bound payees; caps hold; settled never flips back) |

Tests in `test/OlympixReview.t.sol`:

| Test | Finding |
|---|---|
| `test_F01_CosignDoesNotSurvivePayoutRotation` | F-01 |
| `test_F01_CosignDoesNotSurviveRevokeAndAttest` | F-01 |
| `test_F01_CosignBeforeBindingDoesNotApplyToLaterBinding` | F-01 |
| `test_F01_RevokedCosignStaysRevokedAndNormalCosignStillWorks` | F-01 |
| `test_F02_FormerPayoutCannotCancelAnEffectiveChange` | F-02 |
| `test_F02_OrgCannotCancelAnEffectiveChange` | F-02 |
| `test_F02_CancelStillWorksWhileTheChangePending` | F-02 |
| `test_F03_OnlyEffectivePayoutSetsRealAccount` | F-03 |
| `test_F04_AnchorsSetAfterMaturityAreNotLost` | F-04 |
| `test_F05_OPEN_PublicSlotCanBeBoundByAnyone` | F-05 (documents the open behavior) |
| `test_F06_PendingOwnerWhoBecameAgentCannotAccept` | F-06 |
| `test_F06_NormalOwnershipHandoverStillWorks` | F-06 |
| `test_F07_RevokeClearsRealAccountCommitment` | F-07 |
| `test_F08_OPEN_SpenderBlocklistNotReportedByCheck` | F-08 (documents the open behavior; uses a mocked token revert) |
| `test_F18_FactoryRejectsMissingRegistry` | F-18 |
| `test_F18_FactoryWithRealRegistryStillCreatesMandates` | F-18 |
| `test_F21_SetFactoryRejectsForeignOrCodelessFactory` | F-21 |

Notes on the tests:

- The two `_OPEN_` tests pass today because they assert the current, still-open behavior. They must be rewritten when F-05 and F-08 are resolved.
- The new tests were first run against the unfixed code: 11 of the 14 then written failed. Some of those failures were mistakes in my tests, which I corrected. After the corrections the tests were run only against the fixed code. I did not repeat the run on the original code.
- No test covers F-09, F-19 (documentation and pragma), F-10 to F-13, F-20 (accepted risks) or F-14 to F-17 (Slither false positives).

Slither: `cd contracts && slither . --filter-paths "lib|test|script|node_modules"`, run three times (before the fixes, and after the second and last rounds). The last run reported 12 results on 102 detectors: 1 High and 2 Medium (F-14, F-15, all false positives), and Low ones for events after external calls (F-16) and time comparisons (F-17, which now includes `cancelChange`). No new class of result appeared after the fixes.

## 4. Open items

| ID | Status | Risk in plain language | What you need to decide |
|---|---|---|---|
| F-05 | Open | Once a payer opens a payee's slot, the slot reference is public on chain. Anyone can bind their own address to it before the real payee does. Then the real payee cannot onboard until the org revokes and re-opens the slot, and the same race happens again. The attacker cannot take money on its own: the first payment to any new binding needs an approver's co-sign, and the approver sees the address. It is a documented limit in `contracts/README.md`. One reviewer rated it Critical, the other Medium. | Do you want a redesign where the org commits to the intended payout address when it opens the slot (or signs an authorisation the payee presents when binding)? That changes the invite flow, the web app and the Odoo and ERPNext integrations. Or do you accept the documented limit for this audit? |
| F-08 | Open | If Circle blocklists the Mandate contract itself, `check()` still reports "payable" but `settle()` reverts and leaves no decision event. No money moves and nothing is lost. | Do you want a new refusal reason added at the end of the `Reason` enum? The web app's reason list must be updated in step. Or accept it: it needs Circle to blocklist a specific Mandate address. |
| F-10 | Accepted risk | Across a period boundary a payer can pay up to twice a period cap in a short time. | Confirm fixed periods are intended. |
| F-11 | Accepted risk | A compromised owner key can raise caps, add its own agent and approver, and pay out up to the treasury allowance. | Confirm that owners are multisigs in production and the treasury allowance is kept small. |
| F-12 | Accepted risk | An owner can allow a token that lacks the blocklist function; its claims then revert. No funds at risk. | Confirm only Circle tokens are allowed. |
| F-13 | Accepted risk | The period dates in a claim are signed but not enforced against the time of payment. | Confirm they are only for the books. |
| F-14 to F-17 | False positive | Slither results that do not apply (see Section 2). | None. Mark as reviewed. |
| F-20 | Accepted risk | Errors give less diagnostic detail. | Decide whether you want values in the errors when you next change the ABI. |

Also for you to decide: the fixes exist only in the source. To use them you must deploy a new registry and factory on Arc mainnet and move orgs over. I did not deploy anything. The re-review after the last fix (F-21) was not repeated, because the review round cap was reached. It is a small, tested change.

## 5. Audit Provenance

Round 1 (first review of the original code):

| Subagent | Dispatched | Files audited | Corpus rules cited |
|---|---|---|---|
| solidity-auditor | yes | 8 | signed-payload-must-bind-all-economic-fee-and-refund-fields, inconsistent-authorization-requirements-across-function-paths, on-behalf-of-user-account-parameter-bypass |
| functional-auditor | yes | 8 | — |

Round 2 (after the first fixes):

| Subagent | Dispatched | Files audited | Corpus rules cited |
|---|---|---|---|
| solidity-auditor | yes | 8 | on-behalf-of-user-account-parameter-bypass, insufficient-constructor-parameter-validation, configuration-setting-without-prerequisites-validation, custom-error-context-parameters, document-upgrade-strategy |
| functional-auditor | yes | 8 | — |

Round 3 (after the second fixes):

| Subagent | Dispatched | Files audited | Corpus rules cited |
|---|---|---|---|
| solidity-auditor | yes | 8 | on-behalf-of-user-account-parameter-bypass, configuration-setting-without-prerequisites-validation, custom-error-context-parameters |
| functional-auditor | yes | 8 | — |

Notes: in round 2 the functional reviewer assumed chain ID 5042 was Arc Testnet. 5042 is Arc mainnet (testnet is 5042002). It found no chain-specific values in the source, so its findings are not affected. This review is best-effort and is not a substitute for the Olympix audit.
