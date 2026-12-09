// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IFiatTokenBlocklist} from "./interfaces/IFiatTokenBlocklist.sol";

interface IMandateFactoryRegistryView {
    function isMandate(address org) external view returns (bool);
    function registry() external view returns (address);
}

/// @title PayeeRegistry
/// @notice Payees prove their own payout address. An org (a Mandate created by the factory) opens a
///         slot for each payee and gives it a one-time invite key; the payee binds that slot with the
///         payout key itself, either by calling `bind` from the payout address or by signing an EIP-712
///         `Bind` that anyone may relay. Either way the invite key must sign for that payout address, so
///         only someone who was sent the invite can bind, and nobody can bind a different address with it.
///         A change of payout needs the old key AND the new key, and only takes effect after the org's
///         change cooldown. Nothing here stores names, invoice numbers or amounts.
/// @custom:upgrade-strategy Not upgradeable. The registry has no admin and no proxy, and the factory link is
///         set once. A fix means deploying a new registry and factory; payees bind again in the new registry.
contract PayeeRegistry is EIP712 {
    // ------------------------------------------------------------------ types

    enum State {
        NONE,
        OPEN,
        BOUND,
        FROZEN,
        REVOKED
    }

    /// PROVEN: the payout key itself signed or sent the binding.
    /// ATTESTED: the payer vouched for an address that cannot sign on Arc (e.g. an exchange address).
    enum Tier {
        NONE,
        PROVEN,
        ATTESTED
    }

    struct Org {
        bool registered;
        uint64 firstBindCooldown;
        uint64 changeCooldown;
    }

    struct Binding {
        address payout;
        State state;
        Tier tier;
        uint8 anchors;
        uint32 version;
        uint64 activeAt;
        address pendingPayout;
        uint64 pendingAt;
        bytes32 realAccountCommit;
        uint8 realProofType;
        /// The address of the slot's one-time invite key while the slot is OPEN; zero otherwise.
        address inviteKey;
    }

    /// @notice The binding as a Mandate should see it right now (a matured change is already applied).
    struct PayeeInfo {
        address payout;
        State state;
        Tier tier;
        uint8 anchors;
        uint32 version;
        uint64 activeAt;
        bool changePending;
    }

    // ------------------------------------------------------------------ constants

    uint64 public constant MAX_FIRST_BIND_COOLDOWN = 1 days;
    uint64 public constant MIN_CHANGE_COOLDOWN = 1 days;
    uint64 public constant MAX_CHANGE_COOLDOWN = 30 days;

    /// Independent evidence the payer has recorded for a binding (bitmask).
    uint8 public constant ANCHOR_PAYER_CONFIRMED = 1;
    uint8 public constant ANCHOR_DOMAIN_PROOF = 2;
    uint8 public constant ANCHOR_PRIOR_PAYMENT = 4;

    /// How the "real payout account" commitment (e.g. a Solana or Tron address, CAIP-10) was proven.
    uint8 public constant PROOF_NONE = 0;
    uint8 public constant PROOF_EVM_SIGNATURE = 1;
    uint8 public constant PROOF_OFFCHAIN_SIGNATURE = 2;
    uint8 public constant PROOF_PAYER_ATTESTED = 3;

    bytes32 public constant BIND_TYPEHASH = keccak256(
        "Bind(address org,bytes32 payeeRef,address payout,bytes32 realAccountCommit,uint8 realProofType,uint256 nonce,uint64 validUntil)"
    );
    bytes32 public constant CHANGE_TYPEHASH = keccak256(
        "ChangePayout(address org,bytes32 payeeRef,address oldPayout,address newPayout,uint256 nonce,uint64 validUntil)"
    );
    /// Signed by a slot's invite key. `version` is the slot's version before the bind, so a signature made
    /// for one invite can never be used again after the slot is revoked and re-opened.
    bytes32 public constant INVITE_TYPEHASH =
        keccak256("Invite(address org,bytes32 payeeRef,address payout,uint32 version)");

    // ------------------------------------------------------------------ storage

    IFiatTokenBlocklist public immutable usdc;
    address public immutable deployer;
    address public factory;

    mapping(address org => Org) public orgs;
    mapping(address org => mapping(bytes32 payeeRef => Binding)) internal _bindings;
    /// A smart-account payee's proposed new payout, valid only for the binding version it was made against.
    mapping(address org => mapping(bytes32 payeeRef => mapping(address newPayout => uint32 version))) public proposedAt;
    mapping(address signer => mapping(uint256 nonce => bool)) public nonceUsed;

    // ------------------------------------------------------------------ events

    event FactorySet(address indexed factory);
    event OrgRegistered(address indexed org, uint64 firstBindCooldown, uint64 changeCooldown);
    event SlotOpened(address indexed org, bytes32 indexed payeeRef, address inviteKey);
    event Bound(
        address indexed org,
        bytes32 indexed payeeRef,
        address indexed payout,
        Tier tier,
        uint32 version,
        uint64 activeAt
    );
    event AnchorsSet(address indexed org, bytes32 indexed payeeRef, uint8 anchors);
    event RealAccountSet(address indexed org, bytes32 indexed payeeRef, bytes32 commit, uint8 proofType);
    event ChangeProposed(address indexed org, bytes32 indexed payeeRef, address indexed newPayout);
    event ChangeRequested(address indexed org, bytes32 indexed payeeRef, address indexed newPayout, uint64 effectiveAt);
    event ChangeCancelled(address indexed org, bytes32 indexed payeeRef);
    event Changed(address indexed org, bytes32 indexed payeeRef, address oldPayout, address newPayout, uint32 version);
    event Frozen(address indexed org, bytes32 indexed payeeRef);
    event Unfrozen(address indexed org, bytes32 indexed payeeRef);
    event Revoked(address indexed org, bytes32 indexed payeeRef);

    // ------------------------------------------------------------------ errors

    error NotDeployer();
    error FactoryAlreadySet();
    error NotFactoryMandate();
    error AlreadyRegistered();
    error BadCooldown();
    error NotOrg();
    error BadState(State state);
    error ZeroAddress();
    error Blocklisted(address account);
    error PayoutIsOrg();
    error BadProofType();
    error Expired();
    error NonceUsed();
    error BadSignature();
    error NotPayout();
    error SamePayout();
    error ChangeAlreadyPending();
    error NoPendingChange();
    error ChangeNotMature();
    error AttestedCannotChange();
    error ChangeAlreadyEffective();
    error BadFactory();
    error BadInvite();
    error PayeeSetCommitment();

    constructor(address usdc_) EIP712("SendSure PayeeRegistry", "1") {
        usdc = IFiatTokenBlocklist(usdc_);
        deployer = msg.sender;
    }

    // ------------------------------------------------------------------ setup

    /// @notice One-time link to the MandateFactory. Only factory-created Mandates can register as orgs.
    function setFactory(address factory_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (factory != address(0)) revert FactoryAlreadySet();
        if (factory_ == address(0)) revert ZeroAddress();
        // The link can be set once, so refuse anything that is not a factory built on this registry.
        if (factory_.code.length == 0 || IMandateFactoryRegistryView(factory_).registry() != address(this)) {
            revert BadFactory();
        }
        factory = factory_;
        emit FactorySet(factory_);
    }

    /// @notice Called once by a new Mandate during its initialisation. Cooldowns can never change.
    function registerOrg(uint64 firstBindCooldown, uint64 changeCooldown) external {
        if (factory == address(0) || !IMandateFactoryRegistryView(factory).isMandate(msg.sender)) {
            revert NotFactoryMandate();
        }
        if (orgs[msg.sender].registered) revert AlreadyRegistered();
        if (
            firstBindCooldown > MAX_FIRST_BIND_COOLDOWN || changeCooldown < MIN_CHANGE_COOLDOWN
                || changeCooldown > MAX_CHANGE_COOLDOWN
        ) revert BadCooldown();
        orgs[msg.sender] = Org({registered: true, firstBindCooldown: firstBindCooldown, changeCooldown: changeCooldown});
        emit OrgRegistered(msg.sender, firstBindCooldown, changeCooldown);
    }

    modifier onlyOrg() {
        if (!orgs[msg.sender].registered) revert NotOrg();
        _;
    }

    // ------------------------------------------------------------------ org actions (msg.sender is the Mandate)

    /// @notice Open slots for invited payees, each with the address of a one-time invite key.
    /// @dev `payeeRef` = keccak256(payer salt, vendor id). It is public from the moment the slot opens (it is
    ///      in this call and in the event), so it is not a secret. The secret is the invite key: the payer
    ///      creates a fresh key pair per invite, puts the address here and sends the private key to the payee
    ///      inside the invite link. Binding needs that key's signature over the payout address.
    function openSlots(bytes32[] calldata payeeRefs, address[] calldata inviteKeys) external onlyOrg {
        _openSlots(payeeRefs, inviteKeys, State.NONE);
    }

    /// @notice Re-open revoked slots for a new invite, each with a fresh invite key.
    /// @dev A separate call from `openSlots`, so an org can let fewer roles undo a revocation than open a
    ///      new slot. A Mandate lets its agents open new slots but only its owner re-open a revoked one.
    function reopenSlots(bytes32[] calldata payeeRefs, address[] calldata inviteKeys) external onlyOrg {
        _openSlots(payeeRefs, inviteKeys, State.REVOKED);
    }

    function _openSlots(bytes32[] calldata payeeRefs, address[] calldata inviteKeys, State from) private {
        if (payeeRefs.length != inviteKeys.length) revert BadInvite();
        for (uint256 i; i < payeeRefs.length; ++i) {
            Binding storage b = _bindings[msg.sender][payeeRefs[i]];
            if (b.state != from) revert BadState(b.state);
            if (inviteKeys[i] == address(0)) revert ZeroAddress();
            b.state = State.OPEN;
            b.inviteKey = inviteKeys[i];
            emit SlotOpened(msg.sender, payeeRefs[i], inviteKeys[i]);
        }
    }

    /// @notice For payout addresses that cannot sign on Arc. An ATTESTED payee is never paid without a
    ///         human co-sign (enforced by the Mandate).
    function attest(bytes32 payeeRef, address payout, uint8 anchors) external onlyOrg {
        Binding storage b = _bindings[msg.sender][payeeRef];
        if (b.state != State.OPEN) revert BadState(b.state);
        _checkPayout(msg.sender, payout);
        b.payout = payout;
        b.state = State.BOUND;
        b.tier = Tier.ATTESTED;
        b.inviteKey = address(0);
        b.anchors = anchors;
        b.version += 1;
        b.activeAt = uint64(block.timestamp) + orgs[msg.sender].firstBindCooldown;
        emit Bound(msg.sender, payeeRef, payout, Tier.ATTESTED, b.version, b.activeAt);
        emit AnchorsSet(msg.sender, payeeRef, anchors);
    }

    /// @notice Record independent evidence for a binding (payer confirmed it out of band, domain proof,
    ///         or a prior real payment). Off-chain matching answers MATCH only when an anchor exists.
    function setAnchors(bytes32 payeeRef, uint8 anchors) external onlyOrg {
        Binding storage b = _bindings[msg.sender][payeeRef];
        _settleMaturedChange(msg.sender, payeeRef, b);
        if (b.state != State.BOUND && b.state != State.FROZEN) revert BadState(b.state);
        b.anchors = anchors;
        emit AnchorsSet(msg.sender, payeeRef, anchors);
    }

    function freeze(bytes32 payeeRef) external onlyOrg {
        Binding storage b = _bindings[msg.sender][payeeRef];
        if (b.state != State.BOUND) revert BadState(b.state);
        b.state = State.FROZEN;
        emit Frozen(msg.sender, payeeRef);
    }

    function unfreeze(bytes32 payeeRef) external onlyOrg {
        Binding storage b = _bindings[msg.sender][payeeRef];
        if (b.state != State.FROZEN) revert BadState(b.state);
        b.state = State.BOUND;
        emit Unfrozen(msg.sender, payeeRef);
    }

    /// @notice Revoke a binding. Recovery is a new invite: the org re-opens the slot (`reopenSlots`) and the
    ///         payee binds again.
    /// @dev A matured change is written first, and the version moves on, so a version that views have already
    ///      reported (and a Mandate may have paid under) is never issued to a later binding.
    function revoke(bytes32 payeeRef) external onlyOrg {
        Binding storage b = _bindings[msg.sender][payeeRef];
        if (b.state == State.NONE || b.state == State.REVOKED) revert BadState(b.state);
        _settleMaturedChange(msg.sender, payeeRef, b);
        b.version += 1;
        b.state = State.REVOKED;
        b.payout = address(0);
        b.tier = Tier.NONE;
        b.anchors = 0;
        b.realAccountCommit = bytes32(0);
        b.realProofType = PROOF_NONE;
        b.pendingPayout = address(0);
        b.pendingAt = 0;
        b.inviteKey = address(0);
        emit Revoked(msg.sender, payeeRef);
    }

    // ------------------------------------------------------------------ payee actions

    /// @notice Bind by sending the transaction from the payout address itself (works for smart accounts,
    ///         e.g. a passkey account whose first user operation also deploys it).
    /// @param inviteSig the slot's invite key's signature over `inviteDigest(org, payeeRef, msg.sender, version)`
    function bind(
        address org,
        bytes32 payeeRef,
        bytes32 realAccountCommit,
        uint8 realProofType,
        bytes calldata inviteSig
    ) external {
        _bind(org, payeeRef, msg.sender, realAccountCommit, realProofType, inviteSig);
    }

    /// @notice Bind with an EIP-712 signature from the payout EOA; anyone (a sponsored relayer) may submit it.
    /// @param inviteSig the slot's invite key's signature over `inviteDigest(org, payeeRef, payout, version)`
    function bindWithSig(
        address org,
        bytes32 payeeRef,
        address payout,
        bytes32 realAccountCommit,
        uint8 realProofType,
        uint256 nonce,
        uint64 validUntil,
        bytes calldata signature,
        bytes calldata inviteSig
    ) external {
        if (block.timestamp > validUntil) revert Expired();
        _useNonce(payout, nonce);
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(BIND_TYPEHASH, org, payeeRef, payout, realAccountCommit, realProofType, nonce, validUntil)
            )
        );
        if (!_isSignedBy(digest, signature, payout)) revert BadSignature();
        _bind(org, payeeRef, payout, realAccountCommit, realProofType, inviteSig);
    }

    /// @notice A smart-account payee proposes its new payout from the new address; the old payout then
    ///         calls `requestChange` without signatures.
    function proposeNewPayout(address org, bytes32 payeeRef) external {
        Binding storage b = _bindings[org][payeeRef];
        if (b.state != State.BOUND) revert BadState(b.state);
        proposedAt[org][payeeRef][msg.sender] = b.version;
        emit ChangeProposed(org, payeeRef, msg.sender);
    }

    /// @notice Request a new payout. Both keys must agree: the old payout (as msg.sender or `oldSig`) and
    ///         the new payout (as msg.sender, `newSig`, or a prior `proposeNewPayout`). The change takes
    ///         effect only after the org's change cooldown; until then payments are held.
    function requestChange(
        address org,
        bytes32 payeeRef,
        address newPayout,
        uint256 nonce,
        uint64 validUntil,
        bytes calldata oldSig,
        bytes calldata newSig
    ) external {
        Binding storage b = _bindings[org][payeeRef];
        _settleMaturedChange(org, payeeRef, b);
        if (b.state != State.BOUND) revert BadState(b.state);
        if (b.tier != Tier.PROVEN) revert AttestedCannotChange();
        if (b.pendingPayout != address(0)) revert ChangeAlreadyPending();
        if (newPayout == b.payout) revert SamePayout();
        if (block.timestamp > validUntil) revert Expired();
        _checkPayout(org, newPayout);

        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(CHANGE_TYPEHASH, org, payeeRef, b.payout, newPayout, nonce, validUntil))
        );
        address oldPayout = b.payout;
        if (msg.sender != oldPayout && !_isSignedBy(digest, oldSig, oldPayout)) revert BadSignature();
        if (
            msg.sender != newPayout && proposedAt[org][payeeRef][newPayout] != b.version
                && !_isSignedBy(digest, newSig, newPayout)
        ) revert BadSignature();
        _useNonce(oldPayout, nonce);

        delete proposedAt[org][payeeRef][newPayout];
        b.pendingPayout = newPayout;
        b.pendingAt = uint64(block.timestamp) + orgs[org].changeCooldown;
        emit ChangeRequested(org, payeeRef, newPayout, b.pendingAt);
    }

    /// @notice The current payout or the org can cancel a pending change (e.g. it was not really them),
    ///         but only while the cooldown is still running. Once it has passed, the change is in force.
    function cancelChange(address org, bytes32 payeeRef) external {
        Binding storage b = _bindings[org][payeeRef];
        if (b.pendingPayout == address(0)) revert NoPendingChange();
        if (block.timestamp >= b.pendingAt) revert ChangeAlreadyEffective();
        if (msg.sender != b.payout && msg.sender != org) revert NotPayout();
        b.pendingPayout = address(0);
        b.pendingAt = 0;
        emit ChangeCancelled(org, payeeRef);
    }

    /// @notice Anyone can write a matured change into storage. Views already treat it as applied.
    function finalizeChange(address org, bytes32 payeeRef) external {
        Binding storage b = _bindings[org][payeeRef];
        if (b.pendingPayout == address(0)) revert NoPendingChange();
        if (block.timestamp < b.pendingAt) revert ChangeNotMature();
        _settleMaturedChange(org, payeeRef, b);
    }

    /// @notice The payee (from its payout address) or the org (as payer-attested) records a salted
    ///         commitment to the account the payee is really paid on, on any chain (CAIP-10 style).
    /// @dev The org cannot replace a commitment that a proven payee recorded with its own key. The payee can
    ///      always replace one the org recorded.
    function setRealAccount(address org, bytes32 payeeRef, bytes32 commit, uint8 proofType) external {
        Binding storage b = _bindings[org][payeeRef];
        _settleMaturedChange(org, payeeRef, b);
        if (b.state != State.BOUND && b.state != State.FROZEN) revert BadState(b.state);
        if (msg.sender == org) {
            if (proofType != PROOF_PAYER_ATTESTED) revert BadProofType();
            if (b.tier == Tier.PROVEN && b.realProofType != PROOF_NONE && b.realProofType != PROOF_PAYER_ATTESTED) {
                revert PayeeSetCommitment();
            }
        } else {
            if (msg.sender != b.payout) revert NotPayout();
            if (proofType == PROOF_PAYER_ATTESTED || proofType > PROOF_PAYER_ATTESTED) revert BadProofType();
        }
        b.realAccountCommit = commit;
        b.realProofType = proofType;
        emit RealAccountSet(org, payeeRef, commit, proofType);
    }

    // ------------------------------------------------------------------ views

    function payeeOf(address org, bytes32 payeeRef) external view returns (PayeeInfo memory info) {
        Binding storage b = _bindings[org][payeeRef];
        info = PayeeInfo({
            payout: b.payout,
            state: b.state,
            tier: b.tier,
            anchors: b.anchors,
            version: b.version,
            activeAt: b.activeAt,
            changePending: b.pendingPayout != address(0)
        });
        if (b.pendingPayout != address(0) && block.timestamp >= b.pendingAt) {
            info.payout = b.pendingPayout;
            info.anchors = 0;
            info.version = b.version + 1;
            info.activeAt = b.pendingAt;
            info.changePending = false;
        }
    }

    function bindingOf(address org, bytes32 payeeRef) external view returns (Binding memory) {
        return _bindings[org][payeeRef];
    }

    function bindDigest(
        address org,
        bytes32 payeeRef,
        address payout,
        bytes32 realAccountCommit,
        uint8 realProofType,
        uint256 nonce,
        uint64 validUntil
    ) external view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(BIND_TYPEHASH, org, payeeRef, payout, realAccountCommit, realProofType, nonce, validUntil)
            )
        );
    }

    function changeDigest(
        address org,
        bytes32 payeeRef,
        address oldPayout,
        address newPayout,
        uint256 nonce,
        uint64 validUntil
    ) external view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(CHANGE_TYPEHASH, org, payeeRef, oldPayout, newPayout, nonce, validUntil))
        );
    }

    /// @notice What a slot's invite key signs to let `payout` bind it. `version` is the slot's current
    ///         version (`bindingOf(org, payeeRef).version`).
    function inviteDigest(address org, bytes32 payeeRef, address payout, uint32 version)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(INVITE_TYPEHASH, org, payeeRef, payout, version)));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ------------------------------------------------------------------ internal

    function _bind(
        address org,
        bytes32 payeeRef,
        address payout,
        bytes32 realAccountCommit,
        uint8 realProofType,
        bytes calldata inviteSig
    ) internal {
        if (!orgs[org].registered) revert NotOrg();
        Binding storage b = _bindings[org][payeeRef];
        if (b.state != State.OPEN) revert BadState(b.state);
        if (realProofType == PROOF_PAYER_ATTESTED || realProofType > PROOF_PAYER_ATTESTED) revert BadProofType();
        _checkPayout(org, payout);
        // The invite key signs for this exact payout, so seeing the signature in a pending transaction does
        // not let anyone bind another address with it.
        if (!_isSignedBy(inviteDigest(org, payeeRef, payout, b.version), inviteSig, b.inviteKey)) revert BadInvite();
        b.inviteKey = address(0);
        b.payout = payout;
        b.state = State.BOUND;
        b.tier = Tier.PROVEN;
        b.anchors = 0;
        b.version += 1;
        b.activeAt = uint64(block.timestamp) + orgs[org].firstBindCooldown;
        b.realAccountCommit = realAccountCommit;
        b.realProofType = realProofType;
        emit Bound(org, payeeRef, payout, Tier.PROVEN, b.version, b.activeAt);
        if (realAccountCommit != bytes32(0)) emit RealAccountSet(org, payeeRef, realAccountCommit, realProofType);
    }

    function _settleMaturedChange(address org, bytes32 payeeRef, Binding storage b) internal {
        if (b.pendingPayout == address(0) || block.timestamp < b.pendingAt) return;
        address oldPayout = b.payout;
        b.payout = b.pendingPayout;
        b.version += 1;
        b.activeAt = b.pendingAt;
        b.anchors = 0;
        b.realAccountCommit = bytes32(0);
        b.realProofType = PROOF_NONE;
        b.pendingPayout = address(0);
        b.pendingAt = 0;
        emit Changed(org, payeeRef, oldPayout, b.payout, b.version);
    }

    function _checkPayout(address org, address payout) internal view {
        if (payout == address(0)) revert ZeroAddress();
        if (payout == org) revert PayoutIsOrg();
        if (address(usdc) != address(0) && usdc.isBlacklisted(payout)) revert Blocklisted(payout);
    }

    function _useNonce(address signer, uint256 nonce) internal {
        if (nonceUsed[signer][nonce]) revert NonceUsed();
        nonceUsed[signer][nonce] = true;
    }

    function _isSignedBy(bytes32 digest, bytes calldata signature, address expected) internal pure returns (bool) {
        if (signature.length == 0) return false;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == expected;
    }
}
