// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {MandateFactory} from "../src/MandateFactory.sol";

/// Regression tests for the pre-audit review. Test names carry the finding ID from OLYMPIX_SUBMISSION.md.
/// Tests named `_OPEN_` document behaviour of a finding that is still open (they pass today and must be
/// revisited when that finding is resolved).
contract OlympixReviewTest is Base {
    Mandate.Outcome internal constant PAYABLE = Mandate.Outcome.PAYABLE;
    Mandate.Outcome internal constant ESCALATED = Mandate.Outcome.ESCALATED;

    function setUp() public override {
        super.setUp();
        _onboard(mandate, payeeRef, PAYEE_PK);
    }

    // ------------------------------------------------------------------ helpers

    /// Payee rotates its payout to `newPayee` (both keys sign); the change is pending afterwards.
    function _requestRotation(uint256 nonce) internal {
        uint64 until = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, nonce, until);
        registry.requestChange(
            address(mandate), payeeRef, newPayee, nonce, until, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );
    }

    // ================================================================== F-01 stale co-sign

    /// F-01: a co-sign given for the old payout must not authorise a payment to a rotated payout.
    function test_F01_CosignDoesNotSurvivePayoutRotation() public {
        Mandate.Claim memory c = _claim(payeeRef, 1_000e6, "INV-F01", 1);
        _cosign(mandate, c); // approver saw payout = payee
        _requestRotation(11);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);

        bytes memory sig = _signClaim(mandate, c, NEW_PAYEE_PK);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, sig);
        assertOutcome(o, r, ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
        assertEq(usdc.balanceOf(newPayee), 0, "nothing moves on a stale co-sign");

        // A fresh co-sign for the new payout releases the payment, to the new payout.
        _cosign(mandate, c);
        (o, r) = _settle(mandate, c, sig);
        assertOutcome(o, r, PAYABLE, Mandate.Reason.NONE);
        assertEq(usdc.balanceOf(newPayee), 1_000e6);
    }

    /// F-01: a co-sign must not carry over to an attested replacement after revoke and re-attest.
    function test_F01_CosignDoesNotSurviveRevokeAndAttest() public {
        Mandate.Claim memory c = _claim(payeeRef, 1_000e6, "INV-F01B", 1);
        _cosign(mandate, c);

        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        _openSlot(mandate, payeeRef);
        address vouched = makeAddr("vouchedWallet");
        vm.prank(owner);
        mandate.attestPayee(payeeRef, vouched, 0);
        vm.warp(block.timestamp + FIRST_BIND_COOLDOWN + 1);

        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, "");
        assertOutcome(o, r, ESCALATED, Mandate.Reason.NEEDS_COSIGN_ATTESTED_PAYEE);
        assertEq(usdc.balanceOf(vouched), 0);

        _cosign(mandate, c);
        (o, r) = _settle(mandate, c, "");
        assertOutcome(o, r, PAYABLE, Mandate.Reason.NONE);
        assertEq(usdc.balanceOf(vouched), 1_000e6);
    }

    /// F-01: a co-sign given while the payee is not bound must not attach itself to a later binding.
    function test_F01_CosignBeforeBindingDoesNotApplyToLaterBinding() public {
        bytes32 ref2 = keccak256(abi.encode(SALT, "vendor:late-joiner"));
        Mandate.Claim memory c = _claim(ref2, 500e6, "INV-F01C", 1);
        _cosign(mandate, c); // payee has no slot yet

        _openSlot(mandate, ref2);
        _bindWithSig(mandate, ref2, NEW_PAYEE_PK, 77);
        vm.warp(block.timestamp + FIRST_BIND_COOLDOWN);

        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, _signClaim(mandate, c, NEW_PAYEE_PK));
        assertOutcome(o, r, ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
    }

    /// F-01: a revoked co-sign stays revoked, and a co-sign on an unchanged binding still works.
    function test_F01_RevokedCosignStaysRevokedAndNormalCosignStillWorks() public {
        Mandate.Claim memory c = _claim(payeeRef, 700e6, "INV-F01D", 1);
        bytes memory sig = _signClaim(mandate, c, PAYEE_PK);
        _cosign(mandate, c);
        bytes32 claimId = mandate.claimIdOf(c);
        vm.prank(approver);
        mandate.revokeCosign(claimId);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, sig);
        assertOutcome(o, r, ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);

        _cosign(mandate, c);
        (o, r) = _settle(mandate, c, sig);
        assertOutcome(o, r, PAYABLE, Mandate.Reason.NONE);
        assertEq(usdc.balanceOf(payee), 700e6);
    }

    // ================================================================== F-02 cancelChange after maturity

    /// F-02: once the cooldown has passed, the former payout cannot cancel the change and take its place back.
    function test_F02_FormerPayoutCannotCancelAnEffectiveChange() public {
        _requestRotation(21);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);

        vm.prank(payee);
        vm.expectRevert(abi.encodeWithSignature("ChangeAlreadyEffective()"));
        registry.cancelChange(address(mandate), payeeRef);

        PayeeRegistry.PayeeInfo memory p = registry.payeeOf(address(mandate), payeeRef);
        assertEq(p.payout, newPayee, "the new payout stays in force");
        assertEq(p.version, 2);
    }

    /// F-02: the org cannot cancel an effective change either (it would roll back the payout version).
    function test_F02_OrgCannotCancelAnEffectiveChange() public {
        _requestRotation(22);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);

        vm.prank(approver);
        vm.expectRevert(abi.encodeWithSignature("ChangeAlreadyEffective()"));
        mandate.cancelPayeeChange(payeeRef);
        assertEq(registry.payeeOf(address(mandate), payeeRef).payout, newPayee);
    }

    /// F-02: cancelling still works for the payout and the org until the very last second of the cooldown.
    function test_F02_CancelStillWorksWhileTheChangePending() public {
        _requestRotation(23);
        vm.warp(block.timestamp + CHANGE_COOLDOWN - 1);
        vm.prank(payee);
        registry.cancelChange(address(mandate), payeeRef);
        assertFalse(registry.payeeOf(address(mandate), payeeRef).changePending);

        _requestRotation(24);
        vm.warp(block.timestamp + CHANGE_COOLDOWN - 1);
        vm.prank(owner);
        mandate.cancelPayeeChange(payeeRef);
        vm.warp(block.timestamp + 10);
        assertEq(registry.payeeOf(address(mandate), payeeRef).payout, payee);
        assertEq(registry.payeeOf(address(mandate), payeeRef).version, 1);
    }

    // ================================================================== F-03 setRealAccount stale authorisation

    /// F-03: after the cooldown only the new payout may set the real-account commitment.
    function test_F03_OnlyEffectivePayoutSetsRealAccount() public {
        _requestRotation(31);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);
        bytes32 commit = keccak256("solana:new-owner-account");
        uint8 offchain = registry.PROOF_OFFCHAIN_SIGNATURE();

        vm.prank(payee);
        vm.expectRevert(PayeeRegistry.NotPayout.selector);
        registry.setRealAccount(address(mandate), payeeRef, commit, offchain);

        vm.prank(newPayee);
        registry.setRealAccount(address(mandate), payeeRef, commit, offchain);
        assertEq(registry.bindingOf(address(mandate), payeeRef).realAccountCommit, commit);
        assertEq(registry.bindingOf(address(mandate), payeeRef).payout, newPayee, "change is written to storage");
    }

    // ================================================================== F-04 setAnchors on an effective change

    /// F-04: anchors set after a change took effect are kept and visible; they are not wiped later.
    function test_F04_AnchorsSetAfterMaturityAreNotLost() public {
        _requestRotation(41);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);

        uint8 confirmed = registry.ANCHOR_PAYER_CONFIRMED();
        vm.prank(owner);
        mandate.setPayeeAnchors(payeeRef, confirmed);
        assertEq(registry.payeeOf(address(mandate), payeeRef).anchors, 1, "view shows the anchor");

        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.payout, newPayee, "the matured change is written first");
        assertEq(b.anchors, 1, "and the anchor sticks to the effective payout");
    }

    // ================================================================== F-05 invite is public once opened (OPEN)

    /// F-05 (open): anyone who reads the public slot reference can bind it first. The first payment to
    /// the squatter's address still needs a human co-sign, and the org can revoke and re-open.
    function test_F05_OPEN_PublicSlotCanBeBoundByAnyone() public {
        bytes32 ref2 = keccak256(abi.encode(SALT, "vendor:invited"));
        _openSlot(mandate, ref2);

        vm.prank(attacker);
        registry.bind(address(mandate), ref2, bytes32(0), 0);
        assertEq(registry.payeeOf(address(mandate), ref2).payout, attacker);

        uint64 until = uint64(block.timestamp + 1 days);
        bytes memory lateSig =
            _sig(NEW_PAYEE_PK, registry.bindDigest(address(mandate), ref2, newPayee, bytes32(0), 0, 5, until));
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.BOUND));
        registry.bindWithSig(address(mandate), ref2, newPayee, bytes32(0), 0, 5, until, lateSig);

        vm.warp(block.timestamp + FIRST_BIND_COOLDOWN);
        Mandate.Claim memory c = _claim(ref2, 100e6, "INV-F05", 1);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, _signClaim(mandate, c, ATTACKER_PK));
        assertOutcome(o, r, ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    // ================================================================== F-06 ownership acceptance

    /// F-06: an address that became an agent while its ownership transfer was pending cannot accept ownership.
    function test_F06_PendingOwnerWhoBecameAgentCannotAccept() public {
        address next = makeAddr("nextOwner");
        vm.startPrank(owner);
        mandate.transferOwnership(next);
        mandate.setAgent(next, true);
        vm.stopPrank();

        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Mandate.RoleConflict.selector, next));
        mandate.acceptOwnership();
        assertEq(mandate.owner(), owner);
        assertFalse(mandate.isAgent(owner));
    }

    /// F-06: a normal two-step handover still works.
    function test_F06_NormalOwnershipHandoverStillWorks() public {
        address next = makeAddr("nextOwner");
        vm.prank(owner);
        mandate.transferOwnership(next);
        vm.prank(next);
        mandate.acceptOwnership();
        assertEq(mandate.owner(), next);
        assertEq(mandate.pendingOwner(), address(0));
    }

    // ================================================================== F-07 revoke clears the account commitment

    /// F-07: revoking a binding also clears the real-account commitment, so a replacement starts clean.
    function test_F07_RevokeClearsRealAccountCommitment() public {
        bytes32 commit = keccak256("solana:old-vendor-account");
        uint8 offchain = registry.PROOF_OFFCHAIN_SIGNATURE();
        vm.prank(payee);
        registry.setRealAccount(address(mandate), payeeRef, commit, offchain);

        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.realAccountCommit, bytes32(0));
        assertEq(b.realProofType, 0);

        _openSlot(mandate, payeeRef);
        vm.prank(owner);
        mandate.attestPayee(payeeRef, makeAddr("replacement"), 0);
        b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.realAccountCommit, bytes32(0), "attested replacement inherits nothing");
        assertEq(b.realProofType, 0);
    }

    // ================================================================== F-08 spender blocklist (OPEN)

    /// F-08 (open): if the token rejects the Mandate itself as spender, check() still says PAYABLE and
    /// settle() reverts instead of emitting a decision. No funds move.
    function test_F08_OPEN_SpenderBlocklistNotReportedByCheck() public {
        Mandate.Claim memory c = _claim(payeeRef, 300e6, "INV-F08", 1);
        bytes memory sig = _signClaim(mandate, c, PAYEE_PK);
        _cosign(mandate, c);

        vm.mockCallRevert(
            address(usdc),
            abi.encodeWithSelector(IERC20.transferFrom.selector, treasury, payee, c.amount),
            "Blacklistable: account is blacklisted"
        );
        (Mandate.Outcome o, Mandate.Reason r) = _check(mandate, c, sig);
        assertOutcome(o, r, PAYABLE, Mandate.Reason.NONE);

        vm.prank(agent);
        vm.expectRevert();
        mandate.settle(abi.encode(c), sig, DECISION);
        assertEq(usdc.balanceOf(payee), 0);
    }

    // ================================================================== F-18 factory registry validation

    /// F-18: a factory cannot be deployed against a zero or code-less registry (it could never create a Mandate).
    function test_F18_FactoryRejectsMissingRegistry() public {
        vm.expectRevert(MandateFactory.BadRegistry.selector);
        new MandateFactory(PayeeRegistry(address(0)));

        vm.expectRevert(MandateFactory.BadRegistry.selector);
        new MandateFactory(PayeeRegistry(makeAddr("plainAccount")));
    }

    /// F-18: a factory built on a real registry still works.
    function test_F18_FactoryWithRealRegistryStillCreatesMandates() public {
        MandateFactory f = new MandateFactory(registry);
        assertEq(address(f.registry()), address(registry));
        assertTrue(f.implementation() != address(0));
    }

    // ================================================================== F-21 registry factory link validation

    /// F-21: the one-time factory link must point at a factory built on this very registry.
    function test_F21_SetFactoryRejectsForeignOrCodelessFactory() public {
        PayeeRegistry fresh = new PayeeRegistry(address(usdc));

        vm.expectRevert(PayeeRegistry.BadFactory.selector);
        fresh.setFactory(makeAddr("plainAccount"));

        // a real factory, but built on a different registry
        vm.expectRevert(PayeeRegistry.BadFactory.selector);
        fresh.setFactory(address(factory));

        MandateFactory own = new MandateFactory(fresh);
        fresh.setFactory(address(own));
        assertEq(fresh.factory(), address(own));
    }
}
