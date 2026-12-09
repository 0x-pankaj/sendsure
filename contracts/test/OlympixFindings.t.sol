// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Mandate} from "../src/Mandate.sol";
import {MandateFactory} from "../src/MandateFactory.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {NoPauseToken} from "./mocks/NoPauseToken.sol";

/// One section per finding of the Olympix BugPoCer report on commit 3da8e37, in the report's numbering.
/// Each reported behavior was first reproduced on 3da8e37 (see contracts/reproductions/). These tests pass
/// on the fixed code, and removing any one of the fixes makes at least one of them fail.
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
        assertEq(
            registry.payeeOf(address(mandate), payeeRef).version, 2, "views report the matured change as version 2"
        );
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
        assertEq(
            registry.payeeOf(address(mandate), payeeRef).version, 4, "the new binding gets a version never used before"
        );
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
            mandate.obligationIdOf(c.payeeRef, c.refHash),
            mandate.claimIdOf(c),
            Mandate.Reason.SPENDER_BLOCKLISTED,
            DECISION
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

    // ------------------------------------------------------------------ 5.2.3 anyone could create a Mandate in your name

    /// The report's first path: a stranger creates a Mandate that names a victim as owner and treasury, with
    /// the stranger's own agent and approver.
    function test_523_AStrangerCannotCreateAMandateInSomeoneElsesName() public {
        Mandate.InitParams memory p = _params(defaultCaps()); // names `owner`
        p.agents[0] = makeAddr("strangersAgent");
        p.approvers[0] = makeAddr("strangersApprover");
        uint256 before = factory.mandateCount();

        vm.prank(attacker);
        vm.expectRevert(MandateFactory.NotOwner.selector);
        factory.createMandate(p);

        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes memory strangersSig = _sig(ATTACKER_PK, factory.createDigest(p, 1, validUntil));
        vm.prank(attacker);
        vm.expectRevert(MandateFactory.BadSignature.selector);
        factory.createMandateWithSig(p, 1, validUntil, strangersSig);

        assertEq(factory.mandateCount(), before, "nothing was created");
    }

    /// The report's second path: the stranger is the owner and names the victim only as the treasury.
    function test_523_AMandateCannotNameATreasuryThatDidNotAgree() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.owner = attacker;
        p.treasury = treasury; // the victim's wallet
        vm.prank(attacker);
        vm.expectRevert(MandateFactory.TreasuryNotOwner.selector);
        factory.createMandate(p);

        // The stranger can create its own Mandate and propose the victim, but that changes nothing.
        p.treasury = attacker;
        vm.prank(attacker);
        Mandate m = Mandate(factory.createMandate(p));
        vm.prank(attacker);
        m.setTreasury(treasury);
        assertEq(m.treasury(), attacker, "still the stranger's own wallet");
        assertEq(m.pendingTreasury(), treasury);
        vm.prank(attacker);
        vm.expectRevert(Mandate.NotTreasury.selector);
        m.acceptTreasury();
    }

    function test_523_ARelayerCreatesWithTheOwnersSignatureOnce() public {
        assertEq(vm.addr(OWNER_PK), owner);
        Mandate.InitParams memory p = _params(defaultCaps());
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes memory ownerSig = _sig(OWNER_PK, factory.createDigest(p, 7, validUntil));

        address relayer = makeAddr("relayer");
        vm.prank(relayer);
        Mandate m = Mandate(factory.createMandateWithSig(p, 7, validUntil, ownerSig));
        assertTrue(factory.isMandate(address(m)));
        assertEq(m.owner(), owner);
        assertEq(m.treasury(), owner);
        assertTrue(m.isAgent(agent));
        assertTrue(m.isApprover(approver));

        vm.prank(relayer);
        vm.expectRevert(MandateFactory.NonceUsed.selector);
        factory.createMandateWithSig(p, 7, validUntil, ownerSig);
    }

    function test_523_TheOwnersSignatureExpires() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes memory ownerSig = _sig(OWNER_PK, factory.createDigest(p, 7, validUntil));
        vm.warp(validUntil + 1);
        vm.expectRevert(MandateFactory.Expired.selector);
        factory.createMandateWithSig(p, 7, validUntil, ownerSig);
    }

    /// A relayer cannot change anything the owner signed: not a role, a cap, a token or a time.
    function test_523_TheOwnersSignatureCoversEverySetting() public {
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes memory ownerSig = _sig(OWNER_PK, factory.createDigest(_params(defaultCaps()), 7, validUntil));

        Mandate.InitParams memory t = _params(defaultCaps());
        t.agents[1] = attacker;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.approvers[0] = attacker;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.tokens[0] = address(eurc);
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.caps[0].claimMax += 1;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.caps[0].coSignThreshold += 1;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.periodLength += 1;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.firstBindCooldown += 1;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.changeCooldown += 1;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        t.tier = 2;
        _expectBadSignature(t, 7, validUntil, ownerSig);

        t = _params(defaultCaps());
        _expectBadSignature(t, 8, validUntil, ownerSig); // another nonce
        _expectBadSignature(t, 7, validUntil + 1, ownerSig); // a later expiry

        // Untouched, it still works: none of the attempts above used it up.
        assertTrue(factory.isMandate(factory.createMandateWithSig(t, 7, validUntil, ownerSig)));
    }

    function _expectBadSignature(Mandate.InitParams memory p, uint256 nonce, uint64 validUntil, bytes memory sig)
        internal
    {
        vm.expectRevert(MandateFactory.BadSignature.selector);
        factory.createMandateWithSig(p, nonce, validUntil, sig);
    }

    /// The struct hash and the digest below were computed with viem (an independent EIP-712 implementation)
    /// for the same values, so a wrong type string, field order or domain in the contract fails here.
    function test_523_CreateDigestMatchesAnIndependentHasher() public view {
        Mandate.InitParams memory p;
        p.owner = 0x1111111111111111111111111111111111111111;
        p.treasury = 0x2222222222222222222222222222222222222222;
        p.agents = new address[](2);
        p.agents[0] = 0x3333333333333333333333333333333333333333;
        p.agents[1] = 0x4444444444444444444444444444444444444444;
        p.approvers = new address[](1);
        p.approvers[0] = 0x5555555555555555555555555555555555555555;
        p.tokens = new address[](1);
        p.tokens[0] = 0x3600000000000000000000000000000000000000;
        p.caps = new Mandate.Caps[](1);
        p.caps[0] = Mandate.Caps({orgPeriodCap: 100e6, payeePeriodCap: 50e6, claimMax: 10e6, coSignThreshold: 5e6});
        p.periodLength = 2_592_000;
        p.firstBindCooldown = 0;
        p.changeCooldown = 86_400;
        p.tier = 1;
        bytes32 structHash = 0x39b6b045d9fb92cbfe3883309f2d330f24574a665b9a58c4c89c43312db4f8c9;
        assertEq(
            factory.createDigest(p, 42, 1_900_000_000),
            keccak256(abi.encodePacked("\x19\x01", factory.domainSeparator(), structHash))
        );

        // The domain is the one the web app will sign for.
        bytes32 domainType =
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
        bytes32 name = keccak256("SendSure MandateFactory");
        bytes32 version = keccak256("1");
        assertEq(
            factory.domainSeparator(), keccak256(abi.encode(domainType, name, version, block.chainid, address(factory)))
        );
        // viem's digest for Arc mainnet (chain 5042) and a factory at 0x9999...9999:
        bytes32 arcDomain =
            keccak256(abi.encode(domainType, name, version, uint256(5042), 0x9999999999999999999999999999999999999999));
        assertEq(
            keccak256(abi.encodePacked("\x19\x01", arcDomain, structHash)),
            0xa4c04fbd45b767fcf23dafd08a1a5f210e5455a500c03e489f1e9ce97b8fe324
        );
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

    // ------------------------------------------------------------------ 5.1.5 owner overwrites the payee's real account

    function test_515_TheOwnerCannotOverwriteAPayeesOwnCommitment() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        bytes32 payeesAccount = keccak256("the-payee's-real-account");
        vm.prank(payee);
        registry.setRealAccount(address(mandate), payeeRef, payeesAccount, 1);

        vm.prank(owner);
        vm.expectRevert(PayeeRegistry.PayeeSetCommitment.selector);
        mandate.setPayeeRealAccount(payeeRef, keccak256("an-account-the-owner-chose"));

        PayeeRegistry.Binding memory b = registry.bindingOf(address(mandate), payeeRef);
        assertEq(b.realAccountCommit, payeesAccount, "the payee's record stands");
        assertEq(b.realProofType, 1);
    }

    function test_515_ACommitmentGivenAtBindIsProtectedToo() public {
        bytes32 payeesAccount = keccak256("the-payee's-real-account");
        _openSlot(mandate, payeeRef);
        bytes memory invite = _inviteSig(mandate, payeeRef, payee);
        vm.prank(payee);
        registry.bind(address(mandate), payeeRef, payeesAccount, 2, invite);

        vm.prank(owner);
        vm.expectRevert(PayeeRegistry.PayeeSetCommitment.selector);
        mandate.setPayeeRealAccount(payeeRef, keccak256("an-account-the-owner-chose"));
        assertEq(registry.bindingOf(address(mandate), payeeRef).realAccountCommit, payeesAccount);
    }

    /// The owner can still record an account where the payee recorded none, and the payee can replace it.
    function test_515_TheOwnersRecordGivesWayToThePayees() public {
        _onboard(mandate, payeeRef, PAYEE_PK);
        vm.startPrank(owner);
        mandate.setPayeeRealAccount(payeeRef, keccak256("first-guess"));
        mandate.setPayeeRealAccount(payeeRef, keccak256("second-guess")); // its own record, so it may correct it
        vm.stopPrank();
        assertEq(registry.bindingOf(address(mandate), payeeRef).realProofType, 3, "marked payer-attested");

        bytes32 payeesAccount = keccak256("the-payee's-real-account");
        vm.prank(payee);
        registry.setRealAccount(address(mandate), payeeRef, payeesAccount, 1);
        vm.prank(owner);
        vm.expectRevert(PayeeRegistry.PayeeSetCommitment.selector);
        mandate.setPayeeRealAccount(payeeRef, keccak256("third-guess"));
        assertEq(registry.bindingOf(address(mandate), payeeRef).realAccountCommit, payeesAccount);
    }

    function test_515_AnAttestedPayeesAccountIsStillThePayersToRecord() public {
        _openSlot(mandate, payeeRef);
        vm.startPrank(owner);
        mandate.attestPayee(payeeRef, makeAddr("exchangeDepositAddress"), 0);
        mandate.setPayeeRealAccount(payeeRef, keccak256("their-exchange-account"));
        mandate.setPayeeRealAccount(payeeRef, keccak256("their-corrected-exchange-account"));
        vm.stopPrank();
        assertEq(
            registry.bindingOf(address(mandate), payeeRef).realAccountCommit,
            keccak256("their-corrected-exchange-account")
        );
    }

    // ------------------------------------------------------------------ 5.2.5 unbounded policy change

    function _caps(uint128 org, uint128 perPayee, uint128 claimMax, uint128 threshold)
        internal
        pure
        returns (Mandate.Caps memory)
    {
        return
            Mandate.Caps({orgPeriodCap: org, payeePeriodCap: perPayee, claimMax: claimMax, coSignThreshold: threshold});
    }

    function test_525_CapsMustBeConsistent() public {
        vm.startPrank(owner);
        vm.expectRevert(Mandate.BadCaps.selector);
        mandate.setCaps(address(usdc), _caps(1_000e6, 500e6, 501e6, 100e6)); // a claim above the payee's cap
        vm.expectRevert(Mandate.BadCaps.selector);
        mandate.setCaps(address(usdc), _caps(1_000e6, 1_001e6, 100e6, 100e6)); // a payee's cap above the org's
        vm.expectRevert(Mandate.BadCaps.selector);
        mandate.setCaps(address(usdc), _caps(1_000e6, 500e6, 100e6, 501e6)); // a threshold above the payee's cap
        // The report's example: lift the threshold out of reach.
        vm.expectRevert(Mandate.BadCaps.selector);
        mandate.setCaps(address(usdc), _caps(50_000e6, 10_000e6, 5_000e6, type(uint128).max));

        mandate.setCaps(address(usdc), _caps(1_000e6, 500e6, 100e6, 50e6));
        mandate.setCaps(address(usdc), _caps(700e6, 700e6, 700e6, 700e6)); // equal values are consistent
        mandate.setCaps(address(usdc), _caps(0, 0, 0, 0)); // and so is "pay nothing"
        vm.stopPrank();
    }

    function test_525_InconsistentCapsAreRefusedAtCreationToo() public {
        Mandate.InitParams memory p = _params(defaultCaps());
        p.caps[0].claimMax = p.caps[0].payeePeriodCap + 1;
        vm.expectRevert(Mandate.BadCaps.selector);
        _create(p);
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
