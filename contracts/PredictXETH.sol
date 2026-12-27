// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

/// @title PredictX fully collateralized test ETH rounds
/// @notice Only Base Vibenet and disposable local Anvil chains. No administrator,
///         token approvals, external price source, upgrade hook or balance sweep.
/// @dev All amounts and reserves are in wei. Traders hold whole, nontransferable
///      shares worth UNIT each if correct. The three metrics are practice exercises:
///      transactions, addresses and open positions can be influenced by participants.
contract PredictXETH {
    uint256 public constant LOCAL_CHAIN_ID = 31337;
    uint256 public constant BASE_VIBENET_CHAIN_ID = 84538453;
    uint256 public constant UNIT = 1e12;
    uint256 public constant SEED = 0.01 ether;
    uint256 public constant MAX_SHARES = 10_000;
    uint256 public constant MAX_ORDER_LIFETIME = 120;
    uint256 private constant MAX_RESERVE = type(uint120).max;
    uint256 private constant BPS = 10_000;

    struct Market {
        string question;
        string rules;
        uint256 closesAt;
        uint256 yesBps;
        uint256 yesReserve;
        uint256 noReserve;
        uint256 volume;
        uint256 result; // 0 = unresolved, 1 = YES, 2 = NO
        uint256 kind;
        uint256 target;
        uint256 progress;
        address liquidityProvider;
        bool liquidityClaimed;
        uint256 liquidityPayout; // winning reserve, fixed at settlement
        uint256 collateral; // remaining native ETH liability of this round
    }

    struct Position {
        // Retain historical quantities after redemption. A claimed position cannot pay twice.
        uint256 yes;
        uint256 no;
        bool claimed;
        uint256 payout;
    }

    uint256 public marketCount;
    uint256 public totalCollateral;
    mapping(uint256 => uint256) public activeRound;
    mapping(address => uint256) public nonces;
    mapping(uint256 => Market) private markets;
    mapping(uint256 => mapping(address => Position)) private positions;
    mapping(uint256 => mapping(address => bool)) private countedBuyer;
    bool private entered;

    error UnsupportedNetwork();
    error ReentrantCall();
    error InvalidKind();
    error InvalidPayment();
    error RoundActive();
    error MarketMissing();
    error TradingClosed();
    error InvalidShares();
    error InvalidNonce();
    error OrderExpired();
    error DeadlineTooLong();
    error NoProceeds();
    error PriceLimit();
    error InsufficientShares();
    error ReserveLimit();
    error ResolutionUnavailable();
    error AlreadyResolved();
    error NotResolved();
    error NoPosition();
    error AlreadyClaimed();
    error NotLiquidityProvider();
    error TransferFailed();

    event MarketCreated(uint256 indexed id, uint256 closesAt, uint256 yesBps);
    event RoundOpened(uint256 indexed id, uint256 indexed kind, uint256 target);
    event Traded(
        uint256 indexed id, address indexed user, bool yes, bool isBuy,
        uint256 shares, uint256 amount, uint256 nonce
    );
    event Resolved(uint256 indexed id, uint256 result);
    event Claimed(uint256 indexed id, address indexed user, uint256 payout);
    event LiquidityClaimed(uint256 indexed id, address indexed provider, uint256 payout);

    constructor() {
        _checkNetwork();
    }

    // All external state changes share one lock, including calls that send no ETH.
    modifier guarded() {
        _checkNetwork();
        if (entered) revert ReentrantCall();
        entered = true;
        _;
        // Forced transfers can increase balance, never a pool's recorded collateral.
        assert(address(this).balance >= totalCollateral);
        entered = false;
    }

    function _checkNetwork() private view {
        if (block.chainid != LOCAL_CHAIN_ID && block.chainid != BASE_VIBENET_CHAIN_ID) {
            revert UnsupportedNetwork();
        }
    }

    function market(uint256 id) external view returns (Market memory m) {
        m = _market(id);
        if (m.kind == 1) {
            m.question = "Will trading volume reach 0.001 ETH in 24 hours?";
            m.rules = "YES if buy costs plus sale proceeds reach 0.001 test ETH by close. Repeat trades count.";
            m.progress = m.volume;
        } else if (m.kind == 2) {
            m.question = "Will at least 5 addresses buy in 3 days?";
            m.rules = "YES if at least 5 distinct addresses buy either side by close. Selling does not remove a buyer.";
        } else {
            m.question = "Will traders hold at least 500 YES shares at the end of 7 days?";
            m.rules = "YES if at least 500 YES shares are held outside the pool at close. Sales reduce the count.";
        }
    }

    function position(uint256 id, address user) external view returns (Position memory) {
        _market(id);
        return positions[id][user];
    }

    /// @notice The seeder alone owns the residual winning reserve. Every subsequent
    ///         round requires a new exact seed and an already settled predecessor.
    function openRound(uint256 kind) external payable guarded returns (uint256 id) {
        if (kind == 0 || kind > 3) revert InvalidKind();
        if (msg.value != SEED) revert InvalidPayment();
        uint256 previous = activeRound[kind];
        if (previous != 0 && markets[previous].result == 0) revert RoundActive();

        id = ++marketCount;
        activeRound[kind] = id;
        Market storage m = markets[id];
        m.kind = kind;
        m.closesAt = block.timestamp + (kind == 1 ? 1 days : (kind == 2 ? 3 days : 7 days));
        m.target = kind == 1 ? 0.001 ether : (kind == 2 ? 5 : 500);
        m.yesBps = BPS / 2;
        m.yesReserve = SEED;
        m.noReserve = SEED;
        m.liquidityProvider = msg.sender;
        m.collateral = SEED;
        totalCollateral += SEED;
        emit MarketCreated(id, m.closesAt, m.yesBps);
        emit RoundOpened(id, kind, m.target);
    }

    function quote(uint256 id, bool yes, bool isBuy, uint256 shares) external view returns (uint256 amount) {
        return _quote(_open(id), yes, isBuy, shares);
    }

    /// @notice Send exactly maxCost. Return any unused wei to the same caller
    ///         immediately. A failed refund reverts the entire purchase.
    function buy(uint256 id, bool yes, uint256 shares, uint256 maxCost, uint256 deadline, uint256 nonce)
        external payable guarded returns (uint256 amount)
    {
        if (msg.value != maxCost) revert InvalidPayment();
        amount = _trade(id, yes, true, shares, maxCost, deadline, nonce);
        _pay(maxCost - amount);
    }

    function sell(uint256 id, bool yes, uint256 shares, uint256 minProceeds, uint256 deadline, uint256 nonce)
        external guarded returns (uint256 amount)
    {
        amount = _trade(id, yes, false, shares, minProceeds, deadline, nonce);
        _pay(amount);
    }

    /// @notice Permissionless settlement never calls a trader or the seeder.
    ///         A recipient that refuses ETH cannot block settlement or the next round.
    function settleRound(uint256 id) external guarded returns (uint256 result) {
        Market storage m = _market(id);
        if (m.result != 0) revert AlreadyResolved();
        if (block.timestamp < m.closesAt) revert ResolutionUnavailable();
        uint256 progress = m.kind == 1 ? m.volume : m.progress;
        result = progress >= m.target ? 1 : 2;
        m.result = result;
        m.liquidityPayout = result == 1 ? m.yesReserve : m.noReserve;
        emit Resolved(id, result);
    }

    function claim(uint256 id) external guarded returns (uint256 payout) {
        Market storage m = _market(id);
        if (m.result == 0) revert NotResolved();
        Position storage p = positions[id][msg.sender];
        if (p.claimed) revert AlreadyClaimed();
        if (p.yes == 0 && p.no == 0) revert NoPosition();
        payout = (m.result == 1 ? p.yes : p.no) * UNIT;
        p.claimed = true;
        p.payout = payout;
        _debit(m, payout);
        emit Claimed(id, msg.sender, payout);
        _pay(payout);
    }

    function claimLiquidity(uint256 id) external guarded returns (uint256 payout) {
        Market storage m = _market(id);
        if (msg.sender != m.liquidityProvider) revert NotLiquidityProvider();
        if (m.result == 0) revert NotResolved();
        if (m.liquidityClaimed) revert AlreadyClaimed();
        payout = m.liquidityPayout;
        m.liquidityClaimed = true;
        _debit(m, payout);
        emit LiquidityClaimed(id, msg.sender, payout);
        _pay(payout);
    }

    function _market(uint256 id) private view returns (Market storage m) {
        if (id == 0 || id > marketCount) revert MarketMissing();
        return markets[id];
    }

    function _open(uint256 id) private view returns (Market storage m) {
        m = _market(id);
        if (block.timestamp >= m.closesAt || m.result != 0) revert TradingClosed();
    }

    /// @dev Buying mints matching outcome pairs equal to cost; selling burns
    ///      pairs equal to proceeds. Round toward the pool at single-wei precision.
    ///      Each factor is bounded by uint120.max + 1e16, so products fit uint256.
    function _quote(Market storage m, bool yes, bool isBuy, uint256 shares) private view returns (uint256) {
        if (shares == 0 || shares > MAX_SHARES) revert InvalidShares();
        uint256 q = shares * UNIT;
        uint256 a = yes ? m.yesReserve : m.noReserve;
        uint256 b = yes ? m.noReserve : m.yesReserve;
        uint256 k = a * b;
        uint256 low;
        uint256 high;
        if (isBuy) {
            low = q >= a ? q - a + 1 : 1;
            high = q;
            while (low < high) {
                uint256 mid = (low + high) / 2;
                if ((a + mid - q) * (b + mid) >= k) high = mid;
                else low = mid + 1;
            }
            if (b + low > MAX_RESERVE) revert ReserveLimit();
        } else {
            high = q < b ? q - 1 : b - 1;
            while (low < high) {
                uint256 mid = (low + high + 1) / 2;
                if ((a + q - mid) * (b - mid) >= k) low = mid;
                else high = mid - 1;
            }
            if (low == 0) revert NoProceeds();
            if (a + q - low > MAX_RESERVE) revert ReserveLimit();
        }
        return low;
    }

    /// @dev While open: collateral = yesReserve + external YES * UNIT
    ///                            = noReserve + external NO * UNIT.
    ///      At close only one side pays, including the seeder's residual reserve.
    function _trade(
        uint256 id, bool yes, bool isBuy, uint256 shares, uint256 limit, uint256 deadline, uint256 nonce
    ) private returns (uint256 amount) {
        if (block.timestamp > deadline) revert OrderExpired();
        if (deadline > block.timestamp + MAX_ORDER_LIFETIME) revert DeadlineTooLong();
        if (nonce != nonces[msg.sender]) revert InvalidNonce();
        Market storage m = _open(id);
        Position storage p = positions[id][msg.sender];
        amount = _quote(m, yes, isBuy, shares);
        uint256 q = shares * UNIT;
        if (limit == 0 || limit > q) revert PriceLimit();
        if (isBuy) {
            if (amount > limit) revert PriceLimit();
            if (yes) p.yes += shares;
            else p.no += shares;
            m.yesReserve = m.yesReserve + amount - (yes ? q : 0);
            m.noReserve = m.noReserve + amount - (yes ? 0 : q);
            m.collateral += amount;
            totalCollateral += amount;
        } else {
            if (amount < limit) revert PriceLimit();
            if (shares > (yes ? p.yes : p.no)) revert InsufficientShares();
            if (yes) p.yes -= shares;
            else p.no -= shares;
            m.yesReserve = m.yesReserve + (yes ? q : 0) - amount;
            m.noReserve = m.noReserve + (yes ? 0 : q) - amount;
            _debit(m, amount);
        }
        uint256 total = m.yesReserve + m.noReserve;
        uint256 bps = (m.noReserve * BPS + total / 2) / total;
        m.yesBps = bps == 0 ? 1 : (bps == BPS ? BPS - 1 : bps);
        m.volume += amount;
        if (m.kind == 2 && isBuy && !countedBuyer[id][msg.sender]) {
            countedBuyer[id][msg.sender] = true;
            ++m.progress;
        } else if (m.kind == 3 && yes) {
            m.progress = isBuy ? m.progress + shares : m.progress - shares;
        }
        ++nonces[msg.sender];
        emit Traded(id, msg.sender, yes, isBuy, shares, amount, nonce);
    }

    function _debit(Market storage m, uint256 amount) private {
        // Checked per-round subtraction prevents borrowing another round's backing.
        m.collateral -= amount;
        totalCollateral -= amount;
    }

    function _pay(uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
