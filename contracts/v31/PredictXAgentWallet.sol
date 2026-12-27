// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

import {PredictXMarkets} from "../v3/PredictXMarkets.sol";
import {V3Binding} from "./V3Binding.sol";

/// @notice Single-owner, single-market-contract development wallet. Only the
/// owner can recover test tokens. No native payments, allowances or arbitrary calls.
contract PredictXAgentWallet is V3Binding {
    uint256 private constant UNIT = 1_000_000;
    uint256 private constant BPS = 10_000;

    struct Policy {
        address agent;
        uint64 expiresAt;       // exclusive
        uint64 yesMask;         // market id n is bit (n-1)
        uint64 noMask;
        uint256 budgetMicro;    // lifetime gross buy cost
        uint256 dailyMicro;     // UTC-day gross buy cost
        uint256 perTradeMicro;  // maximum consideration in either direction
        uint256 maxRiskMicro;   // open cost plus losses realized to date
        uint16 maxBuyBps;       // absolute price ceiling in basis points of face
        uint16 minSellBps;      // absolute price floor
        uint16 maxSlippageBps;  // relative to the live pre-trade marginal price
    }

    address public owner;
    PredictXMarkets public markets;
    Policy private authorization;
    uint256 public nonce;
    uint256 public spentMicro;
    uint256 public openCostMicro;
    uint256 public lossMicro;
    uint256 private spendDay;
    uint256 private dayCost;
    mapping(uint256 => mapping(bool => uint256)) public costMicro;

    error OwnerOnly();
    error AgentOnly();
    error InvalidPolicy();
    error Expired();
    error InvalidNonce();
    error NotAllowed();
    error BudgetLimit();
    error DailyLimit();
    error TradeLimit();
    error RiskLimit();
    error PriceLimit();
    error SlippageLimit();
    error InvalidAmount();

    event Configured(address indexed agent, uint256 indexed nonce, Policy policy);
    event Rotated(address indexed previous, address indexed agent, uint256 indexed nonce);
    event Revoked(address indexed previous, uint256 indexed nonce);
    event Funded(uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event Executed(address indexed caller, uint256 indexed id, uint256 indexed nonce,
        bool yes, bool buy, uint256 shares, uint256 amount, uint256 marketNonce);
    event Collected(address indexed caller, uint256 indexed id, uint256 indexed nonce, uint256 payout);

    constructor(address markets_) V3Binding(_marketOracle(markets_)) {
        owner = msg.sender;
        markets = PredictXMarkets(markets_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OwnerOnly();
        _;
    }

    function policy() external view returns (Policy memory) { return authorization; }

    function dailySpentMicro() public view returns (uint256) {
        return spendDay == block.timestamp / 1 days ? dayCost : 0;
    }

    function riskMicro() public view returns (uint256) { return openCostMicro + lossMicro; }

    function _marketCheck() private view {
        _checkOracle();
        if (_marketOracle(address(markets)) != oracle) revert InvalidDeployment();
    }

    function _validAgent(address agent) private view returns (bool) {
        return agent != address(0) && agent != owner && agent != address(this) &&
            agent != address(markets) && agent != oracle;
    }

    /// @notice Reauthorization never replenishes allowances, losses or daily spend.
    function configure(Policy calldata next) external onlyOwner {
        _marketCheck();
        uint256 mask = uint256(next.yesMask | next.noMask);
        if (!_validAgent(next.agent) || next.expiresAt <= block.timestamp ||
            mask == 0 || (mask >> markets.marketCount()) != 0 ||
            next.perTradeMicro == 0 || next.dailyMicro == 0 || next.budgetMicro == 0 ||
            next.maxRiskMicro == 0 || next.maxBuyBps == 0 || next.maxBuyBps > BPS ||
            next.minSellBps == 0 || next.minSellBps > BPS || next.maxSlippageBps > BPS) {
            revert InvalidPolicy();
        }
        authorization = next;
        emit Configured(next.agent, ++nonce, next);
    }

    function rotate(address next) external onlyOwner {
        address previous = authorization.agent;
        if (previous == address(0) || previous == next || !_validAgent(next)) revert InvalidPolicy();
        if (authorization.expiresAt <= block.timestamp) revert Expired();
        authorization.agent = next;
        emit Rotated(previous, next, ++nonce);
    }

    function revoke() external onlyOwner {
        address previous = authorization.agent;
        if (previous == address(0)) revert InvalidPolicy();
        delete authorization;
        emit Revoked(previous, ++nonce);
    }

    function faucet() external onlyOwner returns (uint256 amount) {
        _marketCheck();
        amount = markets.faucet();
        emit Funded(amount);
    }

    function withdraw(uint256 amount) external onlyOwner {
        _marketCheck();
        if (amount == 0 || !markets.transfer(owner, amount)) revert InvalidAmount();
        emit Withdrawn(owner, amount);
    }

    function _authorize(uint256 id, uint256 expectedNonce) private view returns (Policy memory p) {
        _marketCheck();
        if (nonce != expectedNonce) revert InvalidNonce();
        if (id == 0 || id > 64) revert NotAllowed();
        if (msg.sender == owner) return p;
        p = authorization;
        if (msg.sender != p.agent || p.agent == address(0)) revert AgentOnly();
        if (block.timestamp >= p.expiresAt) revert Expired();
    }

    function _limits(Policy memory p, uint256 id, bool yes, bool buy, uint256 shares, uint256 limit)
        private view
    {
        if (((yes ? p.yesMask : p.noMask) & (uint256(1) << (id - 1))) == 0) revert NotAllowed();
        if (shares == 0 || shares > 10_000) revert InvalidAmount();
        uint256 face = shares * UNIT;
        if (limit == 0 || limit > face) revert PriceLimit();
        if (limit > p.perTradeMicro) revert TradeLimit();
        if (buy ? limit * BPS > face * p.maxBuyBps : limit * BPS < face * p.minSellBps) {
            revert PriceLimit();
        }
        // The key cannot supply its own reference price. Use the exact opposite
        // reserve ratio, including price impact, without rounded display BPS.
        PredictXMarkets.Market memory m = markets.market(id);
        uint256 notional = face * (yes ? m.noReserve : m.yesReserve);
        uint256 scaled = limit * BPS * (m.yesReserve + m.noReserve);
        if (buy ? scaled > notional * (BPS + p.maxSlippageBps)
                : scaled < notional * (BPS - p.maxSlippageBps)) revert SlippageLimit();
    }

    function _bookBuy(Policy memory p, uint256 id, bool yes, uint256 amount) private {
        spentMicro += amount;
        if (spentMicro > p.budgetMicro) revert BudgetLimit();
        dayCost = dailySpentMicro() + amount;
        if (dayCost > p.dailyMicro) revert DailyLimit();
        spendDay = block.timestamp / 1 days;
        costMicro[id][yes] += amount;
        openCostMicro += amount;
        if (riskMicro() > p.maxRiskMicro) revert RiskLimit();
    }

    function _release(uint256 cost, uint256 proceeds) private {
        openCostMicro -= cost;
        if (cost > proceeds) lossMicro += cost - proceeds;
    }

    /// @notice The owner can always close positions but cannot buy through
    /// this escape path. All order amounts are integer micro-pxUSDC.
    function trade(uint256 id, bool yes, bool buy, uint256 shares, uint256 limitMicro,
        uint256 deadline, uint256 expectedNonce) external returns (uint256 amount)
    {
        Policy memory p = _authorize(id, expectedNonce);
        if (msg.sender == owner) {
            if (buy) revert NotAllowed();
        } else {
            if (deadline >= p.expiresAt) revert Expired();
            _limits(p, id, yes, buy, shares, limitMicro);
        }
        uint256 marketNonce = markets.nonces(address(this));
        ++nonce;
        if (buy) {
            amount = markets.buy(id, yes, shares, limitMicro, deadline, marketNonce);
            _bookBuy(p, id, yes, amount);
        } else {
            PredictXMarkets.Position memory pos = markets.position(id, address(this));
            amount = markets.sell(id, yes, shares, limitMicro, deadline, marketNonce);
            if (msg.sender != owner && amount > p.perTradeMicro) revert TradeLimit();
            // Round partial releases down. The final exit releases all dust.
            uint256 removed = costMicro[id][yes] * shares / (yes ? pos.yes : pos.no);
            costMicro[id][yes] -= removed;
            _release(removed, amount);
        }
        emit Executed(msg.sender, id, expectedNonce, yes, buy, shares, amount, marketNonce);
    }

    function claim(uint256 id, uint256 expectedNonce) external returns (uint256 payout) {
        Policy memory p = _authorize(id, expectedNonce);
        if (msg.sender != owner) {
            uint256 bit = uint256(1) << (id - 1);
            PredictXMarkets.Position memory pos = markets.position(id, address(this));
            if (((p.yesMask | p.noMask) & bit) == 0 ||
                (pos.yes > 0 && (p.yesMask & bit) == 0) ||
                (pos.no > 0 && (p.noMask & bit) == 0)) revert NotAllowed();
        }
        ++nonce;
        payout = markets.claim(id);
        _release(costMicro[id][true] + costMicro[id][false], payout);
        delete costMicro[id][true];
        delete costMicro[id][false];
        emit Collected(msg.sender, id, expectedNonce, payout);
    }
}
