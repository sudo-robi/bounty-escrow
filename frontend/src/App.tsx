import { useEffect, useState } from "react";
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeEventLog,
  formatUnits,
  http,
  keccak256,
  parseUnits,
  toHex,
} from "viem";
import { ERC20_ABI, ESCROW_ABI, STATE_LABELS } from "./abi";

const DEFAULT_RPC = import.meta.env.VITE_RPC_URL || "https://rpc-test.qday.info";
const EXPECTED_CHAIN_ID = Number(import.meta.env.VITE_CHAIN_ID || 44005);
const DEFAULT_ESCROW = (import.meta.env.VITE_ESCROW_ADDRESS || "") as `0x${string}`;
const DEFAULT_TOKEN = (import.meta.env.VITE_TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483") as `0x${string}`;

export default function App() {
  const [account, setAccount] = useState<`0x${string}` | null>(null);
  const [escrowAddress, setEscrowAddress] = useState<string>(DEFAULT_ESCROW);
  const [tokenAddress, setTokenAddress] = useState<string>(DEFAULT_TOKEN);
  const [status, setStatus] = useState<string>("");
  const [bountyIdInput, setBountyIdInput] = useState<string>("1");
  const [bountyData, setBountyData] = useState<any>(null);
  const [bounties, setBounties] = useState<any[]>([]);
  const [collectedFees, setCollectedFees] = useState<string>("0");

  const [title, setTitle] = useState("Fix auth bypass in login");
  const [repo, setRepo] = useState("sudo-robi/bounty-escrow-demo");
  const [amountStr, setAmountStr] = useState("500");
  const [verifierAddr, setVerifierAddr] = useState("");
  const [arbitratorAddr, setArbitratorAddr] = useState("");
  const [prNumber, setPrNumber] = useState("42");
  const [commitSha, setCommitSha] = useState("abc123def456");

  const publicClient = createPublicClient({ transport: http(DEFAULT_RPC) });

  useEffect(() => {
    const eth = (window as any).ethereum;
    if (!eth?.on) return;
    const onAccountsChanged = (accounts: string[]) => {
      setAccount((accounts[0] as `0x${string}`) || null);
    };
    const onChainChanged = () => window.location.reload();
    eth.on("accountsChanged", onAccountsChanged);
    eth.on("chainChanged", onChainChanged);
    return () => {
      eth.removeListener?.("accountsChanged", onAccountsChanged);
      eth.removeListener?.("chainChanged", onChainChanged);
    };
  }, []);

  async function connectWallet() {
    const eth = (window as any).ethereum;
    if (!eth) {
      setStatus("No injected wallet found (install MetaMask).");
      return;
    }
    const [addr] = await eth.request({ method: "eth_requestAccounts" });
    setAccount(addr);
    if (!arbitratorAddr) setArbitratorAddr(addr);
    if (!verifierAddr) setVerifierAddr(addr);
    setStatus(`Connected: ${addr}`);
  }

  async function getWalletClient() {
    const eth = (window as any).ethereum;
    if (!eth || !account) throw new Error("Connect wallet first");
    const wc = createWalletClient({ account, transport: custom(eth) });
    const chainId = await wc.getChainId();
    if (chainId !== EXPECTED_CHAIN_ID) {
      throw new Error(`Wrong network: expected Chain ID ${EXPECTED_CHAIN_ID}, got ${chainId}`);
    }
    return wc;
  }

  async function loadBounty() {
    if (!escrowAddress) return setStatus("Set Escrow contract address first.");
    try {
      const data = await publicClient.readContract({
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "getBounty",
        args: [BigInt(bountyIdInput)],
      });
      setBountyData(data);
      const [list, fees] = await Promise.all([
        publicClient.readContract({
          address: escrowAddress as `0x${string}`,
          abi: ESCROW_ABI,
          functionName: "getBounties",
          args: [0n, 50n],
        }),
        publicClient.readContract({
          address: escrowAddress as `0x${string}`,
          abi: ESCROW_ABI,
          functionName: "collectedFees",
        }),
      ]);
      setBounties(list as any[]);
      setCollectedFees(formatUnits(fees as bigint, 6));
      setStatus(`Loaded bounty #${bountyIdInput}`);
    } catch (e: any) {
      setStatus(`Load error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleCreateAndFund() {
    try {
      const wc = await getWalletClient();
      const expiry = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
      const challengeWindow = 60n;
      const repoHash = keccak256(toHex(repo));
      const amt = parseUnits(amountStr, 6);

      setStatus("Creating bounty...");
      const tx1 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "createBounty",
        args: [repoHash, expiry, challengeWindow, arbitratorAddr as `0x${string}`, title],
      });
      const receipt1 = await publicClient.waitForTransactionReceipt({ hash: tx1 });
      let id: bigint | null = null;
      for (const log of receipt1.logs) {
        try {
          const decoded = decodeEventLog({
            abi: ESCROW_ABI,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "BountyCreated") {
            id = (decoded.args as any).bountyId as bigint;
            break;
          }
        } catch {
          // ignore unrelated logs
        }
      }
      if (id === null) throw new Error("BountyCreated event not found in receipt");
      setBountyIdInput(id.toString());

      setStatus("Approving tUSD8...");
      const tx2 = await wc.writeContract({
        chain: null,
        address: tokenAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [escrowAddress as `0x${string}`, amt],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx2 });

      setStatus("Funding bounty...");
      const tx3 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "fundBounty",
        args: [id, amt],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx3 });

      setStatus("Authorizing scoped verifier...");
      const tx4 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "authorizeVerifier",
        args: [id, verifierAddr as `0x${string}`, amt, expiry],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx4 });

      setStatus(`Bounty #${id} created, funded, and verifier authorized!`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleSubmitWork() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "submitWork",
        args: [BigInt(bountyIdInput), BigInt(prNumber), commitSha],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Submitted PR #${prNumber} (${commitSha}) — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleRevokeVerifier() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "revokeVerifier",
        args: [BigInt(bountyIdInput)],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Verifier revoked — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleFinalize() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "finalizePayout",
        args: [BigInt(bountyIdInput)],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Payout finalized — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleApproveAndPay() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "approveAndPay",
        args: [BigInt(bountyIdInput)],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Approved & paid immediately — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleDispute() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "disputeBounty",
        args: [BigInt(bountyIdInput), keccak256(toHex("human-dispute"))],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Dispute opened — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  async function handleClaimRefund() {
    try {
      const wc = await getWalletClient();
      const tx = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "claimRefund",
        args: [BigInt(bountyIdInput)],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      setStatus(`Refund claimed — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    }
  }

  return (
    <div style={{ maxWidth: 920, margin: "0 auto", padding: 24 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 24 }}>BountyEscrow (tUSD8)</h1>
          <p style={{ margin: "4px 0 0", color: "#8b949e", fontSize: 14 }}>
            Policy-bounded stablecoin bounties with deterministic CI verification &amp; on-chain evidence
          </p>
        </div>
        <button onClick={connectWallet} style={btnStyle}>
          {account ? `${account.slice(0, 6)}...${account.slice(-4)}` : "Connect Wallet"}
        </button>
      </header>

      <section style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>Contract Configuration</h3>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <input placeholder="BountyEscrow Address (0x...)" value={escrowAddress} onChange={(e) => setEscrowAddress(e.target.value)} style={inputStyle} />
          <input placeholder="tUSD8 Token Address (0x...)" value={tokenAddress} onChange={(e) => setTokenAddress(e.target.value)} style={inputStyle} />
        </div>
      </section>

      <section style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>1. Create, Fund &amp; Scope Verifier</h3>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <input placeholder="Bounty Title" value={title} onChange={(e) => setTitle(e.target.value)} style={inputStyle} />
          <input placeholder="GitHub Repo (owner/repo)" value={repo} onChange={(e) => setRepo(e.target.value)} style={inputStyle} />
          <input placeholder="Amount (tUSD8)" value={amountStr} onChange={(e) => setAmountStr(e.target.value)} style={inputStyle} />
          <input placeholder="Scoped Verifier Address" value={verifierAddr} onChange={(e) => setVerifierAddr(e.target.value)} style={inputStyle} />
          <input placeholder="Arbitrator Address" value={arbitratorAddr} onChange={(e) => setArbitratorAddr(e.target.value)} style={inputStyle} />
        </div>
        <button onClick={handleCreateAndFund} style={{ ...btnStyle, marginTop: 12 }}>
          Create, Fund &amp; Authorize Verifier
        </button>
      </section>

      <section style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>2. Inspect &amp; Manage Bounty</h3>
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <input placeholder="Bounty ID" value={bountyIdInput} onChange={(e) => setBountyIdInput(e.target.value)} style={{ ...inputStyle, width: 100 }} />
          <button onClick={loadBounty} style={btnStyle}>Load Bounty</button>
          <button onClick={handleApproveAndPay} style={{ ...btnStyle, background: "#238636" }}>Approve &amp; Pay Now</button>
          <button onClick={handleFinalize} style={{ ...btnStyle, background: "#2ea043" }}>Finalize Payout</button>
          <button onClick={handleDispute} style={{ ...btnStyle, background: "#d29922" }}>Dispute</button>
          <button onClick={handleRevokeVerifier} style={{ ...btnStyle, background: "#da3633" }}>Revoke Verifier</button>
          <button onClick={handleClaimRefund} style={{ ...btnStyle, background: "#6e7681" }}>Claim Refund</button>
        </div>

        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <input placeholder="PR #" value={prNumber} onChange={(e) => setPrNumber(e.target.value)} style={{ ...inputStyle, width: 100 }} />
          <input placeholder="Commit SHA" value={commitSha} onChange={(e) => setCommitSha(e.target.value)} style={inputStyle} />
          <button onClick={handleSubmitWork} style={btnStyle}>Submit PR</button>
        </div>

        {bountyData && (
          <div style={{ background: "#0d1117", padding: 14, borderRadius: 8, fontSize: 13, lineHeight: 1.6 }}>
            <div><strong>Title:</strong> {bountyData.title}</div>
            <div><strong>State:</strong> <span style={{ color: "#58a6ff" }}>{STATE_LABELS[bountyData.state]}</span></div>
            <div><strong>Escrowed:</strong> {formatUnits(bountyData.amount, 6)} tUSD8</div>
            <div><strong>Verifier:</strong> {bountyData.policy.verifier} (Revoked: {String(bountyData.policy.revoked)})</div>
            <div><strong>Latest Evidence Hash:</strong> {bountyData.latestEvidence.evidenceHash}</div>
          </div>
        )}
      </section>

      {bounties.length > 0 && (
        <section style={cardStyle}>
          <h3 style={{ marginTop: 0 }}>3. On-Chain Bounties ({bounties.length}) · Collected Fees: {collectedFees} tUSD8</h3>
          <div style={{ display: "grid", gap: 8 }}>
            {bounties.map((b: any) => (
              <div key={b.id.toString()} style={{ display: "flex", justifyContent: "space-between", background: "#0d1117", padding: 10, borderRadius: 6, fontSize: 13 }}>
                <span>#{b.id.toString()} — {b.title}</span>
                <span>{formatUnits(b.amount, 6)} tUSD8 · <strong style={{ color: "#58a6ff" }}>{STATE_LABELS[b.state]}</strong></span>
              </div>
            ))}
          </div>
        </section>
      )}

      {status && (
        <div style={{ padding: 12, background: "#161b22", border: "1px solid #30363d", borderRadius: 8, fontSize: 13 }}>
          {status}
        </div>
      )}
    </div>
  );
}

const cardStyle: React.CSSProperties = {
  background: "#161b22",
  border: "1px solid #30363d",
  borderRadius: 10,
  padding: 16,
  marginBottom: 16,
};

const inputStyle: React.CSSProperties = {
  background: "#0d1117",
  border: "1px solid #30363d",
  borderRadius: 6,
  color: "#e6edf3",
  padding: "8px 10px",
  fontSize: 14,
};

const btnStyle: React.CSSProperties = {
  background: "#1f6feb",
  color: "#fff",
  border: "none",
  borderRadius: 6,
  padding: "8px 14px",
  cursor: "pointer",
  fontWeight: 600,
  fontSize: 14,
};
