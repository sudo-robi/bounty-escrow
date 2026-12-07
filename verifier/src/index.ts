import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { Request, Response } from "express";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toHex,
  parseAbi,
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

interface DbState {
  deliveries: Record<string, { processedAt: string; bountyId: string; state: JobState }>;
  verifications: Array<{
    bountyId: string;
    repo: string;
    prNumber: number;
    commitSha: string;
    evidenceHash: string;
    passed: boolean;
    txHash: string;
    state: JobState;
    blockNumber?: string;
    timestamp: string;
  }>;
}

const DB_PATH = path.resolve(process.cwd(), "data/db.json");

function loadDb(): DbState {
  if (!fs.existsSync(DB_PATH)) {
    return { deliveries: {}, verifications: [] };
  }
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
}

function saveDb(db: DbState) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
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
    const prNumber: number | undefined =
      payload.workflow_run?.pull_requests?.[0]?.number;
    const deliveryId = req.header("x-github-delivery");

    if (!repoFullName || !runId || !prNumber) {
      return res.status(400).json({ error: "Missing repo, runId, or prNumber in workflow_run" });
    }

    const db = loadDb();
    if (deliveryId && db.deliveries[deliveryId]) {
      return res.status(200).json({ deduplicated: true, deliveryId });
    }

    // Independent GitHub API verification + paginated PR file inspection
    const runData = await fetchGitHubJson(
      `https://api.github.com/repos/${repoFullName}/actions/runs/${runId}`
    );
    const prFiles: any[] = [];
    for (let page = 1; ; page++) {
      const batch = await fetchGitHubJson(
        `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100&page=${page}`
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      prFiles.push(...batch);
      if (batch.length < 100) break;
    }

    const suspiciousFilePattern = (filename: string) =>
      filename.startsWith(".github/") ||
      filename.startsWith("test/") ||
      filename.startsWith("tests/") ||
      filename.startsWith("__tests__/") ||
      filename.startsWith("spec/") ||
      filename.startsWith("scripts/") ||
      filename.includes(".test.") ||
      filename.includes(".spec.") ||
      filename === "package.json" ||
      filename === "package-lock.json" ||
      filename === "yarn.lock" ||
      filename === "pnpm-lock.yaml" ||
      filename === "foundry.toml" ||
      filename === "Makefile" ||
      filename === "Dockerfile" ||
      filename.startsWith("tsconfig") ||
      filename.startsWith("hardhat.config");

    const touchedWorkflowOrTests = prFiles.some(
      (f: any) => typeof f.filename === "string" && suspiciousFilePattern(f.filename)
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
    const transport = http(RPC_URL);
    const publicClient = createPublicClient({ transport });
    const actualChainId = await publicClient.getChainId();
    if (actualChainId !== CHAIN_ID) {
      return res.status(500).json({
        error: `Chain ID mismatch: expected ${CHAIN_ID}, got ${actualChainId}`,
      });
    }
    const walletClient = createWalletClient({ account, transport });

    const repoHash = keccak256(toHex(repoFullName));
    const allBounties: any = await publicClient.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getBounties",
      args: [0n, 100n],
    });
    const matched = allBounties.find(
      (b: any) =>
        b.repoHash.toLowerCase() === repoHash.toLowerCase() &&
        Number(b.submission.prNumber) === prNumber &&
        b.submission.commitSha === commitSha &&
        (b.state === 2 || b.state === 3) // Submitted or Verifying
    );
    if (!matched) {
      return res.status(404).json({
        error: "No matching active on-chain bounty submission for repo/PR/commit",
      });
    }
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
      db.deliveries[deliveryId] = {
        processedAt: record.timestamp,
        bountyId: record.bountyId,
        state: "Confirmed",
      };
    }
    db.verifications.push(record);
    saveDb(db);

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

app.get("/api/bounties", async (_req: Request, res: Response) => {
  try {
    if (!ESCROW_ADDRESS) {
      return res.status(500).json({ error: "ESCROW_ADDRESS not configured" });
    }
    const publicClient = createPublicClient({ transport: http(RPC_URL) });
    const bounties: any = await publicClient.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getBounties",
      args: [0n, 100n],
    });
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
    const db = loadDb();
    if (!ESCROW_ADDRESS) {
      return res.json({
        collectedFees: "0",
        feeBps: "0",
        feeRecipient: null,
        recentVerifications: db.verifications.slice(-20).reverse(),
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
      recentVerifications: db.verifications.slice(-20).reverse(),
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
