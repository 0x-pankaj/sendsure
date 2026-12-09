// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";

/// Who may call what. Each test fails if the role check on one of these functions is removed or widened.
/// Written after the Olympix mutation run, which showed that no test rejected a stranger.
contract AccessTest is Base {
    address internal stranger = makeAddr("stranger");
    bytes32[] internal refs;
    address[] internal keys;

    function setUp() public override {
        super.setUp();
        refs.push(payeeRef);
        keys.push(vm.addr(_inviteKey(payeeRef)));
    }

    // ------------------------------------------------------------------ registry

    function test_Registry_OnlyARegisteredOrgManagesSlots() public {
        vm.startPrank(stranger);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.openSlots(refs, keys);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.reopenSlots(refs, keys);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.attest(payeeRef, payee, 0);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.setAnchors(payeeRef, 1);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.freeze(payeeRef);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.unfreeze(payeeRef);
        vm.expectRevert(PayeeRegistry.NotOrg.selector);
        registry.revoke(payeeRef);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ set-up

    function test_AMandateCannotBeInitialisedTwice() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        mandate.initialize(p, registry);
        // Nor can the implementation behind the clones.
        Mandate implementation = Mandate(factory.implementation());
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(p, registry);
    }

    // ------------------------------------------------------------------ agent

    function test_OnlyAgentsAnchorAndRecordScreenings() public {
        address[3] memory others = [stranger, owner, approver];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(Mandate.NotAgent.selector);
            mandate.anchor(keccak256("head"), 1);
            vm.expectRevert(Mandate.NotAgent.selector);
            mandate.recordScreening(payeeRef, keccak256("screening"));
            vm.stopPrank();
        }
        vm.startPrank(agent);
        mandate.anchor(keccak256("head"), 1);
        mandate.recordScreening(payeeRef, keccak256("screening"));
        vm.stopPrank();
        assertEq(mandate.anchorSeq(), 1);
    }

    function test_OnlyOwnerOrAgentOpensSlots() public {
        address[2] memory others = [stranger, approver];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(Mandate.NotOwnerOrAgent.selector);
            mandate.openSlots(refs, keys);
        }
        vm.prank(agent);
        mandate.openSlots(refs, keys);
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.OPEN));

        bytes32 other = keccak256("another-vendor");
        refs[0] = other;
        vm.prank(owner);
        mandate.openSlots(refs, keys);
        assertEq(uint256(registry.payeeOf(address(mandate), other).state), uint256(PayeeRegistry.State.OPEN));
    }

    // ------------------------------------------------------------------ owner or approver

    function test_OnlyOwnerOrApproverFreezesRevokesCancelsAndPauses() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        address[2] memory others = [stranger, agent];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(Mandate.NotOwnerOrApprover.selector);
            mandate.freezePayee(payeeRef);
            vm.expectRevert(Mandate.NotOwnerOrApprover.selector);
            mandate.revokePayee(payeeRef);
            vm.expectRevert(Mandate.NotOwnerOrApprover.selector);
            mandate.cancelPayeeChange(payeeRef);
            vm.expectRevert(Mandate.NotOwnerOrApprover.selector);
            mandate.pause();
            vm.stopPrank();
        }
    }

    function test_AnApproverCanFreezeCancelRevokeAndPause() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, 7, validUntil);
        registry.requestChange(
            address(mandate), payeeRef, newPayee, 7, validUntil, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );

        vm.startPrank(approver);
        mandate.cancelPayeeChange(payeeRef);
        assertFalse(registry.payeeOf(address(mandate), payeeRef).changePending);
        mandate.freezePayee(payeeRef);
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.FROZEN));
        mandate.revokePayee(payeeRef);
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.REVOKED));
        mandate.pause();
        assertTrue(mandate.paused());
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ owner only

    function test_OnlyTheOwnerChangesPolicyRolesAndPayeeRecords() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        vm.startPrank(approver);
        mandate.freezePayee(payeeRef);
        mandate.pause();
        vm.stopPrank();

        Mandate.Caps memory k = defaultCaps();
        bytes32 newRef = keccak256("a-new-vendor");
        address somePayout = makeAddr("somePayout");
        address[3] memory others = [stranger, agent, approver];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.unfreezePayee(payeeRef);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.reopenSlots(refs, keys);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.attestPayee(newRef, somePayout, 0);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setPayeeAnchors(payeeRef, 1);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setPayeeRealAccount(payeeRef, keccak256("real-account"));
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.unpause();
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setCaps(address(usdc), k);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.allowToken(address(eurc), true);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setAgent(stranger, true);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setApprover(stranger, true);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.setTreasury(stranger);
            vm.expectRevert(Mandate.NotOwner.selector);
            mandate.transferOwnership(stranger);
            vm.stopPrank();
        }

        // Nothing above took effect.
        assertTrue(mandate.paused());
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.FROZEN));
        assertFalse(mandate.isAgent(stranger));
        assertFalse(mandate.isApprover(stranger));
        assertFalse(mandate.tokenAllowed(address(eurc)));
        assertEq(mandate.treasury(), treasury);
        assertEq(mandate.pendingOwner(), address(0));
    }

    function test_OnlyTheCosignerOrTheOwnerRevokesACosign() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        address secondApprover = makeAddr("secondApprover");
        vm.prank(owner);
        mandate.setApprover(secondApprover, true);

        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        bytes32 claimId = mandate.claimIdOf(c);
        _cosign(mandate, c);

        address[3] memory others = [stranger, agent, secondApprover];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(Mandate.NotOwnerOrApprover.selector);
            mandate.revokeCosign(claimId);
        }
        assertEq(mandate.cosignedBy(claimId), approver);

        vm.prank(owner);
        mandate.revokeCosign(claimId);
        assertEq(mandate.cosignedBy(claimId), address(0));
        assertEq(mandate.cosignedFor(claimId), bytes32(0));
    }

    // ------------------------------------------------------------------ payee

    function test_OnlyTheBoundPayoutSubmitsAndWithdrawsClaims() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        Mandate.Claim memory c = _claim(payeeRef, 100e6, "INV-1", 1);
        bytes memory data = abi.encode(c);
        bytes32 claimId = mandate.claimIdOf(c);

        vm.prank(stranger);
        vm.expectRevert(Mandate.NotPayee.selector);
        mandate.submitClaim(data);

        vm.prank(payee);
        vm.expectRevert(Mandate.NotPayee.selector);
        mandate.withdrawClaim(data); // nothing was submitted yet

        vm.prank(payee);
        mandate.submitClaim(data);
        assertEq(mandate.submittedBy(claimId), payee);
        vm.prank(payee);
        mandate.submitClaim(data); // sending the same claim again is harmless

        // Another amount for the same invoice is refused while the first claim holds the reference.
        Mandate.Claim memory corrected = _claim(payeeRef, 999e6, "INV-1", 2);
        vm.prank(payee);
        vm.expectRevert(Mandate.RefInUse.selector);
        mandate.submitClaim(abi.encode(corrected));

        vm.prank(stranger);
        vm.expectRevert(Mandate.NotPayee.selector);
        mandate.withdrawClaim(data);

        vm.prank(payee);
        mandate.withdrawClaim(data);
        assertEq(mandate.submittedBy(claimId), address(0));
        assertEq(mandate.usedRef(payeeRef, c.refHash), bytes32(0), "withdrawing frees the invoice reference");

        vm.prank(payee);
        mandate.submitClaim(abi.encode(corrected));
        assertEq(mandate.submittedBy(mandate.claimIdOf(corrected)), payee);
    }

    function test_APayeeCannotSubmitWhileFrozenOrChanging() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        bytes memory data = abi.encode(_claim(payeeRef, 100e6, "INV-1", 1));

        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = registry.changeDigest(address(mandate), payeeRef, payee, newPayee, 9, validUntil);
        registry.requestChange(
            address(mandate), payeeRef, newPayee, 9, validUntil, _sig(PAYEE_PK, digest), _sig(NEW_PAYEE_PK, digest)
        );
        vm.prank(payee);
        vm.expectRevert(Mandate.NotPayee.selector);
        mandate.submitClaim(data); // a change is pending

        vm.prank(payee);
        registry.cancelChange(address(mandate), payeeRef);
        vm.prank(approver);
        mandate.freezePayee(payeeRef);
        vm.prank(payee);
        vm.expectRevert(Mandate.NotPayee.selector);
        mandate.submitClaim(data); // frozen
    }

    // ------------------------------------------------------------------ role conflicts

    function test_AttestRefusesEveryControllerAddress() public {
        _openSlot(mandate, payeeRef);
        address[4] memory controllers = [agent, approver, owner, treasury];
        for (uint256 i; i < controllers.length; ++i) {
            vm.prank(owner);
            vm.expectRevert(abi.encodeWithSelector(Mandate.RoleConflict.selector, controllers[i]));
            mandate.attestPayee(payeeRef, controllers[i], 0);
        }
        assertEq(uint256(registry.payeeOf(address(mandate), payeeRef).state), uint256(PayeeRegistry.State.OPEN));
    }

    function test_AnAgentCannotBecomeAnApprover_AndRemovingAlwaysWorks() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Mandate.RoleConflict.selector, agent));
        mandate.setApprover(agent, true);
        mandate.setApprover(agent, false); // removing an address that is not an approver is not an error
        mandate.setApprover(approver, false);
        vm.stopPrank();
        assertFalse(mandate.isApprover(agent));
        assertFalse(mandate.isApprover(approver));
    }

    function test_APendingTreasuryThatBecameAnAgentCannotAccept() public {
        address next = makeAddr("nextTreasury");
        vm.startPrank(owner);
        mandate.setTreasury(next);
        mandate.setAgent(next, true);
        vm.stopPrank();

        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Mandate.RoleConflict.selector, next));
        mandate.acceptTreasury();
        assertEq(mandate.treasury(), treasury);
    }

    function test_TheTreasuryCannotBeZeroOrAnAgent() public {
        address next = makeAddr("nextTreasury");
        vm.startPrank(owner);
        vm.expectRevert(Mandate.ZeroAddress.selector);
        mandate.setTreasury(address(0));
        vm.expectRevert(abi.encodeWithSelector(Mandate.RoleConflict.selector, agent));
        mandate.setTreasury(agent);
        mandate.setTreasury(next);
        vm.stopPrank();
        assertEq(mandate.treasury(), treasury, "a proposal alone changes nothing");
        assertEq(mandate.pendingTreasury(), next);

        vm.prank(stranger);
        vm.expectRevert(Mandate.NotTreasury.selector);
        mandate.acceptTreasury();
        vm.prank(owner);
        vm.expectRevert(Mandate.NotTreasury.selector);
        mandate.acceptTreasury(); // not even the owner can accept for it

        vm.prank(next);
        mandate.acceptTreasury();
        assertEq(mandate.treasury(), next);
        assertEq(mandate.pendingTreasury(), address(0));
    }
}
