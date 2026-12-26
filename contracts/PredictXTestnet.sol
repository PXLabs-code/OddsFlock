// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

/// @title PredictX binary test markets
/// @notice Nontransferable, nonredeemable points only. Every value and reserve is in
///         hundredths of a point, except whole user shares, UNIX seconds and prices in bps.
/// @dev No token approvals, external calls, native deposits, withdrawals or upgrades.
contract PredictXTestnet {
    uint256 public constant LOCAL_CHAIN_ID = 31337;
    uint256 public constant SEPOLIA_CHAIN_ID = 11155111;
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    uint256 public constant BASE_VIBENET_CHAIN_ID = 84538453;
    uint256 public constant TEMPO_MODERATO_CHAIN_ID = 42431;
    uint256 public constant UNIT = 100;
    uint256 public constant STARTING_CREDIT = 10_000 * UNIT;
    uint256 public constant INITIAL_RESERVES = 20_000 * UNIT;
    uint256 public constant MAX_SHARES = 10_000;
    uint256 public constant RESOLUTION_WINDOW = 1 days;
    uint256 private constant BPS = 10_000;
    // Even after adding MAX_SHARES * UNIT, two reserves multiply safely in uint256.
    uint256 private constant MAX_RESERVE = type(uint120).max;

    struct Account {
        uint256 balance;
        bool funded;
        uint256 nonce;
    }

    struct Market {
        string question;
        string rules;
        uint256 closesAt;
        uint256 yesBps;
        uint256 yesReserve;
        uint256 noReserve;
        uint256 volume;
        bool paused;
        uint256 result; // 0 = unresolved, 1 = YES, 2 = NO, 3 = void (50/50)
        uint256 kind; // 0 = owner-created, 1..3 = immutable on-chain experiments
        uint256 target;
        uint256 progress;
    }

    struct Position {
        uint256 yes;
        uint256 no;
        // Quantities remain visible for historical reporting after redemption.
        bool claimed;
        uint256 payout;
    }

    address public owner;
    uint256 public marketCount;
    mapping(uint256 => uint256) public activeRound; // latest ID per kind, even after settlement
    mapping(uint256 => mapping(address => bool)) private countedBuyer;
    mapping(address => Account) private accounts;
    mapping(uint256 => Market) private markets;
    mapping(uint256 => mapping(address => Position)) private positions;

    error UnsupportedNetwork();
    error NotOwner();
    error AlreadyFunded();
    error InvalidMarket();
    error MarketMissing();
    error InvalidKind();
    error RoundActive();
    error WrongMarketKind();
    error TradingPaused();
    error TradingClosed();
    error InvalidShares();
    error OrderExpired();
    error InvalidNonce();
    error PriceLimit();
    error InsufficientBalance();
    error InsufficientShares();
    error NoProceeds();
    error ReserveLimit();
    error ResolutionUnavailable();
    error AlreadyResolved();
    error NotResolved();
    error NoPosition();
    error AlreadyClaimed();

    event Funded(address indexed user, uint256 amount);
    event MarketCreated(uint256 indexed id, uint256 closesAt, uint256 yesBps);
    event RoundOpened(uint256 indexed id, uint256 indexed kind, uint256 target);
    event PauseChanged(uint256 indexed id, bool paused);
    event Traded(
        uint256 indexed id, address indexed user, bool yes, bool isBuy,
        uint256 shares, uint256 amount, uint256 nonce
    );
    event Resolved(uint256 indexed id, uint256 result);
    event Claimed(uint256 indexed id, address indexed user, uint256 payout);

    modifier onlyTestnet() {
        if (block.chainid != LOCAL_CHAIN_ID && block.chainid != SEPOLIA_CHAIN_ID
            && block.chainid != BASE_SEPOLIA_CHAIN_ID
            && block.chainid != BASE_VIBENET_CHAIN_ID
            && block.chainid != TEMPO_MODERATO_CHAIN_ID) revert UnsupportedNetwork();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() onlyTestnet {
        owner = msg.sender;
    }

    function account(address user) external view returns (Account memory) {
        return accounts[user];
    }

    function market(uint256 id) external view returns (Market memory m) {
        m = _market(id);
        // Deterministic descriptions are materialized on reads, not paid for in storage per round.
        if (m.kind == 1) {
            m.question = "Will volume reach 1,000 PX in 24 hours?";
            m.rules = "YES if buy costs plus sale proceeds reach 1,000 PX by close. Repeat trades count.";
            m.progress = m.volume;
        } else if (m.kind == 2) {
            m.question = "Will at least 5 addresses buy in 3 days?";
            m.rules = "YES if at least 5 distinct addresses buy either side by close. Selling does not remove a buyer.";
        } else if (m.kind == 3) {
            m.question = "Will traders hold at least 500 YES shares at the end of 7 days?";
            m.rules = "YES if at least 500 YES shares are held outside the pool at close. Sales reduce the count.";
        }
        if (m.kind != 0) m.target = _target(m.kind);
    }

    function position(uint256 id, address user) external view returns (Position memory) {
        _market(id);
        return positions[id][user];
    }

    function faucet() external onlyTestnet {
        Account storage a = accounts[msg.sender];
        if (a.funded) revert AlreadyFunded();
        a.funded = true;
        a.balance = STARTING_CREDIT;
        emit Funded(msg.sender, STARTING_CREDIT);
    }

    /// @notice Market rules and close time are fixed for the entire life of the market.
    function createMarket(string calldata question, string calldata rules, uint256 closesAt, uint256 yesBps)
        external onlyTestnet onlyOwner returns (uint256 id)
    {
        if (bytes(question).length == 0 || bytes(question).length > 512
            || bytes(rules).length == 0 || bytes(rules).length > 2048
            || closesAt <= block.timestamp || closesAt > block.timestamp + 365 days
            || yesBps < 100 || yesBps > 9900) revert InvalidMarket();

        id = ++marketCount;
        Market storage m = markets[id];
        m.question = question;
        m.rules = rules;
        _seed(id, closesAt, yesBps);
    }

    /// @notice Free to open or settle. These metrics are deliberately gameable test fixtures:
    ///         addresses need not identify distinct people, and repeated trades count as volume.
    function openRound(uint256 kind) external onlyTestnet returns (uint256 id) {
        if (kind == 0 || kind > 3) revert InvalidKind();
        uint256 previous = activeRound[kind];
        if (previous != 0 && markets[previous].result == 0) revert RoundActive();
        id = ++marketCount;
        activeRound[kind] = id;
        markets[id].kind = kind;
        uint256 duration = kind == 1 ? 1 days : (kind == 2 ? 3 days : 7 days);
        _seed(id, block.timestamp + duration, 5000);
        emit RoundOpened(id, kind, _target(kind));
    }

    function settleRound(uint256 id) external onlyTestnet returns (uint256 result) {
        Market storage m = _market(id);
        if (m.kind == 0) revert WrongMarketKind();
        if (m.result != 0) revert AlreadyResolved();
        if (block.timestamp < m.closesAt) revert ResolutionUnavailable();
        uint256 progress = m.kind == 1 ? m.volume : m.progress;
        result = progress >= _target(m.kind) ? 1 : 2;
        m.result = result;
        emit Resolved(id, result);
    }

    function _target(uint256 kind) private pure returns (uint256) {
        return kind == 1 ? 1000 * UNIT : (kind == 2 ? 5 : 500);
    }

    function _seed(uint256 id, uint256 closesAt, uint256 yesBps) private {
        Market storage m = markets[id];
        m.closesAt = closesAt;
        m.yesBps = yesBps;
        m.noReserve = INITIAL_RESERVES * yesBps / BPS;
        m.yesReserve = INITIAL_RESERVES - m.noReserve;
        emit MarketCreated(id, closesAt, yesBps);
    }

    function setPaused(uint256 id, bool paused) external onlyTestnet onlyOwner {
        Market storage m = _market(id);
        if (m.kind != 0) revert WrongMarketKind();
        if (block.timestamp >= m.closesAt) revert TradingClosed();
        m.paused = paused;
        emit PauseChanged(id, paused);
    }

    /// @return amount Total cost (buy) or proceeds (sell), never a rounded per-share price.
    function quote(uint256 id, bool yes, bool isBuy, uint256 shares) external view returns (uint256 amount) {
        return _quote(_open(id), yes, isBuy, shares);
    }

    /// @param nonce Use account(msg.sender).nonce. Shared across markets and both directions.
    function buy(uint256 id, bool yes, uint256 shares, uint256 maxCost, uint256 deadline, uint256 nonce)
        external onlyTestnet returns (uint256 amount)
    {
        return _trade(id, yes, true, shares, maxCost, deadline, nonce);
    }

    function sell(uint256 id, bool yes, uint256 shares, uint256 minProceeds, uint256 deadline, uint256 nonce)
        external onlyTestnet returns (uint256 amount)
    {
        return _trade(id, yes, false, shares, minProceeds, deadline, nonce);
    }

    /// @notice The owner's result window is [closesAt, closesAt + 24h), even if paused.
    function resolve(uint256 id, bool yes) external onlyTestnet onlyOwner {
        Market storage m = _market(id);
        if (m.kind != 0) revert WrongMarketKind();
        if (m.result != 0) revert AlreadyResolved();
        if (block.timestamp < m.closesAt || block.timestamp >= m.closesAt + RESOLUTION_WINDOW) {
            revert ResolutionUnavailable();
        }
        m.result = yes ? 1 : 2;
        emit Resolved(id, m.result);
    }

    /// @notice After timeout anyone can settle at 50 cents per share. Not a cost-basis refund.
    function voidMarket(uint256 id) external onlyTestnet {
        Market storage m = _market(id);
        if (m.kind != 0) revert WrongMarketKind();
        if (m.result != 0) revert AlreadyResolved();
        if (block.timestamp < m.closesAt + RESOLUTION_WINDOW) revert ResolutionUnavailable();
        m.result = 3;
        emit Resolved(id, 3);
    }

    function claim(uint256 id) external onlyTestnet returns (uint256 payout) {
        uint256 result = _market(id).result;
        if (result == 0) revert NotResolved();
        Position storage p = positions[id][msg.sender];
        if (p.claimed) revert AlreadyClaimed();
        if (p.yes == 0 && p.no == 0) revert NoPosition();

        payout = result == 3 ? (p.yes + p.no) * (UNIT / 2) : (result == 1 ? p.yes : p.no) * UNIT;
        p.claimed = true;
        p.payout = payout;
        accounts[msg.sender].balance += payout;
        emit Claimed(id, msg.sender, payout);
    }

    function _market(uint256 id) private view returns (Market storage m) {
        if (id == 0 || id > marketCount) revert MarketMissing();
        return markets[id];
    }

    function _open(uint256 id) private view returns (Market storage m) {
        m = _market(id);
        if (block.timestamp >= m.closesAt) revert TradingClosed();
        if (m.paused) revert TradingPaused();
    }

    /// @dev With chosen reserve a, opposite reserve b, and q = shares * UNIT:
    /// buy: mint t matching pairs, remove q chosen units. Find MIN t for (a+t-q)(b+t) >= ab.
    /// sell: add q chosen units, burn t matching pairs. Find MAX t for (a+q-t)(b-t) >= ab.
    /// Rounding always favors the pool. The search needs at most 20 iterations.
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
        } else {
            high = q < b ? q - 1 : b - 1;
            while (low < high) {
                uint256 mid = (low + high + 1) / 2;
                if ((a + q - mid) * (b - mid) >= k) low = mid;
                else high = mid - 1;
            }
            if (low == 0) revert NoProceeds();
        }
        return low;
    }

    function _trade(
        uint256 id, bool yes, bool isBuy, uint256 shares, uint256 limit, uint256 deadline, uint256 nonce
    ) private returns (uint256 amount) {
        if (block.timestamp > deadline) revert OrderExpired();
        Account storage a = accounts[msg.sender];
        if (nonce != a.nonce) revert InvalidNonce();
        Market storage m = _open(id);
        Position storage p = positions[id][msg.sender];
        amount = _quote(m, yes, isBuy, shares);

        uint256 q = shares * UNIT;
        if (isBuy) {
            if (amount > limit) revert PriceLimit();
            if (amount > a.balance) revert InsufficientBalance();
            a.balance -= amount;
            if (yes) p.yes += shares;
            else p.no += shares;
            m.yesReserve = m.yesReserve + amount - (yes ? q : 0);
            m.noReserve = m.noReserve + amount - (yes ? 0 : q);
        } else {
            if (amount < limit) revert PriceLimit();
            if (shares > (yes ? p.yes : p.no)) revert InsufficientShares();
            a.balance += amount;
            if (yes) p.yes -= shares;
            else p.no -= shares;
            m.yesReserve = m.yesReserve + (yes ? q : 0) - amount;
            m.noReserve = m.noReserve + (yes ? 0 : q) - amount;
        }

        if (m.yesReserve > MAX_RESERVE || m.noReserve > MAX_RESERVE) revert ReserveLimit();
        uint256 total = m.yesReserve + m.noReserve;
        // This display price is never used to settle or execute an order.
        uint256 bps = (m.noReserve * BPS + total / 2) / total;
        m.yesBps = bps == 0 ? 1 : (bps == BPS ? BPS - 1 : bps);
        m.volume += amount;
        if (m.kind == 2 && isBuy && !countedBuyer[id][msg.sender]) {
            countedBuyer[id][msg.sender] = true;
            ++m.progress;
        } else if (m.kind == 3 && yes) {
            m.progress = isBuy ? m.progress + shares : m.progress - shares;
        }
        ++a.nonce;
        emit Traded(id, msg.sender, yes, isBuy, shares, amount, nonce);
    }
}
