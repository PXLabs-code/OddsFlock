// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

/// @notice One test reporter attests three independent USD closes. This oracle
/// has its own EIP-712 domain and cannot serve a V3 production market.
contract FastOracle {
    bytes32 private constant DOMAIN_TYPE = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant DATA_TYPE = keccak256(
        "FastObservation(address market,uint256 round,bytes32 asset,uint256 closesAt,uint256 observedAt,uint256 coinbaseE8,uint256 bitstampE8,uint256 cryptoE8)"
    );
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    // No setter or delegatecall. Equal runtime hashes are independently verifiable.
    address public signer;
    uint256 public network;
    error BadDeployment();
    error BadScope();
    error NotReady();
    error BadPrices();
    error BadProof();

    constructor(address reporter) {
        if ((block.chainid != 31337 && block.chainid != 84538453) || reporter == address(0)) {
            revert BadDeployment();
        }
        signer = reporter;
        network = block.chainid;
    }

    function verify(address market, uint256 round, bytes32 asset, uint256 closesAt, bytes calldata proof)
        external view returns (uint256 price)
    {
        if (
            block.chainid != network || market == address(0) || round == 0 || round > 3 ||
            (asset != bytes32("BTC") && asset != bytes32("ETH")) ||
            closesAt == 0 || closesAt % 60 != 0 || closesAt > type(uint64).max
        ) revert BadScope();
        uint256 observedAt = closesAt + 60;
        if (block.timestamp < observedAt + 30) revert NotReady();
        if (proof.length != 192) revert BadProof();
        (uint256 a, uint256 b, uint256 c, bytes32 r, bytes32 s, uint8 v) =
            abi.decode(proof, (uint256, uint256, uint256, bytes32, bytes32, uint8));
        if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER) revert BadProof();
        uint256 low = a < b ? a : b;
        uint256 high = a > b ? a : b;
        if (c < low) low = c;
        if (c > high) high = c;
        if (low < 1e4 || high > 1e20 || (high - low) * 100 > low) revert BadPrices();
        price = a + b + c - low - high;

        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPE, keccak256("PredictX Fast Oracle"), keccak256("3.2"), block.chainid, address(this)
        ));
        bytes32 record = keccak256(abi.encode(DATA_TYPE, market, round, asset, closesAt, observedAt, a, b, c));
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", domain, record));
        if (ecrecover(digest, v, r, s) != signer) revert BadProof();
    }
}
