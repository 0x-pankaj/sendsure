// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {ReenteringToken} from "./mocks/ReenteringToken.sol";

/// Limits, set-up checks and edge cases of the state machine. Written after the Olympix mutation run, which
/// showed that the tests did not pin the published constants, the set-up checks or the timing boundaries.
contract BoundariesTest is Base {
    function _requestChange(uint256 nonce) internal returns (uint64 pendingAt) {
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, nonce, validUntil);
        registry.requestChange(
            address(mandate), payeeRef, newPayee, nonce, validUntil, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );
        pendingAt = uint64(block.timestamp) + CHANGE_COOLDOWN;
    }

    // ------------------------------------------------------------------ published constants

    function test_PublishedConstants() public view {
        assertEq(registry.MAX_FIRST_BIND_COOLDOWN(), 1 days);
        assertEq(registry.MIN_CHANGE_COOLDOWN(), 1 days);
        assertEq(registry.MAX_CHANGE_COOLDOWN(), 30 days);
        assertEq(registry.ANCHOR_PAYER_CONFIRMED(), 1);
        assertEq(registry.ANCHOR_DOMAIN_PROOF(), 2);
        assertEq(registry.ANCHOR_PRIOR_PAYMENT(), 4);
        assertEq(registry.PROOF_NONE(), 0);
        assertEq(registry.PROOF_EVM_SIGNATURE(), 1);
        assertEq(registry.PROOF_OFFCHAIN_SIGNATURE(), 2);
        assertEq(registry.PROOF_PAYER_ATTESTED(), 3);
        assertEq(mandate.TIER_PRODUCTION(), 1);
        assertEq(mandate.TIER_SANDBOX(), 2);
        assertEq(mandate.MIN_PERIOD_LENGTH(), 1 hours);
    }

    // ------------------------------------------------------------------ set-up checks

    function test_CooldownsMustBeInsideTheRegistrysBounds() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.firstBindCooldown = 1 days; // the longest allowed
        factory.createMandate(p);
        p.firstBindCooldown = 1 days + 1;
        vm.expectRevert(PayeeRegistry.BadCooldown.selector);
        factory.createMandate(p);

        p.firstBindCooldown = 0; // none at all is allowed
        p.changeCooldown = 1 days; // the shortest allowed
        factory.createMandate(p);
        p.changeCooldown = 1 days - 1;
        vm.expectRevert(PayeeRegistry.BadCooldown.selector);
        factory.createMandate(p);

        p.changeCooldown = 30 days; // the longest allowed
        factory.createMandate(p);
        p.changeCooldown = 30 days + 1;
        vm.expectRevert(PayeeRegistry.BadCooldown.selector);
        factory.createMandate(p);
    }

    function test_InitRefusesAMissingOwnerOrTreasury() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.owner = address(0);
        vm.expectRevert(Mandate.ZeroAddress.selector);
        factory.createMandate(p);

        p = _params(defaultCaps());
        p.treasury = address(0);
        vm.expectRevert(Mandate.ZeroAddress.selector);
        factory.createMandate(p);
    }

    function test_InitRefusesMissingRolesTokensOrCaps() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.agents = new address[](0);
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);

        p = _params(defaultCaps());
        p.approvers = new address[](0);
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);

        p = _params(defaultCaps());
        p.tokens = new address[](0);
        p.caps = new Mandate.Caps[](0);
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);

        p = _params(defaultCaps());
        p.caps = new Mandate.Caps[](2); // two caps for one token
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);
    }

    function test_InitChecksThePeriodLengthAndTheTier() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.periodLength = 1 hours - 1;
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);
        p.periodLength = 1 hours; // the shortest allowed
        assertEq(Mandate(factory.createMandate(p)).periodLength(), 1 hours);

        p = _params(defaultCaps());
        p.tier = 0;
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);
        p.tier = 3;
        vm.expectRevert(Mandate.BadInit.selector);
        factory.createMandate(p);
        p.tier = 2; // a sandbox org
        assertEq(Mandate(factory.createMandate(p)).tier(), 2);
    }

    // ------------------------------------------------------------------ bindings

    function test_AnAttestedBindingWaitsOutTheFirstBindCooldown() public {
        address attested = makeAddr("exchangeDepositAddress");
        _openSlot(mandate, payeeRef);
        vm.prank(owner);
        mandate.attestPayee(payeeRef, attested, 0);
        PayeeRegistry.PayeeInfo memory p = registry.payeeOf(address(mandate), payeeRef);
        assertEq(p.activeAt, block.timestamp + FIRST_BIND_COOLDOWN);
        assertEq(uint256(p.tier), uint256(PayeeRegistry.Tier.ATTESTED));

        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        _cosign(mandate, c);
        (Mandate.Outcome o, Mandate.Reason r) = _settle(mandate, c, "");
        assertOutcome(o, r, Mandate.Outcome.REFUSED, Mandate.Reason.PAYEE_COOLDOWN);
    }

    function test_APayeeCannotClaimAPayerAttestedOrUnknownProofType() public {
        _openSlot(mandate, payeeRef);
        bytes memory invite = _inviteSig(mandate, payeeRef, payee);
        vm.startPrank(payee);
        vm.expectRevert(PayeeRegistry.BadProofType.selector);
        registry.bind(address(mandate), payeeRef, keccak256("real-account"), 3, invite);
        vm.expectRevert(PayeeRegistry.BadProofType.selector);
        registry.bind(address(mandate), payeeRef, keccak256("real-account"), 4, invite);
        registry.bind(address(mandate), payeeRef, keccak256("real-account"), 2, invite);
        vm.stopPrank();
        assertEq(registry.bindingOf(address(mandate), payeeRef).realProofType, 2);
    }

    function test_AnchorsAndRealAccountNeedABoundOrFrozenBinding() public {
        bytes32 openRef = keccak256("still-open");
        _openSlot(mandate, openRef);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.OPEN));
        mandate.setPayeeAnchors(openRef, 1);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.OPEN));
        mandate.setPayeeRealAccount(openRef, keccak256("real-account"));
        vm.stopPrank();

        _onboard(mandate, payeeRef, PAYEE_PK);
        vm.prank(approver);
        mandate.freezePayee(payeeRef);
        vm.startPrank(owner);
        mandate.setPayeeAnchors(payeeRef, 3); // both are allowed while frozen
        mandate.setPayeeRealAccount(payeeRef, keccak256("real-account"));
        vm.stopPrank();
        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.anchors, 3);
        assertEq(b.realAccountCommit, keccak256("real-account"));
    }

    function test_RevokeNeedsSomethingToRevoke() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.NONE));
        mandate.revokePayee(payeeRef); // never opened

        _openSlot(mandate, payeeRef);
        vm.startPrank(owner);
        mandate.revokePayee(payeeRef); // an open invite can be withdrawn
        vm.expectRevert(abi.encodeWithSelector(PayeeRegistry.BadState.selector, PayeeRegistry.State.REVOKED));
        mandate.revokePayee(payeeRef); // but not twice
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ payout changes and time

    function test_AChangeIsFinalisedOnlyOnceMature_AndBumpsTheStoredVersion() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 pendingAt = _requestChange(1);

        vm.warp(pendingAt - 1);
        vm.expectRevert(PayeeRegistry.ChangeNotMature.selector);
        registry.finalizeChange(address(mandate), payeeRef);

        vm.warp(pendingAt + 1);
        registry.finalizeChange(address(mandate), payeeRef);
        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.payout, newPayee);
        assertEq(b.version, 2);
        assertEq(b.activeAt, pendingAt);
        assertEq(b.pendingPayout, address(0));
        assertEq(b.pendingAt, 0);
    }

    function test_AChangeCanBeFinalisedAtTheExactMomentItMatures() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 pendingAt = _requestChange(1);
        vm.warp(pendingAt);
        registry.finalizeChange(address(mandate), payeeRef);
        assertEq(registry.bindingOf(address(mandate), payeeRef).payout, newPayee);
    }

    function test_APendingChangeIsNotAppliedEarlyByOtherCalls() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 pendingAt = _requestChange(1);
        vm.warp(pendingAt - 1);
        vm.prank(owner);
        mandate.setPayeeAnchors(payeeRef, 1); // runs the same "write a matured change" step first
        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.payout, payee, "still the old payout");
        assertEq(b.version, 1);
        assertEq(b.pendingPayout, newPayee, "the change is still pending");
        assertEq(b.anchors, 1);
    }

    function test_PeriodsAreCountedFromTheMandatesStart() public {
        uint256 start = block.timestamp;
        assertEq(mandate.currentPeriod(), 0);
        vm.warp(start + PERIOD - 1);
        assertEq(mandate.currentPeriod(), 0);
        vm.warp(start + PERIOD);
        assertEq(mandate.currentPeriod(), 1);
        vm.warp(start + 3 * uint256(PERIOD) + PERIOD / 2);
        assertEq(mandate.currentPeriod(), 3);
    }

    // ------------------------------------------------------------------ re-entrancy

    /// A token that is allowed, and is even an agent, calls settle() again from inside its transferFrom.
    function test_SettleCannotBeReentered() public {
        ReenteringToken token = new ReenteringToken();
        vm.startPrank(owner);
        mandate.allowToken(address(token), true);
        mandate.setCaps(address(token), defaultCaps());
        mandate.setAgent(address(token), true);
        vm.stopPrank();
        token.mint(treasury, 10_000e6);
        vm.prank(treasury);
        token.approve(address(mandate), 10_000e6);

        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory first = _claim(payeeRef, 100e6, "INV-1", 1);
        first.token = address(token);
        Mandate.Claim memory second = _claim(payeeRef, 200e6, "INV-2", 2);
        second.token = address(token);
        _cosign(mandate, first);
        token.arm(address(mandate), abi.encode(second), _signClaim(mandate, second, PAYEE_PK));

        (Mandate.Outcome o,) = _settle(mandate, first, _signClaim(mandate, first, PAYEE_PK));
        assertEq(uint256(o), uint256(Mandate.Outcome.PAYABLE));
        assertTrue(token.tried(), "the token called back into settle()");
        assertTrue(token.blocked(), "and that call was refused");
        assertEq(token.balanceOf(payee), 100e6, "only the first claim was paid");
        assertFalse(mandate.settled(mandate.obligationIdOf(second.payeeRef, second.refHash)));
    }
}
