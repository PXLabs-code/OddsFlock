// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {FastOracle} from "./FastOracle.sol";

/// @notice Three bounded 5-minute batches, with exactly ten strikes per batch.
/// Test-only, no transferable tokens, deposits, external payouts or upgrade hooks.
/// Each whole share locks one unit: half from the trader and half from the test
/// reserve. All amounts except share counts and E8 prices are in micro units.
contract FastMarkets {
    uint256 public constant PERIOD = 300;
    uint256 public constant LEAD = 60;
    uint256 public constant PRICE = 500000;
    uint256 public constant FAUCET = 10000e6;
    uint256 public constant SHARE = 1e6;
    uint256 private constant ALL = 1023;

    struct Round {
        uint256 closesAt;
        uint256 btcAnchorE8;
        uint256 ethAnchorE8;
        uint256 btcPriceE8;
        uint256 ethPriceE8;
        uint256 yesMask;
        uint256 state; // 0 uncreated, 1 unresolved, 2 settled, 3 void
    }
    struct Agent {
        address agent;
        uint256 round;
        uint256 remainingMicro;
    }
    // Total possible shares are bounded by the initial test supply.
    struct Position {
        uint64 yes;
        uint64 no;
        uint64 agentYes;
        uint64 agentNo;
    }

    address public operator;
    FastOracle public oracle;
    uint256 public network;
    uint256 public currentRound;
    uint256 public totalSupply;
    uint256 public liquidity;
    uint256 public collateral;
    uint256 public totalBalances;
    bool public paused;
    bool public funded;
    mapping(uint256 => Round) public rounds;
    mapping(address => Agent) public agents;
    mapping(address => uint256) public nonces;
    mapping(address => uint256) public balanceOf;
    mapping(uint256 => mapping(uint256 => Position)) private positions;
    mapping(uint256 => bool) public claimed;

    event RoundOpened(uint256 indexed round, uint256 closesAt, uint256 btcAnchorE8, uint256 ethAnchorE8);
    event MarketCreated(uint256 indexed round, uint256 indexed index, bytes32 asset, uint256 targetE8, uint256 closesAt);
    event RoundSettled(uint256 indexed round, uint256 btcPriceE8, uint256 ethPriceE8, uint256 yesMask, bytes32 btcProofHash, bytes32 ethProofHash);
    event RoundVoided(uint256 indexed round);
    event Resolved(uint256 indexed round, uint256 indexed index, uint256 priceE8, uint256 result);
    event Faucet(address indexed owner, uint256 amountMicro);
    event AgentSet(address indexed owner, address indexed agent, uint256 indexed round, uint256 capMicro, uint256 nonce);
    event Traded(address indexed owner, address indexed actor, uint256 indexed round, uint256 mask, uint256 yesMask, bool buy, uint256 shares, uint256 amountMicro, uint256 nonce);
    event Claimed(address indexed owner, uint256 indexed round, uint256 payoutMicro, uint256 releasedMicro);
    event Paused(bool paused);

    error Network();
    error Access();
    error BadOracle();
    error BadTerms();
    error WrongRound();
    error Closed();
    error NoChange();
    error NotReady();
    error InvalidOrder();
    error BadNonce();
    error Cap();
    error Funds();
    error Positions();
    error NoClaim();

    // No mutable module can move funds out of the test ledger. The storage
    // addresses are set once in the constructor for stable runtime hashes.
    constructor(address oracle_, uint256 firstClose, uint256 btcAnchorE8, uint256 ethAnchorE8) {
        if (block.chainid != 31337 && block.chainid != 84538453) revert Network();
        if (
            oracle_.codehash != keccak256(type(FastOracle).runtimeCode) ||
            FastOracle(oracle_).network() != block.chainid || FastOracle(oracle_).signer() == address(0)
        ) revert BadOracle();
        network = block.chainid;
        operator = msg.sender;
        oracle = FastOracle(oracle_);
        liquidity = 1000000e6;
        totalSupply = liquidity;
        if (firstClose > block.timestamp + 420) revert BadTerms();
        _create(firstClose, btcAnchorE8, ethAnchorE8);
    }

    modifier onlyOperator() {
        if (block.chainid != network) revert Network();
        if (msg.sender != operator) revert Access();
        _;
    }

    function _create(uint256 close, uint256 btc, uint256 eth) private {
        if (
            close % 60 != 0 || close < block.timestamp + LEAD ||
            btc < 1e4 || btc > 1e20 || eth < 1e4 || eth > 1e20
        ) revert BadTerms();
        uint256 id = ++currentRound;
        rounds[id] = Round(close, btc, eth, 0, 0, 0, 1);
        emit RoundOpened(id, close, btc, eth);
        for (uint256 i; i < 10; ++i) {
            emit MarketCreated(id, i, i < 5 ? bytes32("BTC") : bytes32("ETH"), target(id, i), close);
        }
    }

    function target(uint256 round, uint256 index) public view returns (uint256) {
        if (round == 0 || round > currentRound || index >= 10) revert BadTerms();
        Round storage r = rounds[round];
        return (index < 5 ? r.btcAnchorE8 : r.ethAnchorE8) * (9900 + index % 5 * 50) / 10000;
    }

    function position(address owner, uint256 round, uint256 index) external view returns (uint256 yes, uint256 no) {
        if (owner != operator || index >= 10 || round == 0 || round > currentRound) revert BadTerms();
        Position storage p = positions[round][index];
        return (p.yes, p.no);
    }

    function faucet() external onlyOperator {
        if (funded) revert NoChange();
        funded = true;
        totalSupply += FAUCET;
        totalBalances += FAUCET;
        balanceOf[operator] += FAUCET;
        _invariant();
        emit Faucet(operator, FAUCET);
    }

    function setPaused(bool value) external onlyOperator {
        if (paused == value) revert NoChange();
        paused = value;
        emit Paused(value);
    }

    // A new allowance invalidates all old trade nonces and any prior grant's
    // permission to sell. Revocation remains possible when paused or expired.
    function setAgent(address agent, uint256 round, uint256 capMicro) external onlyOperator {
        if (round != currentRound) revert WrongRound();
        if (agent == address(0)) {
            if (capMicro != 0 || agents[operator].agent == address(0)) revert NoChange();
            delete agents[operator];
        } else {
            _open(round);
            if (agent == operator || agent == address(this) || capMicro < PRICE || capMicro > FAUCET) revert Cap();
            agents[operator] = Agent(agent, round, capMicro);
        }
        for (uint256 i; i < 10; ++i) {
            Position storage p = positions[round][i];
            p.agentYes = 0;
            p.agentNo = 0;
        }
        emit AgentSet(operator, agent, round, capMicro, nonces[operator]++);
    }

    function _open(uint256 round) private view {
        if (round != currentRound) revert WrongRound();
        if (paused || block.timestamp >= rounds[round].closesAt || rounds[round].state != 1) revert Closed();
    }

    function trade(
        address owner, uint256 round, uint256 mask, uint256 yesMask, bool buy, uint256 shares, uint256 nonce
    ) external returns (uint256 amountMicro) {
        if (block.chainid != network) revert Network();
        if (owner != operator) revert Access();
        _open(round);
        Agent storage a = agents[owner];
        bool delegated = msg.sender != owner;
        if (delegated && (msg.sender != a.agent || a.round != round)) revert Access();
        if (nonce != nonces[owner]++) revert BadNonce();
        if (mask == 0 || mask > ALL || (yesMask & mask) != yesMask || shares == 0 || shares > FAUCET / PRICE) {
            revert InvalidOrder();
        }
        for (uint256 i; i < 10; ++i) {
            if ((mask & (1 << i)) != 0) {
                _move(positions[round][i], (yesMask & (1 << i)) != 0, buy, uint64(shares), delegated);
                amountMicro += PRICE * shares;
            }
        }
        if (buy) {
            if (delegated) {
                if (a.remainingMicro < amountMicro) revert Cap();
                a.remainingMicro -= amountMicro;
            }
            if (balanceOf[owner] < amountMicro || liquidity < amountMicro) revert Funds();
            balanceOf[owner] -= amountMicro;
            totalBalances -= amountMicro;
            liquidity -= amountMicro;
            collateral += amountMicro * 2;
        } else {
            balanceOf[owner] += amountMicro;
            totalBalances += amountMicro;
            liquidity += amountMicro;
            collateral -= amountMicro * 2;
        }
        _invariant();
        emit Traded(owner, msg.sender, round, mask, yesMask, buy, shares, amountMicro, nonce);
    }

    function _move(Position storage p, bool yes, bool buy, uint64 amount, bool delegated) private {
        uint64 held = yes ? p.yes : p.no;
        uint64 saleable = yes ? p.agentYes : p.agentNo;
        if (buy) {
            held += amount;
            if (delegated) saleable += amount;
        } else {
            if (held < amount || (delegated && saleable < amount)) revert Positions();
            held -= amount;
            if (delegated) saleable -= amount;
            if (saleable > held) saleable = held;
        }
        if (yes) {
            p.yes = held;
            p.agentYes = saleable;
        } else {
            p.no = held;
            p.agentNo = saleable;
        }
    }

    // Atomic across both assets. A bad second signature leaves no first lock.
    function settle(uint256 round, bytes calldata btcProof, bytes calldata ethProof) external onlyOperator {
        Round storage r = rounds[round];
        if (round != currentRound || r.state != 1) revert WrongRound();
        if (block.timestamp < r.closesAt + 90 || block.timestamp >= r.closesAt + 1 days) revert NotReady();
        uint256 btc = oracle.verify(address(this), round, bytes32("BTC"), r.closesAt, btcProof);
        uint256 eth = oracle.verify(address(this), round, bytes32("ETH"), r.closesAt, ethProof);
        r.btcPriceE8 = btc;
        r.ethPriceE8 = eth;
        uint256 yesMask;
        for (uint256 i; i < 10; ++i) {
            uint256 price = i < 5 ? btc : eth;
            bool yes = price >= target(round, i);
            if (yes) yesMask |= 1 << i;
            emit Resolved(round, i, price, yes ? 1 : 2);
        }
        r.yesMask = yesMask;
        r.state = 2;
        emit RoundSettled(round, btc, eth, yesMask, keccak256(btcProof), keccak256(ethProof));
    }

    function voidRound(uint256 round) external onlyOperator {
        Round storage r = rounds[round];
        if (round != currentRound || r.state != 1) revert WrongRound();
        if (block.timestamp < r.closesAt + 1 days) revert NotReady();
        r.state = 3;
        for (uint256 i; i < 10; ++i) emit Resolved(round, i, 0, 3);
        emit RoundVoided(round);
    }

    // The caller can neither alter the interval nor pick a different anchor.
    function roll(uint256 round) external onlyOperator {
        Round storage r = rounds[round];
        if (round != currentRound || round >= 3 || r.state != 2) revert WrongRound();
        _create(r.closesAt + PERIOD, r.btcPriceE8, r.ethPriceE8);
    }

    function claim(address owner, uint256 round) external onlyOperator returns (uint256 payoutMicro) {
        if (owner != operator) revert Access();
        Round storage r = rounds[round];
        if (r.state < 2 || claimed[round]) revert NoClaim();
        uint256 releasedMicro;
        for (uint256 i; i < 10; ++i) {
            Position storage p = positions[round][i];
            uint256 shares = uint256(p.yes) + p.no;
            releasedMicro += shares * SHARE;
            if (r.state == 3) payoutMicro += shares * PRICE;
            else payoutMicro += uint256((r.yesMask & (1 << i)) != 0 ? p.yes : p.no) * SHARE;
            delete positions[round][i];
        }
        if (releasedMicro == 0) revert NoClaim();
        claimed[round] = true;
        collateral -= releasedMicro;
        liquidity += releasedMicro - payoutMicro;
        totalBalances += payoutMicro;
        balanceOf[owner] += payoutMicro;
        _invariant();
        emit Claimed(owner, round, payoutMicro, releasedMicro);
    }

    function _invariant() private view {
        assert(totalSupply == liquidity + collateral + totalBalances && totalBalances == balanceOf[operator]);
    }
}
