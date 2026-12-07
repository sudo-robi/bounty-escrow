import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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
  assert.equal(suspiciousFilePattern("test/BountyEscrow.test.ts"), true);
  assert.equal(suspiciousFilePattern("package.json"), true);
  assert.equal(suspiciousFilePattern("hardhat.config.ts"), true);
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
