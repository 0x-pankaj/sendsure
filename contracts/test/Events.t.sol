// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {MandateFactory} from "../src/MandateFactory.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";

/// Every decision and every change leaves its event, with the right values. The web app, the indexer and the
/// books read these events, so a missing one is a silent failure. Written after the Olympix mutation run,
/// which showed that no test noticed a deleted `emit`.
contract EventsTest is Base {
    bytes32 internal constant REAL_ACCOUNT_SET = keccak256("RealAccountSet(address,bytes32,bytes32,uint8)");

    function _expect(address emitter) internal {
        vm.expectEmit(true, true, true, true, emitter);
    }

    function _countLogs(Vm.Log[] memory logs, bytes32 topic0) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == topic0) n++;
        }
    }

    function _requestChange(uint256 nonce) internal {
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, nonce, validUntil);
        _expect(address(registry));
        emit PayeeRegistry.ChangeRequested(
            address(mandate), payeeRef, newPayee, uint64(block.timestamp) + CHANGE_COOLDOWN
        );
        registry.requestChange(
            address(mandate), payeeRef, newPayee, nonce, validUntil, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );
    }

    // ------------------------------------------------------------------ set-up

    function test_DeployAndCreateEmitTheirEvents() public {
        PayeeRegistry freshRegistry = new PayeeRegistry(address(usdc));
        MandateFactory freshFactory = new MandateFactory(freshRegistry);
        _expect(address(freshRegistry));
        emit PayeeRegistry.FactorySet(address(freshFactory));
        freshRegistry.setFactory(address(freshFactory));

        address org = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        Mandate.Caps memory k = defaultCaps();
        _expect(org);
        emit Mandate.ApproverSet(approver, true);
        _expect(org);
        emit Mandate.AgentSet(agent, true);
        _expect(org);
        emit Mandate.AgentSet(agentFallback, true);
        _expect(org);
        emit Mandate.TokenAllowed(address(usdc), true);
        _expect(org);
        emit Mandate.CapsSet(address(usdc), k.orgPeriodCap, k.payeePeriodCap, k.claimMax, k.coSignThreshold);
        _expect(address(registry));
        emit PayeeRegistry.OrgRegistered(org, FIRST_BIND_COOLDOWN, CHANGE_COOLDOWN);
        _expect(org);
        emit Mandate.Initialized(owner, owner, 1);
        _expect(address(factory));
        emit MandateFactory.MandateCreated(org, owner, owner, 1);
        assertEq(_create(_params(k)), org);
    }

    // ------------------------------------------------------------------ registry

    function test_BindingEvents() public {
        _expect(address(registry));
        emit PayeeRegistry.SlotOpened(address(mandate), payeeRef, vm.addr(_inviteKey(payeeRef)));
        _openSlot(mandate, payeeRef);

        // A bind without a real-account commitment emits Bound and no RealAccountSet.
        vm.recordLogs();
        _bindWithSig(mandate, payeeRef, PAYEE_PK, 1);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_countLogs(logs, REAL_ACCOUNT_SET), 0, "no commitment, no RealAccountSet");
        assertEq(_countLogs(logs, PayeeRegistry.Bound.selector), 1, "one Bound");

        // A bind with one emits both.
        bytes32 other = keccak256("vendor-with-a-real-account");
        bytes32 commit = keccak256("their-real-account");
        _openSlot(mandate, other);
        bytes memory invite = _inviteSig(mandate, other, newPayee);
        _expect(address(registry));
        emit PayeeRegistry.Bound(
            address(mandate),
            other,
            newPayee,
            PayeeRegistry.Tier.PROVEN,
            1,
            uint64(block.timestamp) + FIRST_BIND_COOLDOWN
        );
        _expect(address(registry));
        emit PayeeRegistry.RealAccountSet(address(mandate), other, commit, 2);
        vm.prank(newPayee);
        registry.bind(address(mandate), other, commit, 2, invite);
    }

    function test_AttestAndAnchorEvents() public {
        address attested = makeAddr("exchangeDepositAddress");
        _openSlot(mandate, payeeRef);
        _expect(address(registry));
        emit PayeeRegistry.Bound(
            address(mandate),
            payeeRef,
            attested,
            PayeeRegistry.Tier.ATTESTED,
            1,
            uint64(block.timestamp) + FIRST_BIND_COOLDOWN
        );
        _expect(address(registry));
        emit PayeeRegistry.AnchorsSet(address(mandate), payeeRef, 1);
        vm.prank(owner);
        mandate.attestPayee(payeeRef, attested, 1);

        _expect(address(registry));
        emit PayeeRegistry.AnchorsSet(address(mandate), payeeRef, 3);
        vm.prank(owner);
        mandate.setPayeeAnchors(payeeRef, 3);

        bytes32 commit = keccak256("payer-attested-account");
        _expect(address(registry));
        emit PayeeRegistry.RealAccountSet(address(mandate), payeeRef, commit, 3);
        vm.prank(owner);
        mandate.setPayeeRealAccount(payeeRef, commit);
    }

    function test_FreezeUnfreezeRevokeEvents() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        _expect(address(registry));
        emit PayeeRegistry.Frozen(address(mandate), payeeRef);
        vm.prank(approver);
        mandate.freezePayee(payeeRef);

        _expect(address(registry));
        emit PayeeRegistry.Unfrozen(address(mandate), payeeRef);
        vm.prank(owner);
        mandate.unfreezePayee(payeeRef);

        _expect(address(registry));
        emit PayeeRegistry.Revoked(address(mandate), payeeRef);
        vm.prank(approver);
        mandate.revokePayee(payeeRef);
    }

    function test_PayoutChangeEvents() public {
        _onboard(mandate, payeeRef, PAYEE_PK);

        _expect(address(registry));
        emit PayeeRegistry.ChangeProposed(address(mandate), payeeRef, newPayee);
        vm.prank(newPayee);
        registry.proposeNewPayout(address(mandate), payeeRef);

        _requestChange(1);
        _expect(address(registry));
        emit PayeeRegistry.ChangeCancelled(address(mandate), payeeRef);
        vm.prank(payee);
        registry.cancelChange(address(mandate), payeeRef);

        _requestChange(2);
        vm.warp(block.timestamp + CHANGE_COOLDOWN);
        _expect(address(registry));
        emit PayeeRegistry.Changed(address(mandate), payeeRef, payee, newPayee, 2);
        registry.finalizeChange(address(mandate), payeeRef);
    }

    // ------------------------------------------------------------------ mandate: paying

    function test_EveryDecisionLeavesItsEvent() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        bytes32 claimId = mandate.claimIdOf(c);
        bytes32 oid = mandate.obligationIdOf(c.payeeRef, c.refHash);
        bytes memory sig = _signClaim(mandate, c, PAYEE_PK);

        // The first payment to a new payout waits for a person.
        _expect(address(mandate));
        emit Mandate.Escalated(oid, claimId, Mandate.Reason.NEEDS_COSIGN_NEW_PAYOUT, DECISION);
        _settle(mandate, c, sig);

        _expect(address(mandate));
        emit Mandate.Cosigned(claimId, payeeRef, address(usdc), 100e6, approver);
        _cosign(mandate, c);

        _expect(address(mandate));
        emit Mandate.Settled(oid, claimId, payeeRef, address(usdc), 100e6, payee, DECISION);
        _settle(mandate, c, sig);

        _expect(address(mandate));
        emit Mandate.AlreadySettled(oid, claimId, DECISION);
        _settle(mandate, c, sig);

        // A claim signed by someone else is refused.
        Mandate.Claim memory forged = _claim(payeeRef, 50e6, "INV-2", 2);
        _expect(address(mandate));
        emit Mandate.Refused(
            mandate.obligationIdOf(forged.payeeRef, forged.refHash),
            mandate.claimIdOf(forged),
            Mandate.Reason.BAD_SIGNATURE,
            DECISION
        );
        _settle(mandate, forged, _signClaim(mandate, forged, ATTACKER_PK));
    }

    function test_CosignAndClaimEvents() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        bytes32 claimId = mandate.claimIdOf(c);
        _cosign(mandate, c);

        _expect(address(mandate));
        emit Mandate.CosignRevoked(claimId, approver);
        vm.prank(approver);
        mandate.revokeCosign(claimId);

        _expect(address(mandate));
        emit Mandate.ClaimSubmitted(claimId, payeeRef);
        vm.prank(payee);
        mandate.submitClaim(abi.encode(c));

        _expect(address(mandate));
        emit Mandate.ClaimWithdrawn(claimId, payeeRef);
        vm.prank(payee);
        mandate.withdrawClaim(abi.encode(c));
    }

    function test_AgentRecordEvents() public {
        bytes32 head = keccak256("decision-log-head-1");
        _expect(address(mandate));
        emit Mandate.Anchored(head, 1);
        vm.prank(agent);
        mandate.anchor(head, 1);
        assertEq(mandate.anchorHead(), head);

        bytes32 screening = keccak256("ofac-check-2026-12-10");
        _expect(address(mandate));
        emit Mandate.Screened(payeeRef, screening);
        vm.prank(agent);
        mandate.recordScreening(payeeRef, screening);
    }

    // ------------------------------------------------------------------ mandate: policy

    function test_EveryPolicyChangeEmitsItsEvent() public {
        _expect(address(mandate));
        emit Mandate.PausedBy(approver);
        vm.prank(approver);
        mandate.pause();

        vm.startPrank(owner);
        _expect(address(mandate));
        emit Mandate.UnpausedBy(owner);
        mandate.unpause();

        Mandate.Caps memory k =
            Mandate.Caps({orgPeriodCap: 900e6, payeePeriodCap: 400e6, claimMax: 200e6, coSignThreshold: 100e6});
        _expect(address(mandate));
        emit Mandate.CapsSet(address(usdc), 900e6, 400e6, 200e6, 100e6);
        mandate.setCaps(address(usdc), k);

        _expect(address(mandate));
        emit Mandate.TokenAllowed(address(eurc), true);
        mandate.allowToken(address(eurc), true);

        address newAgent = makeAddr("newAgent");
        _expect(address(mandate));
        emit Mandate.AgentSet(newAgent, true);
        mandate.setAgent(newAgent, true);

        address newApprover = makeAddr("newApprover");
        _expect(address(mandate));
        emit Mandate.ApproverSet(newApprover, true);
        mandate.setApprover(newApprover, true);

        address newTreasury = makeAddr("newTreasury");
        _expect(address(mandate));
        emit Mandate.TreasuryProposed(newTreasury);
        mandate.setTreasury(newTreasury);

        address newOwner = makeAddr("newOwner");
        _expect(address(mandate));
        emit Mandate.OwnershipTransferStarted(owner, newOwner);
        mandate.transferOwnership(newOwner);
        vm.stopPrank();

        _expect(address(mandate));
        emit Mandate.TreasurySet(newTreasury);
        vm.prank(newTreasury);
        mandate.acceptTreasury();

        _expect(address(mandate));
        emit Mandate.OwnershipTransferred(owner, newOwner);
        vm.prank(newOwner);
        mandate.acceptOwnership();
        assertEq(mandate.owner(), newOwner);
    }
}
