# SendSure: context for the Olympix scan

> **Update, Dec 10, 2026.** Olympix scanned `3da8e37` on Dec 7. Our answer to each finding, with the fixes, is
> [`OLYMPIX_RESPONSE.md`](https://github.com/0x-pankaj/sendsure/blob/olympix-fixes/OLYMPIX_RESPONSE.md) on the
> branch `olympix-fixes`. This page describes `3da8e37`, before those fixes.

This page is for the Olympix scan of commit [`3da8e37`][tree] (branch `olympix-scan`). Every code link
below points at that commit. It covers what the intake asks for: design docs, privileged roles, external
integrations, risky choices kept on purpose, and past reviews.

## Scope and build

- **In scope:** `contracts/src/` at 3da8e37: [`Mandate.sol`][mandate] (613 lines),
  [`PayeeRegistry.sol`][registry] (486), [`MandateFactory.sol`][factory] (44) and
  [`interfaces/IFiatTokenBlocklist.sol`][blocklist].
- **Not in scope:** `contracts/lib` (OpenZeppelin v5.7.0 and forge-std v1.16.2, unmodified submodules),
  `contracts/test`, `contracts/script`, and everything outside `contracts/` (the web app and the ERP
  integrations).
- **Build:** Foundry, solc 0.8.30, EVM `cancun`, optimizer on (200 runs). A clean clone builds and passes
  64 of 64 tests (checked Dec 4, 2026, with Forge 1.7.1):

  ```bash
  git clone https://github.com/0x-pankaj/sendsure && cd sendsure
  git checkout 3da8e378526bc7a59ccc0ec2f64c63b2378ecc85
  git submodule update --init && cd contracts && forge test
  ```

- **Deployed:** on Arc mainnet (chain 5042) since Oct 17, 2026, from source commit `80c82a4`, verified on
  Sourcify ([`deployments/arc-mainnet.json`][deploy]). Its contracts are identical to `06c2baf`, the parent
  of 3da8e37. 3da8e37 adds the 10 fixes from the review below, and those are not deployed yet.

## Design docs

- [`contracts/README.md`][readme]: what `settle()` checks, what the tests prove, and known limits.
- The NatSpec in the three contracts. The [Mandate header][mandate-header] lists the payment rules.
- [`OLYMPIX_SUBMISSION.md`][report], section 1: the behavior changes made by the 10 fixes.
- [`PLAN.md`][plan]: the build log, one row per task, with how each one was checked.

In short: a payer's wallet (the treasury) gives its Mandate a capped USDC allowance, and payees prove their
own payout address in the PayeeRegistry. SendSure's agent can ask the Mandate to pay a claim, but
[`settle()`][settle] pays only when every rule in [`_evaluate`][evaluate] passes. [`check()`][check] runs
the same rules as a dry run.

**Out of date at 3da8e37.** Please read these as corrected:

- **The `payeeRef` is not a secret.** [`contracts/README.md`][readme-invite] calls it "unguessable", and the
  NatSpec above [`PayeeRegistry.openSlots`][registry-openslots] calls it "the invite secret". But
  `openSlots` emits it in `SlotOpened`. This is F-05 (below).
- **"Testnet only".** [`contracts/README.md`][readme-status] still says "Testnet only" and "Deployment to Arc
  testnet is next", and so does the [root README][root-readme]. The contracts have been on Arc mainnet since
  Oct 17, 2026. They are still not audited.
- **Open decisions.** [`OLYMPIX_SUBMISSION.md`][report] asks for decisions on F-05, F-08 and F-11. They are
  below.

## Privileged roles

| Role | Held by, in orgs the SendSure app creates | Can | Cannot |
|---|---|---|---|
| Registry deployer | `0x000E2DD8c423637Ce7AFb28559419080b3c34b05` | Call [`setFactory`][setfactory] once (done at deploy). The registry has no admin and no proxy. | Do anything else |
| Factory | No owner | Anyone can call [`createMandate`][createmandate]: it clones the Mandate and registers the clone with the registry. | |
| Mandate owner | The payer's own wallet, which is also the treasury | Set caps, allowed tokens, agents, approvers and the treasury. Hand over ownership (two steps). Call [`attestPayee`][attest], set anchors, unfreeze, unpause. Do anything an approver can. Open slots. | Change a payee's proven payout. It can revoke the payee and attest another address, but that address is ATTESTED, so every payment to it needs a co-sign. That co-sign is not independent of the owner: the owner appoints the approvers and can be one itself (added Dec 10, 2026, after Olympix finding 5.1.4). |
| Approver (1 to 3) | Addresses the payer picks. The app refuses SendSure's agents here. | Call [`cosign`][cosign], which counts only for the payout and binding version it was given for. Revoke its own co-sign. Freeze or revoke a payee, cancel a pending payout change, pause. | Unpause, unfreeze, or change caps or roles |
| Agent | SendSure's server agent `0x59f34EBD58571F98267b6CDbA0dC478BeB05035B`, the only agent in mainnet orgs | Call [`settle`][settle] (it pays only when every rule passes), [`openSlots`][openslots] (which can also re-open a revoked slot), [`anchor`][anchor] (the decision log's head) and [`recordScreening`][screening] | Change caps, tokens, roles, the treasury or a bound payout |
| Payee | The payout key itself | Call [`bind` or `bindWithSig`][bind] on an open slot. [`requestChange`][requestchange] with the old and the new key. [`cancelChange`][cancelchange] while the cooldown runs. [`setRealAccount`][realaccount]. [`submitClaim` and `withdrawClaim`][submitclaim], for smart accounts that cannot sign. | |
| Treasury | The payer's wallet | Grant the Mandate a capped USDC allowance. The money stays in this wallet until `settle()`. | It is not a role in the contracts |
| Relayer | SendSure's `0x51c38105b546bE9BD7cD420743778Dc74f89Cf19` | Pay the gas for open functions: `createMandate` (after checking the payer's signature off-chain), USDC permits, `bindWithSig` | Holds no role in any contract |

## External integrations

- **USDC on Arc** at `0x3600000000000000000000000000000000000000`, Circle's FiatToken. On Arc, USDC is also
  the native gas token. This address is its 6-decimal ERC-20 view, and the contracts use only that view.
  - The Mandate calls `allowance`, `balanceOf` and `transferFrom` (through SafeERC20).
  - It calls `isBlacklisted` for the payout and the treasury ([`_evaluate`][evaluate-blocklist]).
  - The registry calls `isBlacklisted` when a payout is bound, attested or changed
    ([`_checkPayout`][checkpayout]).
- **OpenZeppelin v5.7.0:** `EIP712`, `ECDSA.tryRecover`, `SafeERC20`, `ReentrancyGuard`, `Initializable` and
  `Clones`.
- **Nothing else on-chain:** no oracles, bridges, price feeds, proxies or other protocols. The only other
  external calls are between the three contracts.
- **Signatures:** EIP-712 from EOAs for claims, binds and payout changes, with nonces and expiry times.
  There is no ERC-1271. Smart-account payees (passkeys) act by sending the transaction themselves (`bind`,
  `submitClaim`).
- **Off-chain, not in scope:** SendSure's server and AI agent choose what to submit.
  - `decisionHash` in `settle()` is the head of the agent's hash-chained decision log, and `anchor()`
    records it on-chain.
  - The flat `settle(bytes,bytes,bytes32)` ABI is for the Circle CLI, which passes every argument as a
    string.

## Kept on purpose

**Accepted from the review (decided Dec 2, 2026):**

- **F-10, fixed budget periods.** Up to twice a period cap can be paid across a period boundary. The
  per-claim max and the allowance still bound each payment.
- **F-11, one owner key, no timelock.** The owner is the payer's own wallet, and nothing requires a multisig.
  The report's "use a multisig as owner" is advice that the app does not enforce. A stolen owner key can
  raise caps, add its own agent and approver, and pay out up to the treasury's allowance. The allowance is
  the real limit. In orgs the app creates, the owner and the treasury are the same wallet.
- **F-12, a token without `isBlacklisted`.** Its claims revert. Only the owner can allow a token, and orgs
  the app creates allow only USDC.
- **F-13, `periodStart` and `periodEnd`.** They are signed but only checked for order: they are labels for
  the payer's books.
- **F-20, errors without values.** Adding values would change the ABI that the web app decodes.

**Design choices:**

- **`settle()` does not revert when a rule fails.** It emits `Refused`, `Escalated` or `AlreadySettled` and
  moves nothing, so every decision leaves a trace. A revert inside the token call still reverts (see F-08).
- **The owner can revoke a payee and attest another address.** That address is ATTESTED (see the roles
  table).
- **Nothing is upgradeable.** A fix means a new registry and factory, and payees bind again.
- **Anyone can call `createMandate`.** A Mandate pays nothing until its treasury grants it an allowance.

**App settings an auditor may ask about.** The web app sets these, not the contracts:

- **`firstBindCooldown` is 0.** A new binding is active at once, and its first payment still needs a
  co-sign.
- **SendSure's agent** is an agent in every org the app creates.
- **The change cooldown** is a whole number of days from 1 to 30. The contract allows 1 to 30 days.
- **Mainnet beta limits:**
  - The server creates no test orgs.
  - Caps can be at most 10 USDC a claim, 50 per payee and 100 per org per period, and the co-sign
    threshold at most 5.
  - Periods are at least 30 days. The contract's minimum is 1 hour.
  - The agent refuses to pay from an org outside these limits, or from one whose allowance is above 100
    USDC, and never pays more than 10 USDC a bill.
  - An owner can still raise caps on-chain. The agent then stops paying from that org.

## Open in 3da8e37, and what we decided (Dec 2, 2026)

- **F-05, the invite race** (rated Medium; one reviewer said Critical). Anyone watching `SlotOpened` can
  bind an open slot before the real payee.
  - **Fix after this scan:** a one-time invite key. `openSlots` stores the key's address, and binding needs
    its signature over the org, the `payeeRef` and the payout.
  - **Until then:** the first payment to any new binding needs an approver's co-sign. Since Dec 2 the app's
    co-sign screen shows the payout address and asks the approver to confirm it with the vendor first.
- **F-08, the Mandate itself on the blocklist.** If the token blocklists the Mandate, `check()` can say
  payable while `settle()` reverts and moves nothing.
  - **Fix after this scan:** check `isBlacklisted(address(this))` in `_evaluate`, with one new `Reason` added
    at the end of the enum. The web app's list of reasons changes with it.

Both fixes will go on a branch off 3da8e37, together with the fixes for Olympix's findings. Then we deploy a
new PayeeRegistry and MandateFactory. We would be glad if Olympix could look at that diff too.

## Past reviews

- **No external audit.**
- **Arc Studio pre-audit review, Dec 1 to 2, 2026:** Arc Studio's Smart Contract mode, an AI review in three
  rounds plus Slither.
  - Result: 21 findings. 10 fixed, 5 accepted, 4 Slither false positives, 2 open.
  - Report: [`OLYMPIX_SUBMISSION.md`][report]. Fixes: [the diff from `06c2baf`][fixes].
  - 17 new tests: [`test/OlympixReview.t.sol`][review-tests].
- **Our pre-deploy review, Sep 29, 2026:** see "Known limits" and "Status" in
  [`contracts/README.md`][readme-limits].
- **An audit of an earlier sketch, Sep 27, 2026** ([`prior-work/horos-spike/AUDIT.md`][horos]).
  - It found six attacks on a different, earlier contract, not these ones.
  - They are why the contracts were written new.
  - [`test/Mandate.t.sol`][mandate-tests] shows that all six are refused.

We will answer questions in the Olympix Telegram group.

[tree]: https://github.com/0x-pankaj/sendsure/tree/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85
[mandate]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol
[mandate-header]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L13-L28
[settle]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L271
[check]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L310
[cosign]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L323
[submitclaim]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L344-L367
[anchor]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L373
[screening]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L381
[openslots]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L387
[attest]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L407
[evaluate]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L507-L572
[evaluate-blocklist]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/Mandate.sol#L534-L536
[registry]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol
[setfactory]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L162
[registry-openslots]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L195-L197
[bind]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L265-L289
[requestchange]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L303
[cancelchange]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L340
[realaccount]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L360
[checkpayout]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/PayeeRegistry.sol#L470-L474
[factory]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/MandateFactory.sol
[createmandate]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/MandateFactory.sol#L33
[blocklist]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/src/interfaces/IFiatTokenBlocklist.sol
[readme]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/README.md
[readme-limits]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/README.md#L56-L72
[readme-invite]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/README.md#L58
[readme-status]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/README.md#L68-L72
[root-readme]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/README.md#L12
[report]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/OLYMPIX_SUBMISSION.md
[fixes]: https://github.com/0x-pankaj/sendsure/compare/06c2baf6d4a23d7e6ebae46b35539c53d77ab166...3da8e378526bc7a59ccc0ec2f64c63b2378ecc85
[review-tests]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/test/OlympixReview.t.sol
[mandate-tests]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/contracts/test/Mandate.t.sol
[deploy]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/deployments/arc-mainnet.json
[plan]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/PLAN.md
[horos]: https://github.com/0x-pankaj/sendsure/blob/3da8e378526bc7a59ccc0ec2f64c63b2378ecc85/prior-work/horos-spike/AUDIT.md
