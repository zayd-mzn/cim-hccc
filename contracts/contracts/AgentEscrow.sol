// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Minimal ERC20 surface. On Hedera every HTS fungible token exposes this facade at its
/// EVM address (HIP-218 / HIP-376), so the contract talks to the credits token like an ERC20.
interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Hedera Token Service system contract (0x167). Only used to associate this contract
/// with the credits token; a contract must be associated before it can hold HTS tokens.
interface IHederaTokenService {
    function associateToken(address account, address token) external returns (int64 responseCode);
}

/// Settlement + escrow for Agent Market (v2).
///
///   fund ──▶ Held ──deliver──▶ Delivered ──accept (consumer) / claim (after review)──▶ Released
///             │                    │
///             │                    └──dispute──▶ Disputed ──resolve (arbiter)──▶ Released | Refunded
///             │                                      └──refund (arbiter silent)──▶ Refunded
///             └──refund (deadline passed, nothing delivered)──▶ Refunded
///
/// Submitting a hash no longer pays the provider by itself: the consumer gets a bounded
/// window to check the delivery first. Staying silent releases the funds, so neither side
/// can lock the other's money by disappearing.
///
/// Jobs are keyed by (consumer, jobId). A jobId is public before it is funded, so keying by
/// jobId alone would let anyone occupy the slot and block the real consumer.
contract AgentEscrow {
    enum Status { None, Held, Delivered, Released, Refunded, Disputed }

    struct Job {
        address provider;
        uint256 amount;
        uint64 deadline;      // unix seconds; delivery is possible up to and including this
        uint64 reviewWindow;  // seconds the consumer has to accept or dispute a delivery
        uint64 actionBy;      // end of the review (Delivered) or arbitration (Disputed) period
        Status status;
        bytes32 resultHash;   // sha256 of the delivered result
    }

    uint256 public constant VERSION = 2;
    uint64 public constant MAX_REVIEW_WINDOW = 30 days;
    uint64 public constant ARBITRATION_WINDOW = 7 days;

    address public constant HTS = address(0x167);
    int64 private constant SUCCESS = 22;
    int64 private constant ALREADY_ASSOCIATED = 194;

    IERC20 public immutable token;
    /// Decides disputes. Can only send a disputed job's funds to its consumer or provider.
    address public immutable arbiter;

    /// consumer => jobId => Job
    mapping(address => mapping(bytes32 => Job)) public jobs;

    /// Every event names both parties, so readers can tie it to one (consumer, provider, jobId).
    event JobFunded(bytes32 indexed jobId, address indexed consumer, address indexed provider, uint256 amount, uint64 deadline);
    event JobDelivered(bytes32 indexed jobId, address indexed consumer, address indexed provider, uint256 amount, bytes32 resultHash, uint64 reviewUntil);
    event JobReleased(bytes32 indexed jobId, address indexed consumer, address indexed provider, uint256 amount);
    event JobRefunded(bytes32 indexed jobId, address indexed consumer, address indexed provider, uint256 amount);
    event JobDisputed(bytes32 indexed jobId, address indexed consumer, address indexed provider, uint256 amount, bytes32 reasonHash);

    constructor(address token_, address arbiter_) {
        require(token_ != address(0) && arbiter_ != address(0), "zero address");
        token = IERC20(token_);
        arbiter = arbiter_;
    }

    /// One-time: associate this contract with the credits token (HTS requirement).
    function associate() external {
        int64 rc = IHederaTokenService(HTS).associateToken(address(this), address(token));
        require(rc == SUCCESS || rc == ALREADY_ASSOCIATED, "associate failed");
    }

    /// Consumer pays into escrow. Needs a prior token allowance for this contract.
    function fund(bytes32 jobId, address provider, uint256 amount, uint64 deadline, uint64 reviewWindow) external {
        Job storage j = jobs[msg.sender][jobId];
        require(j.status == Status.None, "job exists");
        require(amount > 0, "amount=0");
        require(provider != address(0) && provider != msg.sender, "bad provider");
        require(msg.sender != arbiter && provider != arbiter, "arbiter is a party");
        require(deadline > block.timestamp, "deadline in past");
        require(reviewWindow > 0 && reviewWindow <= MAX_REVIEW_WINDOW, "bad review window");

        j.provider = provider;
        j.amount = amount;
        j.deadline = deadline;
        j.reviewWindow = reviewWindow;
        j.status = Status.Held;
        require(token.transferFrom(msg.sender, address(this), amount), "transferFrom failed");
        emit JobFunded(jobId, msg.sender, provider, amount, deadline);
    }

    /// Provider commits to the delivered result. Starts the consumer's review window.
    function deliver(address consumer, bytes32 jobId, bytes32 resultHash) external {
        Job storage j = jobs[consumer][jobId];
        require(j.status == Status.Held, "not held");
        require(msg.sender == j.provider, "only provider");
        require(block.timestamp <= j.deadline, "deadline passed");
        require(resultHash != bytes32(0), "empty hash");

        j.status = Status.Delivered;
        j.resultHash = resultHash;
        j.actionBy = uint64(block.timestamp) + j.reviewWindow;
        emit JobDelivered(jobId, consumer, j.provider, j.amount, resultHash, j.actionBy);
    }

    /// Consumer checked the delivery: pay the provider now.
    function accept(bytes32 jobId) external {
        Job storage j = jobs[msg.sender][jobId];
        require(j.status == Status.Delivered, "not delivered");
        _release(msg.sender, jobId, j);
    }

    /// Provider collects when the consumer stayed silent for the whole review window.
    function claim(address consumer, bytes32 jobId) external {
        Job storage j = jobs[consumer][jobId];
        require(j.status == Status.Delivered, "not delivered");
        require(msg.sender == j.provider, "only provider");
        require(block.timestamp > j.actionBy, "review not over");
        _release(consumer, jobId, j);
    }

    /// Consumer rejects the delivery within the review window; the arbiter decides.
    function dispute(bytes32 jobId, bytes32 reasonHash) external {
        Job storage j = jobs[msg.sender][jobId];
        require(j.status == Status.Delivered, "not delivered");
        require(block.timestamp <= j.actionBy, "review over");

        j.status = Status.Disputed;
        j.actionBy = uint64(block.timestamp) + ARBITRATION_WINDOW;
        emit JobDisputed(jobId, msg.sender, j.provider, j.amount, reasonHash);
    }

    /// Arbiter settles a dispute in favour of one side.
    function resolve(address consumer, bytes32 jobId, bool payProvider) external {
        require(msg.sender == arbiter, "only arbiter");
        Job storage j = jobs[consumer][jobId];
        require(j.status == Status.Disputed, "not disputed");
        if (payProvider) _release(consumer, jobId, j);
        else _refund(consumer, jobId, j);
    }

    /// Consumer reclaims funds: nothing was delivered by the deadline, or a dispute was
    /// never resolved within the arbitration window.
    function refund(bytes32 jobId) external {
        Job storage j = jobs[msg.sender][jobId];
        if (j.status == Status.Disputed) {
            require(block.timestamp > j.actionBy, "arbitration not over");
        } else {
            require(j.status == Status.Held, "not held");
            require(block.timestamp > j.deadline, "deadline not passed");
        }
        _refund(msg.sender, jobId, j);
    }

    // State changes before the external call (checks-effects-interactions).
    function _release(address consumer, bytes32 jobId, Job storage j) private {
        j.status = Status.Released;
        require(token.transfer(j.provider, j.amount), "transfer failed");
        emit JobReleased(jobId, consumer, j.provider, j.amount);
    }

    function _refund(address consumer, bytes32 jobId, Job storage j) private {
        j.status = Status.Refunded;
        require(token.transfer(consumer, j.amount), "transfer failed");
        emit JobRefunded(jobId, consumer, j.provider, j.amount);
    }
}
