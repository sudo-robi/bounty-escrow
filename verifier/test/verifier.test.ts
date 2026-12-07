import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";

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

const suspiciousFilePattern = (rawFilename: string) => {
  const normalized = rawFilename.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] || "";
  const sensitiveDirs = new Set([".github", "test", "tests", "__tests__", "spec", "scripts"]);
  if (segments.slice(0, -1).some((s) => sensitiveDirs.has(s))) return true;
  const sensitiveFiles = new Set([
    "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
    "foundry.toml", "makefile", "dockerfile",
  ]);
  if (sensitiveFiles.has(basename)) return true;
  if (basename.startsWith("tsconfig") || basename.startsWith("hardhat.config")) return true;
  if (basename.includes(".test.") || basename.includes(".spec.")) return true;
  return false;
};

test("HMAC-SHA256 webhook signature validation", () => {
  const secret = "test-webhook-secret";
  const body = Buffer.from(JSON.stringify({ action: "completed" }));
  const validSig =
    "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");

  assert.equal(verifyGitHubSignature(body, validSig, secret), true);
  assert.equal(verifyGitHubSignature(body, "sha256=deadbeef", secret), false);
  assert.equal(verifyGitHubSignature(body, undefined, secret), false);
});

test("suspiciousFilePattern detects test/CI/config tampering", () => {
  assert.equal(suspiciousFilePattern(".github/workflows/ci.yml"), true);
  assert.equal(suspiciousFilePattern("contracts/test/helpers.ts"), true);
  assert.equal(suspiciousFilePattern("frontend\\package.json"), true);
  assert.equal(suspiciousFilePattern("contracts/hardhat.config.ts"), true);
  assert.equal(suspiciousFilePattern("FRONTEND/PACKAGE-LOCK.JSON"), true);
  assert.equal(suspiciousFilePattern("Dockerfile"), true);
  assert.equal(suspiciousFilePattern("src/auth.ts"), false);
});

test("SQLite atomic delivery deduplication prevents concurrent replays", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE deliveries (
      delivery_id TEXT PRIMARY KEY,
      bounty_id TEXT,
      state TEXT NOT NULL,
      processed_at TEXT NOT NULL
    );
  `);
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO deliveries (delivery_id, bounty_id, state, processed_at) VALUES (?, ?, ?, ?)"
  );
  const first = stmt.run("deliv-123", "1", "Processing", new Date().toISOString());
  const second = stmt.run("deliv-123", "1", "Processing", new Date().toISOString());
  assert.equal(first.changes, 1);
  assert.equal(second.changes, 0);
});

test("GitHub-to-wallet signature binding rejects wrong wallet and accepts valid signature", async () => {
  const account = privateKeyToAccount(
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
  );
  const other = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  );
  const message = `BountyEscrow GitHub Link\nChain ID: 44005\nWallet: ${account.address.toLowerCase()}\nGitHub: MennyMo\nNonce: abc123`;
  const sig = await account.signMessage({ message });

  assert.equal(await verifyMessage({ address: account.address, message, signature: sig }), true);
  assert.equal(await verifyMessage({ address: other.address, message, signature: sig }), false);
});
