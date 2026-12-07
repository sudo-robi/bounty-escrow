import { parseAbi } from "viem";

export const ESCROW_ABI = parseAbi([
  "function nextBountyId() external view returns (uint256)",
  "function createBounty(bytes32 repoHash, uint256 bountyExpiry, uint256 challengeWindow, address arbitrator, string title) external returns (uint256)",
  "function fundBounty(uint256 bountyId, uint256 amount) external",
  "function authorizeVerifier(uint256 bountyId, address verifier, uint256 maxPayout, uint256 verifierExpiry) external",
  "function revokeVerifier(uint256 bountyId) external",
  "function submitWork(uint256 bountyId, uint256 prNumber, string commitSha) external",
  "function finalizePayout(uint256 bountyId) external",
  "function disputeBounty(uint256 bountyId, bytes32 reasonHash) external",
  "function claimRefund(uint256 bountyId) external",
  "function getBounty(uint256 bountyId) external view returns ((uint256 id, address creator, address contributor, address arbitrator, uint256 amount, uint256 payoutAmount, uint256 bountyExpiry, uint256 challengeWindow, uint256 challengeDeadline, bytes32 repoHash, string title, uint8 state, (address verifier, uint256 maxPayout, uint256 expiry, bool revoked) policy, (bytes32 repoHash, uint256 prNumber, string commitSha, bytes32 evidenceHash, bool passed, uint256 verifiedAt) latestEvidence))",
]);

export const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
]);

export const STATE_LABELS = [
  "Created",
  "Funded",
  "Submitted",
  "Verifying",
  "Approved",
  "Rejected",
  "Paid",
  "Expired",
  "Disputed",
  "Refunded",
] as const;
