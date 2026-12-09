// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";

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
}
