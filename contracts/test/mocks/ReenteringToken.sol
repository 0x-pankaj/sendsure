// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockFiatToken} from "./MockFiatToken.sol";

/// @notice A token that calls back into Mandate.settle() from inside transferFrom, once. Test helper only.
contract ReenteringToken is MockFiatToken {
    address public target;
    bytes public claim;
    bytes public payeeSig;
    bool public tried;
    bool public blocked;

    constructor() MockFiatToken("Reentering USD", "rUSD") {}

    function arm(address target_, bytes calldata claim_, bytes calldata payeeSig_) external {
        target = target_;
        claim = claim_;
        payeeSig = payeeSig_;
        tried = false;
        blocked = false;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (target != address(0) && !tried) {
            tried = true;
            (bool ok,) =
                target.call(abi.encodeWithSignature("settle(bytes,bytes,bytes32)", claim, payeeSig, bytes32(0)));
            blocked = !ok;
        }
        return super.transferFrom(from, to, value);
    }
}
