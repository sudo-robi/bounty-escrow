# BountyEscrow — Features & Deployment Guide

## Implemented Features

### 1. Smart Contract (`contracts/contracts/BountyEscrow.sol`)
- **Explicit 10-State Machine:** `Created`, `Funded`, `Submitted`, `Verifying`, `Approved`, `Rejected`, `Paid`, `Expired`, `Disputed`, `Refunded`.
- **Scoped Verifier Authorization:** Per-bounty `verifier` address, `maxPayout` cap, `expiry` timestamp, and instant `revokeVerifier(bountyId)`. The verifier can never withdraw funds to itself.
- **On-Chain Evidence Record:** Stores `repoHash`, `prNumber`, `commitSha`, `evidenceHash`, `passed`, and `verifiedAt` per bounty.
- **Replay & Duplicate Protection:** `usedAttestations[keccak256(bountyId, prNumber, commitSha, evidenceHash)]` prevents duplicate submissions.
- **Challenge Window & Human Override:** `Approved` bounties enter `challengeWindow` before `finalizePayout()`. Creators can call `disputeBounty()` during the window; `arbitrator` resolves via `resolveDispute()`.
- **Expiry & Refund:** `claimRefund()` returns `tUSD8` to the creator after `bountyExpiry`.

### 2. Deterministic GitHub CI Verifier (`verifier/src/index.ts`)
- Verifies `X-Hub-Signature-256` HMAC-SHA256 webhook signatures.
- Independently queries GitHub Actions (`workflow_run`) and PR changed files (`/pulls/{pr}/files`) to ensure `.github/workflows/*` and `*.test.*` were not modified.
- Computes `evidenceHash` and submits `submitVerification()` on-chain via `viem`.

### 3. Frontend (`frontend/src/App.tsx`)
- Connect injected wallet (MetaMask), configure `BountyEscrow` & `tUSD8` addresses.
- Create & fund `tUSD8` bounties, authorize/revoke scoped verifiers, submit PRs, inspect on-chain state/evidence, and finalize payouts.

---

## Deployment Checklist

### Step 1: Deploy `BountyEscrow` to Aevum Testnet
```bash
cd contracts
npm install
npx hardhat test

export AEVUM_RPC_URL="https://rpc-test.qday.info"
export AEVUM_CHAIN_ID=44005
export DEPLOYER_PRIVATE_KEY="0xYOUR_PRIVATE_KEY"
export TUSD8_ADDRESS="0x456569838f1d43009A91ebA4263147Afd7233483"

npx hardhat run scripts/deploy.ts --network aevum
```
Save the printed **`BountyEscrow` address**.

### Step 2: Run the GitHub CI Verifier Service
```bash
cd verifier
npm install
PORT=4001 \
RPC_URL="https://rpc-test.qday.info" \
CHAIN_ID=44005 \
ESCROW_ADDRESS="0xDEPLOYED_ESCROW_ADDRESS" \
VERIFIER_PRIVATE_KEY="0xVERIFIER_PRIVATE_KEY" \
GITHUB_WEBHOOK_SECRET="your-webhook-secret" \
GITHUB_TOKEN="ghp_your_github_token" \
npm start
```
Configure your GitHub repo webhook to point to `https://<your-verifier-host>/webhook/github` for `workflow_run` events.

### Step 3: Build & Host the Frontend
```bash
cd frontend
npm install
VITE_RPC_URL="https://rpc-test.qday.info" \
VITE_ESCROW_ADDRESS="0xDEPLOYED_ESCROW_ADDRESS" \
VITE_TUSD8_ADDRESS="0x456569838f1d43009A91ebA4263147Afd7233483" \
npm run build
```
Serve `frontend/dist/` on Vercel, Netlify, or Cloudflare Pages (or run `npm run dev` locally).
