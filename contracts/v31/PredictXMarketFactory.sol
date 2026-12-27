// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

import {PredictXMarkets} from "../v3/PredictXMarkets.sol";
import {PredictXOracle} from "../v3/PredictXOracle.sol";
import {V3Binding} from "./V3Binding.sol";

/// @notice Append-only registry of original V3 contracts. Each batch is a
/// separate test-token ledger. No privileged path exists to modify a batch.
contract PredictXMarketFactory is V3Binding {
    uint256 public constant MIN_LEAD = 15 minutes;
    uint256 public constant MAX_LEAD = 28 days;
    uint256 public constant REPORTER_DELAY = 600;
    address private constant ORIGINAL = 0xCb7635CA0102fD1b46A8089BF0046001cf6d2DAa;

    struct Batch {
        address markets;
        uint32 period;
        uint32 count;
        uint64 createdAt;
        bool automatic;
        bytes32 termsHash;
    }
    address public publisher;
    uint256 public publisherUntil;
    uint256 public batchCount;
    mapping(uint256 => Batch) private batches;
    mapping(address => uint256) public batchId;
    mapping(bytes32 => mapping(uint32 => mapping(uint256 => address))) public series;
    mapping(bytes32 => address) public listed;

    error PublisherOnly();
    error PublicationEnded();
    error InvalidBatch();
    error InvalidPeriod();
    error InvalidCutoff();
    error DuplicateMarket();
    error DuplicateSeries();
    error InvalidSource();
    error InvalidObservation();
    error OutsideWindow();

    event BatchCreated(uint256 indexed id, address indexed markets, uint32 indexed period,
        uint256 count, bool automatic, bytes32 termsHash);
    event Rolled(address indexed source, uint256 indexed sourceId, address indexed markets,
        bytes32 proofHash, uint256 anchorE8, uint256 closesAt);

    constructor(address oracle_, address publisher_) V3Binding(oracle_) {
        if (publisher_ == address(0) || publisher_ == address(this)) revert PublisherOnly();
        publisher = publisher_;
        publisherUntil = block.timestamp + 1 days;
        // Exclude identical already listed V3 terms on the public test network.
        if (network == VIBENET) {
            if (_marketOracle(ORIGINAL) != oracle) revert InvalidDeployment();
            PredictXMarkets legacy = PredictXMarkets(ORIGINAL);
            uint256 n = legacy.marketCount();
            for (uint256 id = 1; id <= n; ++id) {
                PredictXMarkets.Market memory m = legacy.market(id);
                if (m.asset == bytes32("BTC") || m.asset == bytes32("ETH")) {
                    listed[keccak256(abi.encode(m.asset, m.target, m.closesAt))] = ORIGINAL;
                }
            }
        }
    }

    function batch(uint256 id) external view returns (Batch memory) {
        if (id == 0 || id > batchCount) revert InvalidBatch();
        return batches[id];
    }

    function _step(uint32 period) private pure returns (uint256) {
        if (period == 1 hours) return 50;
        if (period == 1 days) return 200;
        if (period == 1 weeks) return 500;
        revert InvalidPeriod();
    }

    function _aligned(uint256 close, uint32 period) private pure returns (bool) {
        // Unix epoch was Thursday. Weeks end Monday 00:00 UTC.
        return close % period == (period == 1 weeks ? 4 days : 0);
    }

    /// @notice The bootstrap publisher permanently loses access after one day.
    function createBatch(uint32 period, PredictXMarkets.Definition[] calldata definitions)
        external returns (address markets)
    {
        if (msg.sender != publisher) revert PublisherOnly();
        if (block.timestamp >= publisherUntil) revert PublicationEnded();
        if (definitions.length == 0 || definitions.length > 64) revert InvalidBatch();
        _step(period);
        return _create(period, definitions, false);
    }

    /// @notice Anyone may pay gas for the next UTC interval. All five target
    /// prices are deterministic and depend only on the verified previous close.
    function roll(address source, uint256 id, uint32 period, bytes calldata proof)
        external returns (address markets)
    {
        _checkOracle();
        uint256 step = _step(period);
        if (batchId[source] == 0 || _marketOracle(source) != oracle) revert InvalidSource();
        PredictXMarkets.Market memory prior = PredictXMarkets(source).market(id);
        if ((prior.result != 1 && prior.result != 2) || !_aligned(prior.closesAt, period)) {
            revert InvalidSource();
        }
        uint256 close = prior.closesAt + period;
        if (block.timestamp < prior.observedAt + REPORTER_DELAY ||
            block.timestamp >= prior.closesAt + 1 days || close < block.timestamp + MIN_LEAD) {
            revert OutsideWindow();
        }
        if (proof.length != 192 || keccak256(proof) != prior.proofHash) revert InvalidObservation();
        (uint256 anchor, uint256 observedAt) =
            PredictXOracle(oracle).verify(prior.asset, prior.closesAt, proof);
        if (anchor != prior.price || observedAt != prior.observedAt) revert InvalidObservation();
        PredictXMarkets.Definition[] memory definitions = new PredictXMarkets.Definition[](5);
        for (uint256 i; i < 5; ++i) {
            uint256 target = anchor * (10_000 + i * step - 2 * step) / 10_000;
            definitions[i] = PredictXMarkets.Definition(prior.asset, target, close);
        }
        markets = _create(period, definitions, true);
        emit Rolled(source, id, markets, prior.proofHash, anchor, close);
    }

    function _create(uint32 period, PredictXMarkets.Definition[] memory definitions, bool automatic)
        private returns (address markets)
    {
        _checkOracle();
        uint256 n = definitions.length;
        for (uint256 i; i < n; ++i) {
            PredictXMarkets.Definition memory d = definitions[i];
            if ((d.asset != bytes32("BTC") && d.asset != bytes32("ETH")) ||
                d.target == 0 || d.target > 1e20) revert InvalidBatch();
            if (d.closesAt < block.timestamp + MIN_LEAD || d.closesAt > block.timestamp + MAX_LEAD ||
                !_aligned(d.closesAt, period)) revert InvalidCutoff();
            if (series[d.asset][period][d.closesAt] != address(0)) revert DuplicateSeries();
            bytes32 key = keccak256(abi.encode(d));
            if (listed[key] != address(0)) revert DuplicateMarket();
            // Reserve a specific strike, allowing several distinct strikes in one group.
            listed[key] = address(this);
        }
        markets = address(new PredictXMarkets(oracle, ORACLE_HASH, definitions));
        if (_marketOracle(markets) != oracle) revert InvalidDeployment();
        for (uint256 i; i < n; ++i) {
            PredictXMarkets.Definition memory d = definitions[i];
            series[d.asset][period][d.closesAt] = markets;
            listed[keccak256(abi.encode(d))] = markets;
        }
        uint256 id = ++batchCount;
        bytes32 digest = keccak256(abi.encode(definitions));
        batches[id] = Batch(markets, period, uint32(n), uint64(block.timestamp), automatic, digest);
        batchId[markets] = id;
        emit BatchCreated(id, markets, period, n, automatic, digest);
    }
}
