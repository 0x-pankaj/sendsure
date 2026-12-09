// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {NoPauseToken} from "./mocks/NoPauseToken.sol";

/// One section per finding of the Olympix BugPoCer report on commit 3da8e37, in the report's numbering.
/// Each test fails on the scanned code and passes on the fixed code.
contract OlympixFindingsTest is Base {
    function _requestChange(uint256 nonce) internal returns (uint64 pendingAt) {
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, nonce, validUntil);
        registry.requestChange(
            address(mandate), payeeRef, newPayee, nonce, validUntil, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );
        pendingAt = uint64(block.timestamp) + CHANGE_COOLDOWN;
    }

    // ------------------------------------------------------------------ 5.1.1 version reuse after revoke

    /// The report's attack path: pay under a matured change nobody finalised, revoke, re-open, and a new binder
    /// lands on the version the Mandate already paid. It must still need the first-payment co-sign.
    function test_511_ARebindAfterRevokeStillNeedsTheFirstPaymentCosign() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 pendingAt = _requestChange(77);
        vm.warp(pendingAt); // matured, and nobody calls finalizeChange

        Mandate.Claim memory paid = _claim(payeeRef, 100e6, "INV-001", 1);
        _cosign(mandate, paid);
        (Mandate.Outcome o1,) = _settle(mandate, paid, _signClaim(mandate, paid, NEW_PAYEE_PK));
        assertEq(uint256(o1), uint256(Mandate.Outcome.PAYABLE), "the co-signed payment to the new payout settles");

        vm.prank(approver);
        mandate.revokePayee(payeeRef);
        _openSlot(mandate, payeeRef);
        _bindWithSig(mandate, payeeRef, ATTACKER_PK, 4242);
        vm.warp(block.timestamp + FIRST_BIND_COOLDOWN);

        Mandate.Claim memory c = _claim(payeeRef, 1_500e6, "INV-ATTACK", 2);
        uint256 treasuryBefore = usdc.balanceOf(treasury);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, _signClaim(mandate, c, ATTACKER_PK));
        assertOutcome(o, r, Mandate.Outcome.ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
        assertEq(usdc.balanceOf(treasury), treasuryBefore, "nothing moved");
        assertEq(usdc.balanceOf(attacker), 0);
    }

    function test_511_RevokeWritesAMaturedChangeAndNeverReissuesAVersion() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 pendingAt = _requestChange(1);
        vm.warp(pendingAt);
        assertEq(registry.payeeOf(address(mandate), payeeRef).version, 2, "views report the matured change as version 2");
        assertEq(registry.bindingOf(address(mandate), payeeRef).version, 1, "storage is still at version 1");

        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(uint256(b.state), uint256(PayeeRegistry.State.REVOKED));
        assertEq(b.version, 3, "version 2 was written, then revoking moved on to 3");
        assertEq(b.payout, address(0));
        assertEq(b.pendingPayout, address(0));

        _openSlot(mandate, payeeRef);
        _bindWithSig(mandate, payeeRef, ATTACKER_PK, 1);
        assertEq(registry.payeeOf(address(mandate), payeeRef).version, 4, "the new binding gets a version never used before");
    }

    function test_511_RevokingAnUnboundInviteAlsoMovesTheVersionOn() public {
        _openSlot(mandate, payeeRef);
        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        assertEq(registry.bindingOf(address(mandate), payeeRef).version, 1);
    }

    // ------------------------------------------------------------------ 5.1.2 agent reopens revoked slots

    /// The report's attack path: the owner revokes a payee and a compromised agent re-opens the slot.
    function test_512_AnAgentCannotReopenARevokedSlot() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        vm.prank(owner);
        mandate.revokePayee(payeeRef);

        bytes32[] memory refs = _one(payeeRef);
        address[] memory keys = _inviteKeys(payeeRef);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.REVOKED));
        mandate.openSlots(refs, keys); // opening is only for slots never used
        vm.prank(agent);
        vm.expectRevert(Mandate.NotOwner.selector);
        mandate.reopenSlots(refs, keys);
        vm.prank(approver);
        vm.expectRevert(Mandate.NotOwner.selector);
        mandate.reopenSlots(refs, keys);
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.REVOKED));

        vm.prank(owner);
        mandate.reopenSlots(refs, keys);
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.OPEN));
    }

    function test_512_ReopenIsOnlyForRevokedSlots() public {
        bytes32[] memory refs = _one(payeeRef);
        address[] memory keys = _inviteKeys(payeeRef);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.NONE));
        mandate.reopenSlots(refs, keys);

        _openSlot(mandate, payeeRef);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.OPEN));
        mandate.reopenSlots(refs, keys);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.OPEN));
        mandate.openSlots(refs, keys); // and an open slot cannot be opened again with another key

        _bindWithSig(mandate, payeeRef, PAYEE_PK, 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.BOUND));
        mandate.reopenSlots(refs, keys);
    }

    // ------------------------------------------------------------------ 5.1.3 co-sign bound to what the approver saw

    /// The report's first scenario: the approver reviews (payee, version 1) and sends the co-sign. A revoke
    /// and a new bind land first.
    function test_513_ACosignForAnOldBindingIsRefusedAfterARebind() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 1_000e6, "INV-RACE-REBIND", 1);

        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        _openSlot(mandate, payeeRef);
        _bindWithSig(mandate, payeeRef, ATTACKER_PK, 9); // another address is bound now

        vm.prank(approver);
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(abi.encode(c), payee, 1);
        assertEq(mandate.cosignedBy(mandate.claimIdOf(c)), address(0), "nothing was recorded");

        vm.warp(block.timestamp + FIRST_BIND_COOLDOWN);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, _signClaim(mandate, c, ATTACKER_PK));
        assertOutcome(o, r, Mandate.Outcome.ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    /// The report's second scenario: a payout change matures between the review and the co-sign.
    function test_513_ACosignForAnOldBindingIsRefusedAfterAMaturedChange() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 1_000e6, "INV-RACE-CHANGE", 1);
        uint64 pendingAt = _requestChange(11);

        vm.prank(approver);
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(abi.encode(c), payee, 1); // refused while the change is pending

        vm.warp(pendingAt);
        vm.prank(approver);
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(abi.encode(c), payee, 1); // and once it has matured
        assertEq(usdc.balanceOf(newPayee), 0);

        // Only a co-sign for the address the approver now sees releases the payment.
        vm.prank(approver);
        mandate.cosign(abi.encode(c), newPayee, 2);
        (Mandate.Outcome o,) = _settle(mandate, c, _signClaim(mandate, c, NEW_PAYEE_PK));
        assertEq(uint256(o), uint256(Mandate.Outcome.PAYABLE));
        assertEq(usdc.balanceOf(newPayee), 1_000e6);
    }

    function test_513_ACosignMustNameTheCurrentBinding() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        bytes memory claim = abi.encode(_claim(payeeRef, 1_000e6, "INV-1", 1));

        vm.startPrank(approver);
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(claim, attacker, 1); // the wrong address
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(claim, payee, 2); // the wrong version
        mandate.freezePayee(payeeRef);
        vm.expectRevert(Mandate.BindingChanged.selector);
        mandate.cosign(claim, payee, 1); // a frozen payee
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ 5.2.2 check() and settle() disagree (our F-08)

    function _paidOnce() internal returns (Mandate.Claim memory next, bytes memory sig) {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory first = _claim(payeeRef, 100e6, "INV-1", 1);
        _cosign(mandate, first);
        _settle(mandate, first, _signClaim(mandate, first, PAYEE_PK));
        next = _claim(payeeRef, 200e6, "INV-2", 2);
        sig = _signClaim(mandate, next, PAYEE_PK);
    }

    /// The token blocklists the Mandate itself, the spender of the allowance.
    function test_522_ABlocklistedMandateIsRefusedNotReverted() public {
        (Mandate.Claim memory c, bytes memory sig) = _paidOnce();
        usdc.blacklist(address(mandate), true);

        (Mandate.Outcome o, Mandate.Reason r) = _check(mandate, c, sig);
        assertOutcome(o, r, Mandate.Outcome.REFUSED, Mandate.Reason.SPENDER_BLOCKLISTED);
        vm.expectEmit(true, true, true, true, address(mandate));
        emit Mandate.Refused(
            mandate.obligationIdOf(c.payeeRef, c.refHash), mandate.claimIdOf(c), Mandate.Reason.SPENDER_BLOCKLISTED, DECISION
        );
        (o, r) = _settle(mandate, c, sig);
        assertOutcome(o, r, Mandate.Outcome.REFUSED, Mandate.Reason.SPENDER_BLOCKLISTED);
        assertEq(usdc.balanceOf(payee), 100e6, "only the first payment");

        usdc.blacklist(address(mandate), false);
        (o,) = _settle(mandate, c, sig);
        assertEq(uint256(o), uint256(Mandate.Outcome.PAYABLE), "the same claim pays once the block is lifted");
    }

    /// The token is paused. The report added this second cause to our F-08.
    function test_522_APausedTokenIsRefusedNotReverted() public {
        (Mandate.Claim memory c, bytes memory sig) = _paidOnce();
        usdc.setPaused(true);

        (Mandate.Outcome o, Mandate.Reason r) = _check(mandate, c, sig);
        assertOutcome(o, r, Mandate.Outcome.REFUSED, Mandate.Reason.TOKEN_PAUSED);
        vm.expectEmit(true, true, true, true, address(mandate));
        emit Mandate.Refused(
            mandate.obligationIdOf(c.payeeRef, c.refHash), mandate.claimIdOf(c), Mandate.Reason.TOKEN_PAUSED, DECISION
        );
        (o, r) = _settle(mandate, c, sig);
        assertOutcome(o, r, Mandate.Outcome.REFUSED, Mandate.Reason.TOKEN_PAUSED);

        usdc.setPaused(false);
        (o,) = _settle(mandate, c, sig);
        assertEq(uint256(o), uint256(Mandate.Outcome.PAYABLE));
    }

    function test_522_ATokenWithoutPausedCountsAsNotPaused() public {
        NoPauseToken token = new NoPauseToken();
        vm.startPrank(owner);
        mandate.allowToken(address(token), true);
        mandate.setCaps(address(token), defaultCaps());
        vm.stopPrank();
        token.mint(treasury, 1_000e6);
        vm.prank(treasury);
        token.approve(address(mandate), 1_000e6);

        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        c.token = address(token);
        _cosign(mandate, c);
        (Mandate.Outcome o,) = _settle(mandate, c, _signClaim(mandate, c, PAYEE_PK));
        assertEq(uint256(o), uint256(Mandate.Outcome.PAYABLE));
        assertEq(token.balanceOf(payee), 100e6);
    }

    function test_522_TheNewReasonsAreAtTheEndOfTheList() public pure {
        // The web app mirrors this enum by position, so existing numbers must not move.
        assertEq(uint256(Mandate.Reason.NEEDS_COSIGN_ABOVE_THRESHOLD), 23);
        assertEq(uint256(Mandate.Reason.SPENDER_BLOCKLISTED), 24);
        assertEq(uint256(Mandate.Reason.TOKEN_PAUSED), 25);
    }

    // ------------------------------------------------------------------ 5.2.4 removed approver's co-signs revive

    function test_524_ARemovedApproversCosignsStayDeadWhenItIsReadded() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 1_000e6, "INV-REVIVE", 1);
        bytes memory sig = _signClaim(mandate, c, PAYEE_PK);
        _cosign(mandate, c);

        vm.prank(owner);
        mandate.setApprover(approver, false); // e.g. its key is suspected stolen
        (Mandate.Outcome o1,) = _settle(mandate, c, sig);
        assertEq(uint256(o1), uint256(Mandate.Outcome.ESCALATED), "ignored while removed");

        vm.prank(owner);
        mandate.setApprover(approver, true);
        (Mandate.Outcome o2, Mandate.Reason r2) = _settle(mandate, c, sig);
        assertOutcome(o2, r2, Mandate.Outcome.ESCALATED, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT);
        assertEq(usdc.balanceOf(payee), 0, "the old co-sign did not come back");

        _cosign(mandate, c); // a fresh look and a fresh co-sign
        (Mandate.Outcome o3,) = _settle(mandate, c, sig);
        assertEq(uint256(o3), uint256(Mandate.Outcome.PAYABLE));
    }

    function test_524_TheEpochOnlyMovesWhenAnApproverIsRemoved() public {
        address stranger = makeAddr("stranger");
        vm.startPrank(owner);
        mandate.setApprover(approver, true); // already one
        mandate.setApprover(stranger, false); // never was one
        assertEq(mandate.approverEpoch(approver), 0);
        assertEq(mandate.approverEpoch(stranger), 0);
        mandate.setApprover(approver, false);
        assertEq(mandate.approverEpoch(approver), 1);
        mandate.setApprover(approver, false); // already removed
        assertEq(mandate.approverEpoch(approver), 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ 5.2.1 public payeeRef, slot squatting (our F-05)

    /// The report's attack path: read the reference from the SlotOpened event and bind first. Without the
    /// invite key it now fails, so the invited payee is not locked out.
    function test_521_AWatcherCannotBindAnOpenSlot() public {
        _openSlot(mandate, payeeRef);

        // No invite signature, then one made with the attacker's own key.
        vm.prank(attacker);
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, "");
        bytes memory selfMade = _sig(ATTACKER_PK, registry.inviteDigest(address(mandate), payeeRef, attacker, 0));
        vm.prank(attacker);
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, selfMade);

        // The relayed path fails the same way.
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes memory bindSig =
            _sig(ATTACKER_PK, registry.bindDigest(address(mandate), payeeRef, attacker, bytes32(0), 0, 1, validUntil));
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        registry.bindWithSig(address(mandate), payeeRef, attacker, bytes32(0), 0, 1, validUntil, bindSig, selfMade);

        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.OPEN));
        _bindWithSig(mandate, payeeRef, PAYEE_PK, 1);
        assertEq(registry.payeeOf(address(mandate), payeeRef).payout, payee, "the invited payee binds");
    }

    /// An invite signature seen in a pending transaction cannot be used to bind another address.
    function test_521_AnInviteSignatureOnlyWorksForItsPayout() public {
        _openSlot(mandate, payeeRef);
        bytes memory payeesInvite = _inviteSig(mandate, payeeRef, payee);

        vm.prank(attacker);
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, payeesInvite);

        vm.prank(payee);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, payeesInvite);
        assertEq(registry.payeeOf(address(mandate), payeeRef).payout, payee);
    }

    /// Even when the payer re-opens a revoked slot with the same invite key, the old signature is dead.
    function test_521_AnInviteCannotBeReusedAfterRevokeAndReopen() public {
        _openSlot(mandate, payeeRef);
        bytes memory firstInvite = _inviteSig(mandate, payeeRef, payee);
        vm.prank(payee);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, firstInvite);
        assertEq(registry.bindingOf(address(mandate), payeeRef).inviteKey, address(0), "the key is spent");

        vm.prank(owner);
        mandate.revokePayee(payeeRef);
        _openSlot(mandate, payeeRef); // same key again

        vm.prank(payee);
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, firstInvite);

        bytes memory secondInvite = _inviteSig(mandate, payeeRef, payee);
        vm.prank(payee);
        registry.bind(address(mandate), payeeRef, bytes32(0), 0, secondInvite);
        assertEq(registry.payeeOf(address(mandate), payeeRef).payout, payee);
    }

    function test_521_EverySlotNeedsAnInviteKey() public {
        bytes32[] memory refs = _one(payeeRef);
        address[] memory keys = new address[](1); // a zero key
        vm.prank(owner);
        vm.expectRevert(PayeeRegistry.ZeroAddress.selector);
        mandate.openSlots(refs, keys);

        vm.prank(owner);
        vm.expectRevert(PayeeRegistry.BadInvite.selector);
        mandate.openSlots(refs, new address[](2)); // one reference, two keys

        _openSlot(mandate, payeeRef);
        assertEq(registry.bindingOf(address(mandate), payeeRef).inviteKey, vm.addr(_inviteKey(payeeRef)));

        // Attesting or revoking spends the key too.
        vm.prank(owner);
        mandate.attestPayee(payeeRef, makeAddr("exchangeDepositAddress"), 0);
        assertEq(registry.bindingOf(address(mandate), payeeRef).inviteKey, address(0));

        bytes32 other = keccak256("another-vendor");
        _openSlot(mandate, other);
        vm.prank(owner);
        mandate.revokePayee(other);
        assertEq(registry.bindingOf(address(mandate), other).inviteKey, address(0));
    }

    /// The struct hash below was computed with viem (an independent EIP-712 implementation) for the same
    /// values, so a wrong type string or field order in the contract fails here.
    function test_521_InviteDigestMatchesAnIndependentHasher() public view {
        bytes32 structHash = 0x038550a21c136fd58f2424117fc61c5688cf45769eef21818732176f13d8d857;
        bytes32 digest = registry.inviteDigest(
            0x1111111111111111111111111111111111111111,
            keccak256("vendor:test-vector"),
            0x3333333333333333333333333333333333333333,
            7
        );
        assertEq(digest, keccak256(abi.encodePacked("\x19\x01", registry.domainSeparator(), structHash)));
    }
}
