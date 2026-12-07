# BountyEscrow — Policy-Bounded `tUSD8` Bounties on Aevum

**Track:** Native AI Assistants / Decentralized Payments (Aevum Builder Challenge #1)

BountyEscrow is an end-to-end stablecoin (`tUSD8`) bounty escrow protocol on the **Aevum Testnet (QDay)** that separates **off-chain deterministic CI verification** from **on-chain payment authority**, using scoped verifier permissions, per-bounty spend caps, expiry windows, on-chain evidence hashing, and human dispute overrides.

---

## Architecture & State Machine

```mermaid
stateDiagram-v2
    [*] --> Created: createBounty()
    Created --> Funded: fundBounty(tUSD8)
    Funded --> Submitted: submitWork(prNumber, commitSha)
    Submitted --> Verifying: startVerification() [Scoped Verifier]
    Verifying --> Approved: submitVerification(passed=true) [Scoped Verifier]
    Verifying --> Rejected: submitVerification(passed=false) [Scoped Verifier]
    Rejected --> Submitted: submitWork(newPR)
    Approved --> Paid: finalizePayout() [After challengeWindow or Creator]
    Approved --> Disputed: disputeBounty() [Creator within challengeWindow]
    Rejected --> Disputed: disputeBounty() [Contributor]
    Disputed --> Paid: resolveDispute() [Arbitrator]
    Disputed --> Refunded: resolveDispute(0) [Arbitrator]
    Funded --> Refunded: claimRefund() [Creator after expiry]
    Submitted --> Refunded: claimRefund() [Creator after expiry]
    Rejected --> Refunded: claimRefund() [Creator after expiry]
```

### Security & Engineering Guarantees
1. **Deterministic CI + Tamper Check:** The verifier (`verifier/src/index.ts`) verifies GitHub `X-Hub-Signature-256` webhooks, queries the GitHub Actions API independently, checks that `.github/workflows/*` and `*.test.*` were not modified in the PR, and hashes the evidence into `evidenceHash`.
2. **Scoped Verifier Authorization:** Each bounty has its own `VerifierPolicy` (`verifier`, `maxPayout`, `expiry`, `revoked`). The verifier can never withdraw funds to itself and can be revoked immediately via `revokeVerifier()`.
3. **Replay & Duplicate Protection:** `usedAttestations[keccak256(bountyId, prNumber, commitSha, evidenceHash)]` prevents duplicate submissions.
4. **Human Override & Challenge Window:** `Approved` bounties enter a `challengeWindow` where the creator can call `disputeBounty()` before `tUSD8` is released.

---

## Project Structure
- `contracts/` — `BountyEscrow.sol`, `MockTUSD8.sol`, Hardhat deployment & test suite (`11 passing`).
- `verifier/` — Express + `viem` GitHub Actions webhook & API verifier service.
- `frontend/` — React + Vite + `viem` web interface.

---

## Quickstart

### 1. Smart Contracts (Local Test & Aevum Deploy)
```bash
cd contracts
npm install
npx hardhat test
```

Deploy to **Aevum Testnet**:
```bash
export AEVUM_RPC_URL="https://rpc-test.qday.info"
export AEVUM_CHAIN_ID=44005
export DEPLOYER_PRIVATE_KEY="0x..."
export TUSD8_ADDRESS="0x456569838f1d43009A91ebA4263147Afd7233483"
npx hardhat run scripts/deploy.ts --network aevum
```

### 2. GitHub CI Verifier Service
```bash
cd verifier
npm install
PORT=4001 \
RPC_URL="https://rpc-test.qday.info" \
CHAIN_ID=44005 \
ESCROW_ADDRESS="0x..." \
VERIFIER_PRIVATE_KEY="0x..." \
GITHUB_WEBHOOK_SECRET="your-secret" \
GITHUB_TOKEN="ghp_..." \
npm start
```

### 3. Frontend
```bash
cd frontend
npm install
VITE_RPC_URL="https://rpc-test.qday.info" \
VITE_ESCROW_ADDRESS="0x..." \
VITE_TUSD8_ADDRESS="0x456569838f1d43009A91ebA4263147Afd7233483" \
npm run dev
```
