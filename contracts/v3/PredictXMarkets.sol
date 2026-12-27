// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

interface IPredictXPriceVerifier {
    function verify(bytes32 asset, uint256 closesAt, bytes calldata proof)
        external view returns (uint256 price, uint256 observedAt);
}

/// @title PredictX V3 development-network price markets
/// @notice The integrated pxUSDC token is free test collateral. It has no value,
/// redemption rights, relationship to Circle or external ERC-20 dependencies.
/// @dev Each market has a permanently fixed definition. There is no owner, proxy,
/// sweep, privileged reporter or price override. The only external contract call
/// is a STATICCALL into the pinned verifier. No trade requires token approvals.
contract PredictXMarkets {
    uint256 public constant LOCAL_CHAIN_ID = 31337;
    uint256 public constant BASE_VIBENET_CHAIN_ID = 84538453;
    uint256 public constant UNIT = 1_000_000;
    uint256 public constant SEED = 10_000 * UNIT;
    uint256 public constant FAUCET_AMOUNT = 10_000 * UNIT;
    uint256 public constant MAX_SHARES = 10_000;
    uint256 public constant MAX_ORDER_LIFETIME = 120;
    uint256 public constant MAX_MARKETS = 64;
    uint256 public constant OBSERVATION_WINDOW = 300;
    uint256 public constant SUBMISSION_WINDOW = 1 days;
    uint256 private constant MAX_RESERVE = type(uint120).max;
    uint256 private constant BPS = 10_000;

    string public constant name = "PredictX Test USDC - No Value";
    string public constant symbol = "pxUSDC";
    uint8 public constant decimals = 6;

    struct Definition {
        bytes32 asset;
        uint256 target; // USD price scaled by 1e8
        uint256 closesAt; // UTC seconds
    }

    struct Market {
        bytes32 asset;
        uint256 target;
        uint256 closesAt;
        uint256 yesBps;
        uint256 yesReserve;
        uint256 noReserve;
        uint256 volume;
        uint256 result; // 0 = unresolved, 1 = YES, 2 = NO, 3 = void
        uint256 price;
        uint256 observedAt;
        bytes32 proofHash;
        uint256 sourceMarketId;
        uint256 collateral;
    }

    struct Pool {
        bytes32 asset;
        uint128 target;
        uint64 closesAt;
        uint8 result;
        uint120 yesReserve;
        uint120 noReserve;
        uint256 volume;
        uint256 collateral;
    }

    struct Observation {
        uint256 price;
        uint256 observedAt;
        bytes32 proofHash;
        uint256 sourceMarketId;
    }

    struct Position {
        uint256 yes;
        uint256 no;
        bool claimed;
        uint256 payout;
    }

    address public oracle;
    bytes32 public oracleCodeHash;
    uint256 public marketCount;
    uint256 public totalCollateral;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public faucetClaimed;
    mapping(address => uint256) public nonces;
    mapping(uint256 => Pool) private pools;
    mapping(uint256 => mapping(address => Position)) private positions;
    mapping(bytes32 => mapping(uint256 => Observation)) private observations;

    error UnsupportedNetwork();
    error InvalidDefinition();
    error DuplicateDefinition();
    error InvalidOracle();
    error InvalidPage();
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
    error InvalidAddress();
    error InsufficientBalance();
    error InsufficientAllowance();
    error AlreadyFunded();
    error InvalidProof();
    error PriceLocked();
    error ResolutionUnavailable();
    error AlreadyResolved();
    error NotResolved();
    error NoPosition();
    error AlreadyClaimed();

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Faucet(address indexed user, uint256 amount);
    event MarketCreated(uint256 indexed id, bytes32 indexed asset, uint256 target, uint256 closesAt);
    event Traded(
        uint256 indexed id, address indexed user, bool yes, bool isBuy,
        uint256 shares, uint256 amount, uint256 nonce
    );
    event Resolved(
        uint256 indexed id, uint256 result, uint256 price, uint256 observedAt,
        bytes32 proofHash, uint256 sourceMarketId, uint256 burned
    );
    event Claimed(uint256 indexed id, address indexed user, uint256 payout);

    constructor(address oracle_, bytes32 expectedOracleCodeHash, Definition[] memory definitions) {
        _checkNetwork();
        if (oracle_.code.length == 0 || oracle_.codehash != expectedOracleCodeHash) revert InvalidOracle();
        oracle = oracle_;
        oracleCodeHash = expectedOracleCodeHash;

        uint256 n = definitions.length;
        if (n == 0 || n > MAX_MARKETS) revert InvalidDefinition();
        marketCount = n;
        bytes32[] memory keys = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            Definition memory d = definitions[i];
            if (
                !_eligible(d.asset) || d.target == 0 || d.target > 1e20 ||
                d.closesAt <= block.timestamp || d.closesAt > type(uint64).max
            ) revert InvalidDefinition();
            bytes32 key = keccak256(abi.encode(d));
            for (uint256 j; j < i; ++j) {
                if (keys[j] == key) revert DuplicateDefinition();
            }
            keys[i] = key;
            Pool storage p = pools[i + 1];
            p.asset = d.asset;
            p.target = uint128(d.target);
            p.closesAt = uint64(d.closesAt);
            p.yesReserve = uint120(SEED);
            p.noReserve = uint120(SEED);
            p.collateral = SEED;
            emit MarketCreated(i + 1, d.asset, d.target, d.closesAt);
        }
        totalCollateral = n * SEED;
        _mint(address(this), totalCollateral);
    }

    function _eligible(bytes32 asset) private pure returns (bool) {
        return asset == bytes32("BTC") || asset == bytes32("ETH") ||
               asset == bytes32("SOL") || asset == bytes32("XRP") ||
               asset == bytes32("LINK") || asset == bytes32("ADA") ||
               asset == bytes32("DOGE") || asset == bytes32("LTC");
    }

    modifier guarded() {
        _checkNetwork();
        _;
        assert(balanceOf[address(this)] == totalCollateral);
    }

    function _checkNetwork() private view {
        if (block.chainid != LOCAL_CHAIN_ID && block.chainid != BASE_VIBENET_CHAIN_ID) {
            revert UnsupportedNetwork();
        }
    }

    /// @notice One test allocation per address. Trading debits only msg.sender.
    function faucet() external guarded returns (uint256 amount) {
        if (faucetClaimed[msg.sender]) revert AlreadyFunded();
        faucetClaimed[msg.sender] = true;
        amount = FAUCET_AMOUNT;
        _mint(msg.sender, amount);
        emit Faucet(msg.sender, amount);
    }

    // Bare token transfers into the contract would have no corresponding order.
    function _recipient(address to) private view {
        if (to == address(0) || to == address(this)) revert InvalidAddress();
    }

    function transfer(address to, uint256 value) external guarded returns (bool) {
        _recipient(to);
        _move(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external guarded returns (bool) {
        _recipient(spender);
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external guarded returns (bool) {
        _recipient(from);
        _recipient(to);
        uint256 approved = allowance[from][msg.sender];
        if (approved < value) revert InsufficientAllowance();
        allowance[from][msg.sender] = approved - value;
        _move(from, to, value);
        return true;
    }

    function _mint(address to, uint256 value) private {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _move(address from, address to, uint256 value) private {
        if (balanceOf[from] < value) revert InsufficientBalance();
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function market(uint256 id) public view returns (Market memory m) {
        Pool storage p = _market(id);
        Observation storage o = observations[p.asset][p.closesAt];
        m.asset = p.asset;
        m.target = p.target;
        m.closesAt = p.closesAt;
        m.yesReserve = p.yesReserve;
        m.noReserve = p.noReserve;
        uint256 total = m.yesReserve + m.noReserve;
        uint256 bps = (m.noReserve * BPS + total / 2) / total;
        m.yesBps = bps == 0 ? 1 : (bps == BPS ? BPS - 1 : bps);
        m.volume = p.volume;
        m.result = p.result;
        m.price = o.price;
        m.observedAt = o.observedAt;
        m.proofHash = o.proofHash;
        m.sourceMarketId = o.sourceMarketId;
        m.collateral = p.collateral;
    }

    function position(uint256 id, address user) external view returns (Position memory) {
        _market(id);
        return positions[id][user];
    }

    // Offset zero starts at market 1. Only the last page is shortened.
    function marketsPage(uint256 offset, uint256 count) external view returns (Market[] memory page) {
        uint256 n = _size(offset, count);
        page = new Market[](n);
        for (uint256 i; i < n; ++i) page[i] = market(offset + i + 1);
    }

    function positionsPage(address user, uint256 offset, uint256 count)
        external view returns (Position[] memory page)
    {
        uint256 n = _size(offset, count);
        page = new Position[](n);
        for (uint256 i; i < n; ++i) page[i] = positions[offset + i + 1][user];
    }

    function _size(uint256 offset, uint256 count) private view returns (uint256) {
        if (count == 0 || count > MAX_MARKETS) revert InvalidPage();
        if (offset >= marketCount) return 0;
        uint256 left = marketCount - offset;
        return count < left ? count : left;
    }

    function _market(uint256 id) private view returns (Pool storage p) {
        if (id == 0 || id > marketCount) revert MarketMissing();
        p = pools[id];
    }

    function _open(uint256 id) private view returns (Pool storage p) {
        p = _market(id);
        if (block.timestamp >= p.closesAt || p.result != 0) revert TradingClosed();
    }

    function quote(uint256 id, bool yes, bool isBuy, uint256 shares) external view returns (uint256 amount) {
        return _quote(_open(id), yes, isBuy, shares);
    }

    function buy(uint256 id, bool yes, uint256 shares, uint256 maxCost, uint256 deadline, uint256 nonce)
        external guarded returns (uint256 amount)
    {
        amount = _trade(id, yes, true, shares, maxCost, deadline, nonce);
        _move(msg.sender, address(this), amount);
    }

    function sell(uint256 id, bool yes, uint256 shares, uint256 minProceeds, uint256 deadline, uint256 nonce)
        external guarded returns (uint256 amount)
    {
        amount = _trade(id, yes, false, shares, minProceeds, deadline, nonce);
        _move(address(this), msg.sender, amount);
    }

    // Same complete-set curve as V2, with 6-decimal test-token units. The cost
    // rounds up for buyers, the payout rounds down for sellers. Products fit
    // uint256 because each reserve is <= uint120.max and q <= 1e10.
    function _quote(Pool storage p, bool yes, bool isBuy, uint256 shares) private view returns (uint256) {
        if (shares == 0 || shares > MAX_SHARES) revert InvalidShares();
        uint256 q = shares * UNIT;
        uint256 a = yes ? p.yesReserve : p.noReserve;
        uint256 b = yes ? p.noReserve : p.yesReserve;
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

    function _trade(
        uint256 id, bool yes, bool isBuy, uint256 shares, uint256 limit, uint256 deadline, uint256 nonce
    ) private returns (uint256 amount) {
        if (block.timestamp > deadline) revert OrderExpired();
        if (deadline > block.timestamp + MAX_ORDER_LIFETIME) revert DeadlineTooLong();
        if (nonce != nonces[msg.sender]) revert InvalidNonce();
        Pool storage p = _open(id);
        Position storage pos = positions[id][msg.sender];
        amount = _quote(p, yes, isBuy, shares);
        uint256 q = shares * UNIT;
        if (limit == 0 || limit > q) revert PriceLimit();
        uint256 a = p.yesReserve;
        uint256 b = p.noReserve;
        if (isBuy) {
            if (amount > limit) revert PriceLimit();
            if (yes) pos.yes += shares;
            else pos.no += shares;
            a = a + amount - (yes ? q : 0);
            b = b + amount - (yes ? 0 : q);
            p.collateral += amount;
            totalCollateral += amount;
        } else {
            if (amount < limit) revert PriceLimit();
            if (shares > (yes ? pos.yes : pos.no)) revert InsufficientShares();
            if (yes) pos.yes -= shares;
            else pos.no -= shares;
            a = a + (yes ? q : 0) - amount;
            b = b + (yes ? 0 : q) - amount;
            _debit(p, amount);
        }
        assert(a > 0 && a <= MAX_RESERVE && b > 0 && b <= MAX_RESERVE);
        p.yesReserve = uint120(a);
        p.noReserve = uint120(b);
        p.volume += amount;
        ++nonces[msg.sender];
        emit Traded(id, msg.sender, yes, isBuy, shares, amount, nonce);
    }

    /// @notice The first verified observation at this asset and close applies to
    /// every threshold. Others reuse it with empty proof, even after 24 hours.
    function settle(uint256 id, bytes calldata proof) external guarded returns (uint256 result) {
        Pool storage p = _resolvable(id);
        uint256 close = p.closesAt;
        Observation storage o = observations[p.asset][close];
        if (o.sourceMarketId == 0) {
            if (block.timestamp >= close + SUBMISSION_WINDOW) revert ResolutionUnavailable();
            if (proof.length == 0) revert InvalidProof();
            if (oracle.codehash != oracleCodeHash) revert InvalidOracle();
            (uint256 price, uint256 observedAt) = IPredictXPriceVerifier(oracle).verify(p.asset, close, proof);
            if (price == 0 || price > 1e20 || observedAt < close || observedAt >= close + OBSERVATION_WINDOW ||
                observedAt > block.timestamp) revert InvalidProof();
            o.price = price;
            o.observedAt = observedAt;
            o.proofHash = keccak256(proof);
            o.sourceMarketId = id;
        } else if (proof.length != 0) revert PriceLocked();
        result = o.price >= p.target ? 1 : 2;
        _resolve(id, p, o, result);
    }

    /// @notice If no valid evidence was submitted within 24 hours, settle each
    /// share at half of par. This does not unwind historical trading prices.
    function voidMarket(uint256 id) external guarded returns (uint256 result) {
        Pool storage p = _resolvable(id);
        Observation storage o = observations[p.asset][p.closesAt];
        if (o.sourceMarketId != 0) revert PriceLocked();
        if (block.timestamp < uint256(p.closesAt) + SUBMISSION_WINDOW) revert ResolutionUnavailable();
        result = 3;
        _resolve(id, p, o, result);
    }

    function _resolvable(uint256 id) private view returns (Pool storage p) {
        p = _market(id);
        if (p.result != 0) revert AlreadyResolved();
        if (block.timestamp < p.closesAt) revert ResolutionUnavailable();
    }

    // While open, collateral = each reserve + that side's circulating face value.
    // Burning the pool's residual leaves exactly the debt owed to participants.
    // The sum of reserves is even because the UNIT for either side is even.
    function _resolve(uint256 id, Pool storage p, Observation storage o, uint256 result) private {
        p.result = uint8(result);
        uint256 burned = result == 3 ? (uint256(p.yesReserve) + p.noReserve) / 2
            : (result == 1 ? p.yesReserve : p.noReserve);
        _debit(p, burned);
        balanceOf[address(this)] -= burned;
        totalSupply -= burned;
        emit Transfer(address(this), address(0), burned);
        emit Resolved(id, result, o.price, o.observedAt, o.proofHash, o.sourceMarketId, burned);
    }

    function claim(uint256 id) external guarded returns (uint256 payout) {
        Pool storage p = _market(id);
        if (p.result == 0) revert NotResolved();
        Position storage pos = positions[id][msg.sender];
        if (pos.claimed) revert AlreadyClaimed();
        if (pos.yes == 0 && pos.no == 0) revert NoPosition();
        payout = p.result == 3 ? (pos.yes + pos.no) * (UNIT / 2)
            : (p.result == 1 ? pos.yes : pos.no) * UNIT;
        pos.claimed = true;
        pos.payout = payout;
        _debit(p, payout);
        emit Claimed(id, msg.sender, payout);
        _move(address(this), msg.sender, payout);
    }

    function _debit(Pool storage p, uint256 amount) private {
        p.collateral -= amount;
        totalCollateral -= amount;
    }
}
