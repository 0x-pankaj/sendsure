// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice A token with a blocklist view but no paused() function. Test helper only.
contract NoPauseToken is ERC20 {
    mapping(address account => bool) public isBlacklisted;

    constructor() ERC20("No Pause USD", "npUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
