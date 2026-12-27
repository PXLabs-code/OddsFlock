// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

import {PredictXMarkets} from "../v3/PredictXMarkets.sol";
import {PredictXOracle} from "../v3/PredictXOracle.sol";

/// @notice Only the test-token V3 deployment family is supported. In production
/// builds the Vibenet addresses are pinned as well as both runtime hashes.
abstract contract V3Binding {
    bytes32 internal constant MARKET_HASH = 0x56ab5599e4b15ad990f4d19bb23a9dc0bb8fc941bc38dfa8e2ade13c0e34f72e;
    bytes32 internal constant ORACLE_HASH = 0x81551478af96480fc5c55ffdace61adee663329915df8f32541dd4f197490254;
    address internal constant PUBLIC_ORACLE = 0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD;
    address internal constant PUBLIC_REPORTER = 0x3570c23025E12f398dA394965E5Ba4661BaD8F18;
    uint256 internal constant VIBENET = 84538453;
    uint256 internal constant LOCAL = 31337;

    address public oracle;
    address public signer;
    uint256 public network;

    error UnsupportedNetwork();
    error InvalidDeployment();

    constructor(address oracle_) {
        if (block.chainid != LOCAL && block.chainid != VIBENET) revert UnsupportedNetwork();
        network = block.chainid;
        if (oracle_.codehash != ORACLE_HASH) revert InvalidDeployment();
        oracle = oracle_;
        signer = PredictXOracle(oracle_).signer();
        _checkOracle();
    }

    function _checkOracle() internal view {
        if (block.chainid != network) revert UnsupportedNetwork();
        if (oracle.codehash != ORACLE_HASH || signer == address(0) ||
            (network == VIBENET && (oracle != PUBLIC_ORACLE || signer != PUBLIC_REPORTER)) ||
            PredictXOracle(oracle).signer() != signer) revert InvalidDeployment();
    }

    function _marketOracle(address markets) internal view returns (address) {
        if (markets.codehash != MARKET_HASH || PredictXMarkets(markets).oracleCodeHash() != ORACLE_HASH) {
            revert InvalidDeployment();
        }
        return PredictXMarkets(markets).oracle();
    }
}
