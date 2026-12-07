// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title BountyEscrow
 * @notice Policy-bounded stablecoin (tUSD8) bounty escrow with scoped verifier
 *         authorisation, deterministic CI evidence hashing, challenge windows,
 *         human override, and explicit state machine transitions.
 */
contract BountyEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum BountyState {
        Created,
        Funded,
        Submitted,
        Verifying,
        Approved,
        Rejected,
        Paid,
        Expired,
        Disputed,
        Refunded
    }

    struct VerifierPolicy {
        address verifier;
        uint256 maxPayout;
        uint256 expiry;
        bool revoked;
    }

    struct EvidenceRecord {
        bytes32 repoHash;
        uint256 prNumber;
        string commitSha;
        bytes32 evidenceHash;
        bool passed;
        uint256 verifiedAt;
    }

    struct Bounty {
        uint256 id;
        address creator;
        address contributor;
        address arbitrator;
        uint256 amount;
        uint256 payoutAmount;
        uint256 bountyExpiry;
        uint256 challengeWindow;
        uint256 challengeDeadline;
        bytes32 repoHash;
        string title;
        BountyState state;
        VerifierPolicy policy;
        EvidenceRecord latestEvidence;
    }

    IERC20 public immutable token;
    uint256 public nextBountyId = 1;
    address public feeRecipient;
    uint256 public feeBps; // e.g. 250 = 2.5%, max 1000 = 10%
    uint256 public collectedFees;

    uint256 public constant MAX_FEE_BPS = 1000;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    mapping(uint256 => Bounty) private _bounties;
    mapping(bytes32 => bool) public usedAttestations;

    event BountyCreated(
        uint256 indexed bountyId,
        address indexed creator,
        bytes32 indexed repoHash,
        uint256 bountyExpiry,
        uint256 challengeWindow,
        string title
    );

    event BountyFunded(
        uint256 indexed bountyId,
        address indexed creator,
        uint256 amount
    );

    event VerifierAuthorized(
        uint256 indexed bountyId,
        address indexed verifier,
        uint256 maxPayout,
        uint256 expiry
    );

    event VerifierRevoked(
        uint256 indexed bountyId,
        address indexed verifier
    );

    event SubmissionRecorded(
        uint256 indexed bountyId,
        address indexed contributor,
        uint256 prNumber,
        string commitSha
    );

    event VerificationStarted(
        uint256 indexed bountyId,
        address indexed verifier
    );

    event EvidenceRecorded(
        uint256 indexed bountyId,
        bytes32 indexed attestationId,
        uint256 prNumber,
        string commitSha,
        bytes32 evidenceHash,
        bool passed,
        uint256 payoutAmount
    );

    event BountyPaid(
        uint256 indexed bountyId,
        address indexed contributor,
        uint256 payoutAmount,
        uint256 feeAmount,
        uint256 refundedRemainder
    );

    event FeesWithdrawn(address indexed recipient, uint256 amount);

    event BountyDisputed(
        uint256 indexed bountyId,
        address indexed initiator,
        bytes32 reasonHash
    );

    event DisputeResolved(
        uint256 indexed bountyId,
        address indexed arbitrator,
        uint256 contributorPayout,
        uint256 creatorRefund
    );

    event BountyRefunded(
        uint256 indexed bountyId,
        address indexed creator,
        uint256 amount
    );

    error InvalidAddress();
    error InvalidAmount();
    error InvalidExpiry();
    error Unauthorized();
    error InvalidState(BountyState current, BountyState expected);
    error VerifierIsRevoked();
    error VerifierExpired();
    error ExceedsMaxPayout(uint256 requested, uint256 maxAllowed);
    error DuplicateAttestation(bytes32 attestationId);
    error ChallengeWindowActive(uint256 deadline);
    error ChallengeWindowElapsed(uint256 deadline);
    error BountyNotExpired(uint256 expiry);
    error InvalidFeeBps(uint256 feeBps);

    constructor(address _token, address _feeRecipient, uint256 _feeBps) {
        if (_token == address(0) || _feeRecipient == address(0)) {
            revert InvalidAddress();
        }
        if (_feeBps > MAX_FEE_BPS) revert InvalidFeeBps(_feeBps);
        token = IERC20(_token);
        feeRecipient = _feeRecipient;
        feeBps = _feeBps;
    }

    /**
     * @notice Create a new bounty in `Created` state.
     */
    function createBounty(
        bytes32 repoHash,
        uint256 bountyExpiry,
        uint256 challengeWindow,
        address arbitrator,
        string calldata title
    ) external returns (uint256 bountyId) {
        if (bountyExpiry <= block.timestamp) revert InvalidExpiry();
        if (arbitrator == address(0)) revert InvalidAddress();

        bountyId = nextBountyId++;
        Bounty storage b = _bounties[bountyId];
        b.id = bountyId;
        b.creator = msg.sender;
        b.arbitrator = arbitrator;
        b.bountyExpiry = bountyExpiry;
        b.challengeWindow = challengeWindow;
        b.repoHash = repoHash;
        b.title = title;
        b.state = BountyState.Created;

        emit BountyCreated(
            bountyId,
            msg.sender,
            repoHash,
            bountyExpiry,
            challengeWindow,
            title
        );
    }

    /**
     * @notice Fund a `Created` bounty with tUSD8.
     */
    function fundBounty(uint256 bountyId, uint256 amount) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (b.state != BountyState.Created) {
            revert InvalidState(b.state, BountyState.Created);
        }
        if (amount == 0) revert InvalidAmount();
        if (block.timestamp >= b.bountyExpiry) revert InvalidExpiry();

        b.amount = amount;
        b.state = BountyState.Funded;

        token.safeTransferFrom(msg.sender, address(this), amount);
        emit BountyFunded(bountyId, msg.sender, amount);
    }

    /**
     * @notice Authorize a scoped verifier for a specific bounty.
     */
    function authorizeVerifier(
        uint256 bountyId,
        address verifier,
        uint256 maxPayout,
        uint256 verifierExpiry
    ) external {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (verifier == address(0)) revert InvalidAddress();
        if (verifierExpiry <= block.timestamp || verifierExpiry > b.bountyExpiry) {
            revert InvalidExpiry();
        }
        if (maxPayout == 0 || (b.amount > 0 && maxPayout > b.amount)) {
            revert InvalidAmount();
        }

        b.policy = VerifierPolicy({
            verifier: verifier,
            maxPayout: maxPayout,
            expiry: verifierExpiry,
            revoked: false
        });

        emit VerifierAuthorized(bountyId, verifier, maxPayout, verifierExpiry);
    }

    /**
     * @notice Immediately revoke the verifier's permission for a bounty.
     */
    function revokeVerifier(uint256 bountyId) external {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        b.policy.revoked = true;
        emit VerifierRevoked(bountyId, b.policy.verifier);
    }

    /**
     * @notice Contributor submits a PR/commit for a `Funded` or `Rejected` bounty.
     */
    function submitWork(
        uint256 bountyId,
        uint256 prNumber,
        string calldata commitSha
    ) external {
        Bounty storage b = _bounties[bountyId];
        if (
            b.state != BountyState.Funded && b.state != BountyState.Rejected
        ) {
            revert InvalidState(b.state, BountyState.Funded);
        }
        if (block.timestamp >= b.bountyExpiry) revert InvalidExpiry();

        b.contributor = msg.sender;
        b.state = BountyState.Submitted;

        emit SubmissionRecorded(bountyId, msg.sender, prNumber, commitSha);
    }

    /**
     * @notice Scoped verifier marks a `Submitted` bounty as `Verifying`.
     */
    function startVerification(uint256 bountyId) external {
        Bounty storage b = _bounties[bountyId];
        _requireActiveVerifier(b);
        if (b.state != BountyState.Submitted) {
            revert InvalidState(b.state, BountyState.Submitted);
        }
        b.state = BountyState.Verifying;
        emit VerificationStarted(bountyId, msg.sender);
    }

    /**
     * @notice Scoped verifier records deterministic CI evidence and transitions
     *         the bounty to `Approved` (with challenge window) or `Rejected`.
     */
    function submitVerification(
        uint256 bountyId,
        uint256 prNumber,
        string calldata commitSha,
        bytes32 evidenceHash,
        bool passed,
        uint256 payoutAmount
    ) external {
        Bounty storage b = _bounties[bountyId];
        _requireActiveVerifier(b);

        if (
            b.state != BountyState.Submitted && b.state != BountyState.Verifying
        ) {
            revert InvalidState(b.state, BountyState.Verifying);
        }
        if (b.contributor == address(0)) revert InvalidAddress();

        bytes32 attestationId = keccak256(
            abi.encode(bountyId, prNumber, commitSha, evidenceHash)
        );
        if (usedAttestations[attestationId]) {
            revert DuplicateAttestation(attestationId);
        }
        usedAttestations[attestationId] = true;

        if (passed) {
            if (payoutAmount == 0) revert InvalidAmount();
            if (payoutAmount > b.policy.maxPayout) {
                revert ExceedsMaxPayout(payoutAmount, b.policy.maxPayout);
            }
            if (payoutAmount > b.amount) {
                revert ExceedsMaxPayout(payoutAmount, b.amount);
            }
            b.payoutAmount = payoutAmount;
            b.challengeDeadline = block.timestamp + b.challengeWindow;
            b.state = BountyState.Approved;
        } else {
            b.payoutAmount = 0;
            b.state = BountyState.Rejected;
        }

        b.latestEvidence = EvidenceRecord({
            repoHash: b.repoHash,
            prNumber: prNumber,
            commitSha: commitSha,
            evidenceHash: evidenceHash,
            passed: passed,
            verifiedAt: block.timestamp
        });

        emit EvidenceRecorded(
            bountyId,
            attestationId,
            prNumber,
            commitSha,
            evidenceHash,
            passed,
            payoutAmount
        );
    }

    /**
     * @notice Finalize payout after challenge window elapses, or early if called by creator.
     */
    function finalizePayout(uint256 bountyId) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (b.state != BountyState.Approved) {
            revert InvalidState(b.state, BountyState.Approved);
        }
        if (msg.sender != b.creator && block.timestamp < b.challengeDeadline) {
            revert ChallengeWindowActive(b.challengeDeadline);
        }
        _settlePayout(b);
    }

    /**
     * @notice Creator explicitly approves and pays out immediately, bypassing remaining challenge window.
     */
    function approveAndPay(uint256 bountyId) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (b.state != BountyState.Approved) {
            revert InvalidState(b.state, BountyState.Approved);
        }
        _settlePayout(b);
    }

    function _settlePayout(Bounty storage b) internal {
        uint256 grossPayout = b.payoutAmount;
        uint256 feeAmount = (grossPayout * feeBps) / BPS_DENOMINATOR;
        uint256 netPayout = grossPayout - feeAmount;
        uint256 remainder = b.amount - grossPayout;

        b.state = BountyState.Paid;
        if (feeAmount > 0) {
            collectedFees += feeAmount;
        }

        token.safeTransfer(b.contributor, netPayout);
        if (remainder > 0) {
            token.safeTransfer(b.creator, remainder);
        }

        emit BountyPaid(b.id, b.contributor, netPayout, feeAmount, remainder);
    }

    /**
     * @notice Human override: creator can dispute an `Approved` bounty during
     *         the challenge window, or contributor can dispute a `Rejected` bounty.
     */
    function disputeBounty(uint256 bountyId, bytes32 reasonHash) external {
        Bounty storage b = _bounties[bountyId];
        if (b.state == BountyState.Approved) {
            if (msg.sender != b.creator) revert Unauthorized();
            if (block.timestamp >= b.challengeDeadline) {
                revert ChallengeWindowElapsed(b.challengeDeadline);
            }
        } else if (b.state == BountyState.Rejected) {
            if (msg.sender != b.contributor) revert Unauthorized();
        } else {
            revert InvalidState(b.state, BountyState.Approved);
        }

        b.state = BountyState.Disputed;
        emit BountyDisputed(bountyId, msg.sender, reasonHash);
    }

    /**
     * @notice Arbitrator resolves a `Disputed` bounty by splitting funds.
     */
    function resolveDispute(
        uint256 bountyId,
        uint256 contributorPayout
    ) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.arbitrator) revert Unauthorized();
        if (b.state != BountyState.Disputed) {
            revert InvalidState(b.state, BountyState.Disputed);
        }
        if (contributorPayout > b.amount) {
            revert ExceedsMaxPayout(contributorPayout, b.amount);
        }

        uint256 creatorRefund = b.amount - contributorPayout;
        b.state = contributorPayout > 0 ? BountyState.Paid : BountyState.Refunded;

        if (contributorPayout > 0) {
            token.safeTransfer(b.contributor, contributorPayout);
        }
        if (creatorRefund > 0) {
            token.safeTransfer(b.creator, creatorRefund);
        }

        emit DisputeResolved(
            bountyId,
            msg.sender,
            contributorPayout,
            creatorRefund
        );
    }

    /**
     * @notice Creator reclaims tUSD8 after bounty expiry if not Paid/Disputed/Refunded.
     */
    function claimRefund(uint256 bountyId) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (block.timestamp < b.bountyExpiry) {
            revert BountyNotExpired(b.bountyExpiry);
        }
        if (
            b.state != BountyState.Funded &&
            b.state != BountyState.Submitted &&
            b.state != BountyState.Rejected &&
            b.state != BountyState.Expired
        ) {
            revert InvalidState(b.state, BountyState.Expired);
        }

        uint256 refundAmount = b.amount;
        b.state = BountyState.Refunded;

        token.safeTransfer(b.creator, refundAmount);
        emit BountyRefunded(bountyId, b.creator, refundAmount);
    }

    function withdrawFees() external nonReentrant {
        if (msg.sender != feeRecipient) revert Unauthorized();
        uint256 amount = collectedFees;
        if (amount == 0) revert InvalidAmount();
        collectedFees = 0;
        token.safeTransfer(feeRecipient, amount);
        emit FeesWithdrawn(feeRecipient, amount);
    }

    function getBounty(uint256 bountyId) external view returns (Bounty memory) {
        return _bounties[bountyId];
    }

    function getBounties(
        uint256 offset,
        uint256 limit
    ) external view returns (Bounty[] memory items) {
        uint256 total = nextBountyId - 1;
        if (offset >= total) return new Bounty[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;
        items = new Bounty[](count);
        for (uint256 i = 0; i < count; i++) {
            items[i] = _bounties[offset + i + 1];
        }
    }

    function _requireActiveVerifier(Bounty storage b) internal view {
        if (msg.sender != b.policy.verifier) revert Unauthorized();
        if (b.policy.revoked) revert VerifierIsRevoked();
        if (block.timestamp > b.policy.expiry) revert VerifierExpired();
    }
}
