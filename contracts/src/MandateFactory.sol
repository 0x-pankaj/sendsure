// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Mandate} from "./Mandate.sol";
import {PayeeRegistry} from "./PayeeRegistry.sol";

/// @title MandateFactory
/// @notice Creates one Mandate (an EIP-1167 clone) per organisation and registers it as an org in the
///         PayeeRegistry. A Mandate is created only with its owner's consent: the owner sends the
///         transaction itself, or signs the exact settings (EIP-712) for someone else, such as a relayer
///         that pays the gas, to submit. So `isMandate(org)` together with `Mandate(org).owner()` shows who
///         agreed to that org's agents, approvers and caps.
/// @dev    A new Mandate's treasury is its owner. The owner can propose another treasury afterwards, and
///         that address has to accept (Mandate.setTreasury and acceptTreasury). So `treasury()` never names
///         an address that did not agree either.
///
/// @custom:upgrade-strategy Not upgradeable. The factory, the Mandate implementation it deploys and every
///         EIP-1167 clone it creates are immutable: there is no proxy admin and no implementation setter.
///         A fix means deploying a new factory (and a new PayeeRegistry) and moving each org to a new Mandate
///         by hand: the old Mandate's treasury allowance is revoked, a new one is granted, and payees bind again.
contract MandateFactory is EIP712 {
    error BadRegistry();
    error NotOwner();
    error TreasuryNotOwner();
    error Expired();
    error NonceUsed();
    error BadSignature();

    bytes32 public constant CAPS_TYPEHASH =
        keccak256("Caps(uint128 orgPeriodCap,uint128 payeePeriodCap,uint128 claimMax,uint128 coSignThreshold)");
    bytes32 public constant CREATE_TYPEHASH = keccak256(
        "CreateMandate(address owner,address treasury,address[] agents,address[] approvers,address[] tokens,Caps[] caps,uint64 periodLength,uint64 firstBindCooldown,uint64 changeCooldown,uint8 tier,uint256 nonce,uint64 validUntil)Caps(uint128 orgPeriodCap,uint128 payeePeriodCap,uint128 claimMax,uint128 coSignThreshold)"
    );

    address public immutable implementation;
    PayeeRegistry public immutable registry;

    mapping(address org => bool) public isMandate;
    address[] public allMandates;
    mapping(address owner => mapping(uint256 nonce => bool)) public nonceUsed;

    event MandateCreated(address indexed org, address indexed owner, address indexed treasury, uint8 tier);

    constructor(PayeeRegistry registry_) EIP712("SendSure MandateFactory", "1") {
        if (address(registry_).code.length == 0) revert BadRegistry();
        registry = registry_;
        implementation = address(new Mandate());
    }

    /// @notice Create a Mandate for yourself: the caller must be the owner named in the settings.
    function createMandate(Mandate.InitParams calldata p) external returns (address org) {
        if (msg.sender != p.owner) revert NotOwner();
        org = _create(p);
    }

    /// @notice Create a Mandate for an owner who signed these exact settings (see `createDigest`). Anyone may
    ///         submit it. Each signature works once and only until `validUntil`.
    function createMandateWithSig(
        Mandate.InitParams calldata p,
        uint256 nonce,
        uint64 validUntil,
        bytes calldata ownerSig
    ) external returns (address org) {
        if (block.timestamp > validUntil) revert Expired();
        if (nonceUsed[p.owner][nonce]) revert NonceUsed();
        nonceUsed[p.owner][nonce] = true;
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(createDigest(p, nonce, validUntil), ownerSig);
        if (err != ECDSA.RecoverError.NoError || signer != p.owner) revert BadSignature();
        org = _create(p);
    }

    /// @notice What an owner signs to let someone else create its Mandate with these settings.
    function createDigest(Mandate.InitParams calldata p, uint256 nonce, uint64 validUntil)
        public
        view
        returns (bytes32)
    {
        bytes32[] memory capHashes = new bytes32[](p.caps.length);
        for (uint256 i; i < p.caps.length; ++i) {
            Mandate.Caps calldata k = p.caps[i];
            capHashes[i] = keccak256(
                abi.encode(CAPS_TYPEHASH, k.orgPeriodCap, k.payeePeriodCap, k.claimMax, k.coSignThreshold)
            );
        }
        // Two parts, because one abi.encode of all thirteen words is too deep for the stack. Every word is
        // static, so the two parts joined are the same bytes.
        bytes memory head = abi.encode(
            CREATE_TYPEHASH,
            p.owner,
            p.treasury,
            keccak256(abi.encodePacked(p.agents)),
            keccak256(abi.encodePacked(p.approvers)),
            keccak256(abi.encodePacked(p.tokens)),
            keccak256(abi.encodePacked(capHashes))
        );
        bytes memory tail =
            abi.encode(p.periodLength, p.firstBindCooldown, p.changeCooldown, p.tier, nonce, validUntil);
        return _hashTypedDataV4(keccak256(bytes.concat(head, tail)));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function mandateCount() external view returns (uint256) {
        return allMandates.length;
    }

    function _create(Mandate.InitParams calldata p) private returns (address org) {
        // The owner agreed to be the treasury by agreeing to the settings. No other address can be named
        // here, because it has not agreed to anything yet.
        if (p.treasury != p.owner) revert TreasuryNotOwner();
        org = Clones.clone(implementation);
        isMandate[org] = true;
        allMandates.push(org);
        Mandate(org).initialize(p, registry);
        emit MandateCreated(org, p.owner, p.treasury, p.tier);
    }
}
