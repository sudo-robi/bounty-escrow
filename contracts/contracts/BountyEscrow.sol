// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/**
 * @title BountyEscrow
 * @notice Policy-bounded stablecoin (tUSD8) bounty escrow with scoped verifier
 *         authorisation, deterministic CI evidence hashing, challenge windows,
 *         human override, and explicit state machine transitions.
 */
contract BountyEscrow is ReentrancyGuard, Pausable, Ownable2Step {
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
        Refunded,
        Cancelled
    }

    struct VerifierPolicy {
        address verifier;
        uint256 maxPayout;
        uint256 expiry;
        uint256 policyVersion;
        bool revoked;
    }

    struct SubmissionRecord {
        uint256 prNumber;
        string commitSha;
        uint256 submittedAt;
        uint256 revision;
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
        uint256 disputeDeadline;
        address disputeInitiator;
        bytes32 repoHash;
        string title;
        BountyState state;
        VerifierPolicy policy;
        SubmissionRecord submission;
        EvidenceRecord latestEvidence;
    }

    IERC20 public immutable token;
    uint256 public nextBountyId = 1;
    address public feeRecipient;
    uint256 public feeBps; // e.g. 250 = 2.5%, max 1000 = 10%
    uint256 public collectedFees;

    uint256 public constant MAX_FEE_BPS = 1000;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant DISPUTE_TIMEOUT = 7 days;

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

    event BountyCancelled(
        uint256 indexed bountyId,
        address indexed creator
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
    error InvalidMetadata();
    error FeeOnTransferNotSupported();
    error SubmissionMismatch();

    constructor(
        address _token,
        address _feeRecipient,
        uint256 _feeBps
    ) Ownable(msg.sender) {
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
    ) external whenNotPaused returns (uint256 bountyId) {
        if (repoHash == bytes32(0)) revert InvalidMetadata();
        if (bytes(title).length == 0 || bytes(title).length > 160) revert InvalidMetadata();
        if (bountyExpiry <= block.timestamp) revert InvalidExpiry();
        if (challengeWindow > 30 days) revert InvalidExpiry();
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
    function fundBounty(uint256 bountyId, uint256 amount) external nonReentrant whenNotPaused {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (b.state != BountyState.Created) {
            revert InvalidState(b.state, BountyState.Created);
        }
        if (amount == 0) revert InvalidAmount();
        if (block.timestamp >= b.bountyExpiry) revert InvalidExpiry();

        uint256 balBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - balBefore;
        if (received != amount) revert FeeOnTransferNotSupported();

        b.amount = received;
        b.state = BountyState.Funded;
        emit BountyFunded(bountyId, msg.sender, received);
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

        if (
            b.state != BountyState.Created &&
            b.state != BountyState.Funded &&
            b.state != BountyState.Submitted &&
            b.state != BountyState.Rejected
        ) {
            revert InvalidState(b.state, BountyState.Funded);
        }
        b.policy = VerifierPolicy({
            verifier: verifier,
            maxPayout: maxPayout,
            expiry: verifierExpiry,
            policyVersion: b.policy.policyVersion + 1,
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
    ) external whenNotPaused {
        Bounty storage b = _bounties[bountyId];
        if (
            b.state != BountyState.Funded && b.state != BountyState.Rejected
        ) {
            revert InvalidState(b.state, BountyState.Funded);
        }
        if (block.timestamp >= b.bountyExpiry) revert InvalidExpiry();

        if (prNumber == 0 || bytes(commitSha).length == 0) revert InvalidMetadata();

        b.contributor = msg.sender;
        b.submission = SubmissionRecord({
            prNumber: prNumber,
            commitSha: commitSha,
            submittedAt: block.timestamp,
            revision: b.submission.revision + 1
        });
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
        if (
            prNumber != b.submission.prNumber ||
            keccak256(bytes(commitSha)) != keccak256(bytes(b.submission.commitSha))
        ) {
            revert SubmissionMismatch();
        }

        bytes32 attestationId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                bountyId,
                b.submission.revision,
                b.repoHash,
                prNumber,
                commitSha,
                evidenceHash,
                b.policy.policyVersion
            )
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
     * @notice Finalize payout after challenge window elapses.
     */
    function finalizePayout(uint256 bountyId) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (b.state != BountyState.Approved) {
            revert InvalidState(b.state, BountyState.Approved);
        }
        if (block.timestamp < b.challengeDeadline) {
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
        b.disputeDeadline = block.timestamp + DISPUTE_TIMEOUT;
        b.disputeInitiator = msg.sender;
        emit BountyDisputed(bountyId, msg.sender, reasonHash);
    }

    /**
     * @notice Neutral recovery if arbitrator fails to resolve before DISPUTE_TIMEOUT.
     *         If creator initiated dispute, refunds creator. If contributor initiated
     *         dispute after rejection, splits 50/50 as a neutral fallback.
     */
    function claimDisputeTimeout(uint256 bountyId) external nonReentrant {
        Bounty storage b = _bounties[bountyId];
        if (b.state != BountyState.Disputed) {
            revert InvalidState(b.state, BountyState.Disputed);
        }
        if (block.timestamp < b.disputeDeadline) {
            revert ChallengeWindowActive(b.disputeDeadline);
        }
        if (b.disputeInitiator == b.contributor) {
            uint256 contributorShare = b.amount / 2;
            uint256 creatorRefund = b.amount - contributorShare;
            b.state = BountyState.Paid;
            if (contributorShare > 0) {
                token.safeTransfer(b.contributor, contributorShare);
            }
            if (creatorRefund > 0) {
                token.safeTransfer(b.creator, creatorRefund);
            }
            emit DisputeResolved(bountyId, address(0), contributorShare, creatorRefund);
        } else {
            uint256 refundAmount = b.amount;
            b.state = BountyState.Refunded;
            token.safeTransfer(b.creator, refundAmount);
            emit BountyRefunded(bountyId, b.creator, refundAmount);
        }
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
            b.state != BountyState.Verifying &&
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

    function cancelBounty(uint256 bountyId) external {
        Bounty storage b = _bounties[bountyId];
        if (msg.sender != b.creator) revert Unauthorized();
        if (b.state != BountyState.Created) {
            revert InvalidState(b.state, BountyState.Created);
        }
        b.state = BountyState.Cancelled;
        emit BountyCancelled(bountyId, msg.sender);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function _requireActiveVerifier(Bounty storage b) internal view {
        if (msg.sender != b.policy.verifier) revert Unauthorized();
        if (b.policy.revoked) revert VerifierIsRevoked();
        if (block.timestamp >= b.policy.expiry) revert VerifierExpired();
    }
}
