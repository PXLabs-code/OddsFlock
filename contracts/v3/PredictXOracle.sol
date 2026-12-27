// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

/// @notice A testnet-only, single-reporter oracle. The reporter attests the three
/// public USD closes. Anyone can verify them and submit the same attestation.
contract PredictXOracle {
    address public signer;

    bytes32 private constant DOMAIN_TYPE = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant DATA_TYPE = keccak256(
        "Observation(bytes32 asset,uint256 closesAt,uint256 observedAt,uint256 coinbaseE8,uint256 bitstampE8,uint256 cryptoE8)"
    );
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    error InvalidReporter();
    error InvalidProof();
    error InvalidPrices();
    error NotReady();

    constructor(address reporter) {
        if ((block.chainid != 31337 && block.chainid != 84538453) || reporter == address(0)) {
            revert InvalidReporter();
        }
        signer = reporter;
    }

    /// @notice First full UTC minute at or after close. Allow 30 seconds for feeds to finalize.
    /// @dev The market enforces eligible symbols and its own final settlement deadline.
    function verify(bytes32 asset, uint256 closesAt, bytes calldata proof)
        external view returns (uint256 price, uint256 observedAt)
    {
        if (asset == bytes32(0) || closesAt == 0 || proof.length != 192) revert InvalidProof();
        observedAt = (closesAt + 59) / 60 * 60 + 60;
        if (block.timestamp < observedAt + 30) revert NotReady();
        (uint256 a, uint256 b, uint256 c, bytes32 r, bytes32 s, uint8 v) =
            abi.decode(proof, (uint256, uint256, uint256, bytes32, bytes32, uint8));
        if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER) revert InvalidProof();
        uint256 low = a < b ? a : b;
        uint256 high = a > b ? a : b;
        if (c < low) low = c;
        if (c > high) high = c;
        if (low == 0 || high > 1e20 || (high - low) * 100 > low) revert InvalidPrices();
        price = a + b + c - low - high;

        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPE, keccak256("PredictX Oracle"), keccak256("3"), block.chainid, address(this)
        ));
        bytes32 record = keccak256(abi.encode(DATA_TYPE, asset, closesAt, observedAt, a, b, c));
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", domain, record));
        if (ecrecover(digest, v, r, s) != signer) revert InvalidProof();
    }
}
