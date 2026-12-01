// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Mandate} from "./Mandate.sol";
import {PayeeRegistry} from "./PayeeRegistry.sol";

/// @title MandateFactory
/// @notice Creates one Mandate (an EIP-1167 clone) per organisation and registers it as an org in the
///         PayeeRegistry. The owner is always passed in explicitly; it is never the caller by default.
///
/// @custom:upgrade-strategy Not upgradeable. The factory, the Mandate implementation it deploys and every
///         EIP-1167 clone it creates are immutable: there is no proxy admin and no implementation setter.
///         A fix means deploying a new factory (and a new PayeeRegistry) and moving each org to a new Mandate
///         by hand: the old Mandate's treasury allowance is revoked, a new one is granted, and payees bind again.
contract MandateFactory {
    error BadRegistry();

    address public immutable implementation;
    PayeeRegistry public immutable registry;

    mapping(address org => bool) public isMandate;
    address[] public allMandates;

    event MandateCreated(address indexed org, address indexed owner, address indexed treasury, uint8 tier);

    constructor(PayeeRegistry registry_) {
        if (address(registry_).code.length == 0) revert BadRegistry();
        registry = registry_;
        implementation = address(new Mandate());
    }

    function createMandate(Mandate.InitParams calldata p) external returns (address org) {
        org = Clones.clone(implementation);
        isMandate[org] = true;
        allMandates.push(org);
        Mandate(org).initialize(p, registry);
        emit MandateCreated(org, p.owner, p.treasury, p.tier);
    }

    function mandateCount() external view returns (uint256) {
        return allMandates.length;
    }
}
