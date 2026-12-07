import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express, { Request, Response } from "express";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toHex,
  parseAbi,
  verifyMessage,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

dotenv.config();

const PORT = Number(process.env.PORT || 4001);
const RPC_URL = process.env.RPC_URL || "https://rpc-test.qday.info";
const CHAIN_ID = Number(process.env.CHAIN_ID || 44005);
const TUSD8_ADDRESS = (process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483") as `0x${string}`;
const ESCROW_ADDRESS = process.env.ESCROW_ADDRESS as `0x${string}`;
const VERIFIER_PRIVATE_KEY = process.env.VERIFIER_PRIVATE_KEY as `0x${string}`;
const GITHUB_WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_OAUTH_CLIENT_ID = process.env.GITHUB_OAUTH_CLIENT_ID || "";
const GITHUB_OAUTH_CLIENT_SECRET = process.env.GITHUB_OAUTH_CLIENT_SECRET || "";
const APP_DOMAIN = process.env.APP_DOMAIN || "bountyescrow.qday.info";

const ESCROW_ABI = parseAbi([
  "function submitVerification(uint256 bountyId, uint256 prNumber, string commitSha, bytes32 evidenceHash, bool passed, uint256 payoutAmount) external",
  "function getBounty(uint256 bountyId) external view returns ((uint256 id, address creator, address contributor, address arbitrator, uint256 amount, uint256 payoutAmount, uint256 bountyExpiry, uint256 challengeWindow, uint256 challengeDeadline, uint256 disputeDeadline, address disputeInitiator, bytes32 repoHash, string title, uint8 state, (address verifier, uint256 maxPayout, uint256 expiry, uint256 policyVersion, bool revoked) policy, (uint256 prNumber, string commitSha, uint256 submittedAt, uint256 revision) submission, (bytes32 repoHash, uint256 prNumber, string commitSha, bytes32 evidenceHash, bool passed, uint256 verifiedAt) latestEvidence))",
  "function getBounties(uint256 offset, uint256 limit) external view returns ((uint256 id, address creator, address contributor, address arbitrator, uint256 amount, uint256 payoutAmount, uint256 bountyExpiry, uint256 challengeWindow, uint256 challengeDeadline, uint256 disputeDeadline, address disputeInitiator, bytes32 repoHash, string title, uint8 state, (address verifier, uint256 maxPayout, uint256 expiry, uint256 policyVersion, bool revoked) policy, (uint256 prNumber, string commitSha, uint256 submittedAt, uint256 revision) submission, (bytes32 repoHash, uint256 prNumber, string commitSha, bytes32 evidenceHash, bool passed, uint256 verifiedAt) latestEvidence)[])",
  "function collectedFees() external view returns (uint256)",
  "function feeBps() external view returns (uint256)",
  "function feeRecipient() external view returns (address)",
]);

type JobState =
  | "Received"
  | "Authenticated"
  | "Validated"
  | "Queued"
  | "Processing"
  | "Attested"
  | "TransactionPending"
  | "Confirmed"
  | "Retryable"
  | "PermanentlyFailed";

const DB_PATH = path.resolve(process.cwd(), "data/verifier.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS deliveries (
    delivery_id TEXT PRIMARY KEY,
    bounty_id TEXT,
    state TEXT NOT NULL,
    lease_expires_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    tx_hash TEXT,
    processed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bounty_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    commit_sha TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    passed INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    block_number TEXT,
    timestamp TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS identity_challenges (
    nonce TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    github_username TEXT NOT NULL,
    message TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS identity_links (
    wallet TEXT PRIMARY KEY,
    github_username TEXT NOT NULL UNIQUE,
    linked_at TEXT NOT NULL
  );
`);

async function fetchAllOnChainBounties(publicClient: any): Promise<any[]> {
  const all: any[] = [];
  for (let offset = 0n; ; offset += 100n) {
    const batch: any = await publicClient.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getBounties",
      args: [offset, 100n],
    });
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

export function isSuspiciousFile(rawFilename: string): boolean {
  const normalized = rawFilename.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] || "";

  const sensitiveDirs = new Set([".github", "test", "tests", "__tests__", "spec", "scripts"]);
  if (segments.slice(0, -1).some((s) => sensitiveDirs.has(s))) return true;

  const sensitiveFiles = new Set([
    "package.json",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "foundry.toml",
    "makefile",
    "dockerfile",
  ]);
  if (sensitiveFiles.has(basename)) return true;
  if (basename.startsWith("tsconfig") || basename.startsWith("hardhat.config")) return true;
  if (basename.includes(".test.") || basename.includes(".spec.")) return true;

  return false;
}

function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret) return false;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function fetchGitHubJson(url: string): Promise<any> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "BountyEscrow-Verifier",
  };
  if (GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

const app = express();

app.use((_req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  next();
});

// Capture raw body for HMAC-SHA256 verification
app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.get("/health", (_req: Request, res: Response) => {
  const account = VERIFIER_PRIVATE_KEY
    ? privateKeyToAccount(VERIFIER_PRIVATE_KEY).address
    : null;
  res.json({
    status: "ok",
    verifier: account,
    chainId: CHAIN_ID,
    escrowAddress: ESCROW_ADDRESS || null,
  });
});

app.post("/webhook/github", async (req: any, res: Response) => {
  try {
    const sig = req.header("x-hub-signature-256");
    if (!verifyGitHubSignature(req.rawBody, sig, GITHUB_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: "Invalid webhook signature" });
    }

    const event = req.header("x-github-event");
    if (event !== "workflow_run") {
      return res.status(200).json({ ignored: true, event });
    }

    const payload = req.body;
    if (payload.action !== "completed") {
      return res.status(200).json({ ignored: true, action: payload.action });
    }

    const repoFullName: string = payload.repository?.full_name;
    const runId: number = payload.workflow_run?.id;
    const deliveryId = req.header("x-github-delivery");
    if (!deliveryId) {
      return res.status(400).json({ error: "Missing required X-GitHub-Delivery header" });
    }
    if (!repoFullName || !runId) {
      return res.status(400).json({ error: "Missing repo or runId in workflow_run" });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const leaseExpiresAt = nowSec + 120;
    const claim = sqlite
      .prepare(
        `INSERT INTO deliveries (delivery_id, bounty_id, state, lease_expires_at, attempts, processed_at)
         VALUES (?, '', 'Processing', ?, 1, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET
           state = 'Processing',
           lease_expires_at = excluded.lease_expires_at,
           attempts = deliveries.attempts + 1,
           processed_at = excluded.processed_at
         WHERE deliveries.state = 'Retryable'
            OR (deliveries.state = 'Processing' AND deliveries.lease_expires_at < ?)`
      )
      .run(deliveryId, leaseExpiresAt, new Date().toISOString(), nowSec);
    if (claim.changes === 0) {
      return res.status(200).json({ deduplicated: true, deliveryId });
    }

    // Independent GitHub API verification
    const runData = await fetchGitHubJson(
      `https://api.github.com/repos/${repoFullName}/actions/runs/${runId}`
    );
    const candidatePrs: any[] = Array.isArray(runData.pull_requests)
      ? runData.pull_requests
      : [];
    if (candidatePrs.length === 0) {
      return res.status(400).json({ error: "No pull_requests associated with workflow_run" });
    }

    const transport = http(RPC_URL);
    const publicClient = createPublicClient({ transport });
    const actualChainId = await publicClient.getChainId();
    if (actualChainId !== CHAIN_ID) {
      return res.status(500).json({
        error: `Chain ID mismatch: expected ${CHAIN_ID}, got ${actualChainId}`,
      });
    }

    const repoHash = keccak256(toHex(repoFullName));
    const allBounties = await fetchAllOnChainBounties(publicClient);
    const matched = allBounties.find((b: any) => {
      if (b.repoHash.toLowerCase() !== repoHash.toLowerCase()) return false;
      if (b.state !== 2 && b.state !== 3) return false;
      return candidatePrs.some(
        (pr: any) =>
          Number(b.submission.prNumber) === pr.number &&
          b.submission.commitSha === runData.head_sha
      );
    });
    if (!matched) {
      return res.status(404).json({
        error: "No matching active on-chain bounty submission for repo/PR/commit",
      });
    }
    const prNumber = Number(matched.submission.prNumber);

    // Fetch PR details to verify actual PR author against linked contributor wallet
    const prDetails = await fetchGitHubJson(
      `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`
    );
    const prAuthor: string | undefined = prDetails?.user?.login;
    if (prDetails?.head?.sha && prDetails.head.sha !== runData.head_sha) {
      return res.status(409).json({
        error: "Stale workflow run: PR head SHA has moved past tested commit",
      });
    }
    const linked: any = sqlite
      .prepare("SELECT github_username FROM identity_links WHERE wallet = ?")
      .get(String(matched.contributor).toLowerCase());
    if (!prAuthor || !linked || linked.github_username.toLowerCase() !== prAuthor.toLowerCase()) {
      return res.status(403).json({
        error: "PR author is not cryptographically linked to the bounty contributor wallet",
      });
    }
    const prFiles: any[] = [];
    for (let page = 1; ; page++) {
      const batch = await fetchGitHubJson(
        `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100&page=${page}`
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      prFiles.push(...batch);
      if (batch.length < 100) break;
    }

    const touchedWorkflowOrTests = prFiles.some(
      (f: any) => typeof f.filename === "string" && isSuspiciousFile(f.filename)
    );

    const passed =
      runData.conclusion === "success" && !touchedWorkflowOrTests;

    const commitSha: string = runData.head_sha;
    const evidencePayload = JSON.stringify({
      repo: repoFullName,
      prNumber,
      commitSha,
      runId,
      conclusion: runData.conclusion,
      touchedWorkflowOrTests,
    });
    const evidenceHash = keccak256(toHex(evidencePayload));

    if (!ESCROW_ADDRESS || !VERIFIER_PRIVATE_KEY) {
      return res.status(500).json({ error: "Verifier not configured" });
    }

    const account = privateKeyToAccount(VERIFIER_PRIVATE_KEY);
    const walletClient = createWalletClient({ account, transport });
    const bountyId = matched.id as bigint;
    const payoutAmount = passed ? matched.policy.maxPayout : 0n;

    const txHash = await walletClient.writeContract({
      chain: {
        id: CHAIN_ID,
        name: "Aevum",
        nativeCurrency: { name: "QDay", symbol: "QDAY", decimals: 18 },
        rpcUrls: { default: { http: [RPC_URL] } },
      },
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "submitVerification",
      args: [
        bountyId,
        BigInt(prNumber),
        commitSha,
        evidenceHash,
        passed,
        payoutAmount,
      ],
    });

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      confirmations: 1,
    });
    if (receipt.status !== "success") {
      return res.status(500).json({
        error: "Transaction reverted on-chain",
        txHash,
        state: "PermanentlyFailed",
      });
    }

    const updatedBounty: any = await publicClient.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getBounty",
      args: [bountyId],
    });

    const record = {
      bountyId: bountyId.toString(),
      repo: repoFullName,
      prNumber,
      commitSha,
      evidenceHash,
      passed,
      txHash,
      state: "Confirmed" as JobState,
      blockNumber: receipt.blockNumber.toString(),
      timestamp: new Date().toISOString(),
    };
    if (deliveryId) {
      sqlite
        .prepare("UPDATE deliveries SET bounty_id = ?, state = ? WHERE delivery_id = ?")
        .run(record.bountyId, "Confirmed", deliveryId);
    }
    sqlite
      .prepare(
        "INSERT INTO verifications (bounty_id, repo, pr_number, commit_sha, evidence_hash, passed, tx_hash, state, block_number, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        record.bountyId,
        record.repo,
        record.prNumber,
        record.commitSha,
        record.evidenceHash,
        record.passed ? 1 : 0,
        record.txHash,
        record.state,
        record.blockNumber,
        record.timestamp
      );

    return res.json({
      ...record,
      onChainState: updatedBounty.state,
      payoutAmount: payoutAmount.toString(),
    });
  } catch (err: any) {
    console.error("Webhook error:", err);
    return res.status(500).json({ error: err.message || "Internal error" });
  }
});

app.get("/api/identity/github/start", (req: Request, res: Response) => {
  const wallet = String(req.query.wallet || "").toLowerCase();
  if (!wallet || !wallet.startsWith("0x")) {
    return res.status(400).json({ error: "Valid wallet query param required" });
  }
  if (!GITHUB_OAUTH_CLIENT_ID) {
    return res.status(503).json({ error: "GITHUB_OAUTH_CLIENT_ID not configured" });
  }
  const state = crypto.randomBytes(16).toString("hex");
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  sqlite
    .prepare("INSERT INTO oauth_states (state, wallet, expires_at, used) VALUES (?, ?, ?, 0)")
    .run(state, wallet, expiresAt);

  const url = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(
    GITHUB_OAUTH_CLIENT_ID
  )}&state=${encodeURIComponent(state)}&scope=read:user`;
  return res.redirect(url);
});

app.get("/api/identity/github/callback", async (req: Request, res: Response) => {
  try {
    const code = String(req.query.code || "");
    const state = String(req.query.state || "");
    if (!code || !state) {
      return res.status(400).json({ error: "Missing code or state" });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const consumed = sqlite
      .prepare("UPDATE oauth_states SET used = 1 WHERE state = ? AND used = 0 AND expires_at >= ?")
      .run(state, nowSec);
    if (consumed.changes === 0) {
      return res.status(401).json({ error: "Invalid, used, or expired OAuth state" });
    }
    const row: any = sqlite.prepare("SELECT wallet FROM oauth_states WHERE state = ?").get(state);

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_OAUTH_CLIENT_ID,
        client_secret: GITHUB_OAUTH_CLIENT_SECRET,
        code,
      }),
    });
    const tokenJson: any = await tokenRes.json();
    if (!tokenJson.access_token) {
      return res.status(401).json({ error: "GitHub OAuth token exchange failed" });
    }

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "BountyEscrow-Verifier",
      },
    });
    const userJson: any = await userRes.json();
    if (!userJson?.login) {
      return res.status(401).json({ error: "Failed to fetch authenticated GitHub user" });
    }

    const nonce = crypto.randomBytes(16).toString("hex");
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + 600;
    const message = `BountyEscrow GitHub Link\nDomain: ${APP_DOMAIN}\nChain ID: ${CHAIN_ID}\nWallet: ${row.wallet}\nGitHub: ${userJson.login}\nNonce: ${nonce}\nIssued: ${issuedAt}\nExpires: ${expiresAt}`;

    sqlite
      .prepare(
        "INSERT INTO identity_challenges (nonce, wallet, github_username, message, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)"
      )
      .run(nonce, row.wallet, userJson.login, message, expiresAt);

    return res.json({ nonce, message, expiresAt, githubUsername: userJson.login, wallet: row.wallet });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/identity/verify", async (req: Request, res: Response) => {
  try {
    const { nonce, signature } = req.body || {};
    if (!nonce || !signature) {
      return res.status(400).json({ error: "nonce and signature are required" });
    }
    const row: any = sqlite
      .prepare("SELECT * FROM identity_challenges WHERE nonce = ?")
      .get(nonce);
    if (!row) return res.status(404).json({ error: "Challenge not found" });
    if (row.used) return res.status(409).json({ error: "Challenge already used" });
    if (Math.floor(Date.now() / 1000) > row.expires_at) {
      return res.status(410).json({ error: "Challenge expired" });
    }

    const valid = await verifyMessage({
      address: row.wallet as `0x${string}`,
      message: row.message,
      signature: signature as `0x${string}`,
    });
    if (!valid) return res.status(401).json({ error: "Invalid signature" });

    sqlite.prepare("UPDATE identity_challenges SET used = 1 WHERE nonce = ?").run(nonce);
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO identity_links (wallet, github_username, linked_at) VALUES (?, ?, ?)"
      )
      .run(row.wallet, row.github_username, new Date().toISOString());

    return res.json({ linked: true, wallet: row.wallet, githubUsername: row.github_username });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/bounties", async (_req: Request, res: Response) => {
  try {
    if (!ESCROW_ADDRESS) {
      return res.status(500).json({ error: "ESCROW_ADDRESS not configured" });
    }
    const publicClient = createPublicClient({ transport: http(RPC_URL) });
    const bounties = await fetchAllOnChainBounties(publicClient);
    const serialized = bounties.map((b: any) => ({
      ...b,
      id: b.id.toString(),
      amount: b.amount.toString(),
      payoutAmount: b.payoutAmount.toString(),
      bountyExpiry: b.bountyExpiry.toString(),
      challengeWindow: b.challengeWindow.toString(),
      challengeDeadline: b.challengeDeadline.toString(),
      policy: {
        ...b.policy,
        maxPayout: b.policy.maxPayout.toString(),
        expiry: b.policy.expiry.toString(),
      },
      latestEvidence: {
        ...b.latestEvidence,
        prNumber: b.latestEvidence.prNumber.toString(),
        verifiedAt: b.latestEvidence.verifiedAt.toString(),
      },
    }));
    return res.json({ bounties: serialized });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/stats", async (_req: Request, res: Response) => {
  try {
    const recentVerifications = sqlite
      .prepare("SELECT * FROM verifications ORDER BY id DESC LIMIT 20")
      .all();
    if (!ESCROW_ADDRESS) {
      return res.json({
        collectedFees: "0",
        feeBps: "0",
        feeRecipient: null,
        recentVerifications,
      });
    }
    const publicClient = createPublicClient({ transport: http(RPC_URL) });
    const [collectedFees, feeBps, feeRecipient] = await Promise.all([
      publicClient.readContract({ address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "collectedFees" }),
      publicClient.readContract({ address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "feeBps" }),
      publicClient.readContract({ address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "feeRecipient" }),
    ]);
    return res.json({
      collectedFees: collectedFees.toString(),
      feeBps: feeBps.toString(),
      feeRecipient,
      recentVerifications,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

const server = app.listen(PORT, () => {
  console.log(JSON.stringify({ level: "info", msg: "BountyEscrow Verifier listening", port: PORT, chainId: CHAIN_ID }));
});

function shutdown(signal: string) {
  console.log(JSON.stringify({ level: "info", msg: "Shutting down", signal }));
  server.close(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
