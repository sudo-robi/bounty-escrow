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

type Tab = "overview" | "bounties" | "create" | "manage";

export default function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [account, setAccount] = useState<`0x${string}` | null>(null);
  const [escrowAddress, setEscrowAddress] = useState<string>(DEFAULT_ESCROW);
  const [tokenAddress, setTokenAddress] = useState<string>(DEFAULT_TOKEN);
  const [status, setStatus] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);

  const [bountyIdInput, setBountyIdInput] = useState<string>("1");
  const [bountyData, setBountyData] = useState<any>(null);
  const [bounties, setBounties] = useState<any[]>([]);
  const [collectedFees, setCollectedFees] = useState<string>("0");
  const [search, setSearch] = useState<string>("");
  const [stateFilter, setStateFilter] = useState<string>("ALL");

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
    if (!eth) return setStatus("No injected wallet found. Install MetaMask to continue.");
    const [addr] = await eth.request({ method: "eth_requestAccounts" });
    setAccount(addr);
    if (!arbitratorAddr) setArbitratorAddr(addr);
    if (!verifierAddr) setVerifierAddr(addr);
    setStatus(`Connected wallet: ${addr}`);
  }

  async function getWalletClient() {
    const eth = (window as any).ethereum;
    if (!eth || !account) throw new Error("Connect wallet first");
    const wc = createWalletClient({ account, transport: custom(eth) });
    const chainId = await wc.getChainId();
    if (chainId !== EXPECTED_CHAIN_ID) {
      throw new Error(`Wrong network: expected Aevum Chain ID ${EXPECTED_CHAIN_ID}, got ${chainId}`);
    }
    return wc;
  }

  async function loadBounty(targetId?: string) {
    const idStr = targetId ?? bountyIdInput;
    if (!escrowAddress) return setStatus("Set BountyEscrow contract address first.");
    setLoading(true);
    try {
      const [data, list, fees] = await Promise.all([
        publicClient.readContract({
          address: escrowAddress as `0x${string}`,
          abi: ESCROW_ABI,
          functionName: "getBounty",
          args: [BigInt(idStr)],
        }),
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
      setBountyData(data);
      setBounties(list as any[]);
      setCollectedFees(formatUnits(fees as bigint, 6));
      setStatus(`Synced on-chain state for bounty #${idStr}`);
    } catch (e: any) {
      setStatus(`Load error: ${e.shortMessage || e.message}`);
    } finally {
      setLoading(false);
    }
  }

  async function handleCreateAndFund() {
    if (!title.trim() || !repo.includes("/") || Number(amountStr) <= 0) {
      return setStatus("Enter a valid title, owner/repo, and positive tUSD8 amount.");
    }
    setLoading(true);
    try {
      const wc = await getWalletClient();
      const expiry = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
      const challengeWindow = 60n;
      const repoHash = keccak256(toHex(repo));
      const amt = parseUnits(amountStr, 6);

      setStatus("1/4 Creating bounty on-chain...");
      const tx1 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "createBounty",
        args: [repoHash, expiry, challengeWindow, arbitratorAddr as `0x${string}`, title],
      });
      const receipt1 = await publicClient.waitForTransactionReceipt({ hash: tx1 });
      if (receipt1.status !== "success") throw new Error("createBounty reverted on-chain");
      let id: bigint | null = null;
      for (const log of receipt1.logs) {
        try {
          const decoded = decodeEventLog({ abi: ESCROW_ABI, data: log.data, topics: log.topics });
          if (decoded.eventName === "BountyCreated") {
            id = (decoded.args as any).bountyId as bigint;
            break;
          }
        } catch { /* ignore */ }
      }
      if (id === null) throw new Error("BountyCreated event not found in receipt");
      setBountyIdInput(id.toString());

      setStatus("2/4 Approving tUSD8...");
      const tx2 = await wc.writeContract({
        chain: null,
        address: tokenAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [escrowAddress as `0x${string}`, amt],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx2 });

      setStatus("3/4 Funding escrow...");
      const tx3 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "fundBounty",
        args: [id, amt],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx3 });

      setStatus("4/4 Authorizing scoped verifier...");
      const tx4 = await wc.writeContract({
        chain: null,
        address: escrowAddress as `0x${string}`,
        abi: ESCROW_ABI,
        functionName: "authorizeVerifier",
        args: [id, verifierAddr as `0x${string}`, amt, expiry],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx4 });

      setStatus(`Bounty #${id} created, funded (${amountStr} tUSD8), and verifier authorized.`);
      setTab("manage");
      await loadBounty(id.toString());
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    } finally {
      setLoading(false);
    }
  }

  async function runTx(label: string, fn: (wc: any) => Promise<`0x${string}`>) {
    setLoading(true);
    try {
      const wc = await getWalletClient();
      setStatus(`${label}...`);
      const tx = await fn(wc);
      const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
      if (receipt.status !== "success") throw new Error(`${label} reverted on-chain`);
      setStatus(`${label} confirmed — tx: ${tx}`);
      await loadBounty();
    } catch (e: any) {
      setStatus(`Error: ${e.shortMessage || e.message}`);
    } finally {
      setLoading(false);
    }
  }

  const filteredBounties = bounties.filter((b: any) => {
    const matchesSearch =
      !search.trim() ||
      b.title.toLowerCase().includes(search.toLowerCase()) ||
      b.id.toString() === search.trim();
    const label = STATE_LABELS[b.state];
    const matchesState = stateFilter === "ALL" || label === stateFilter;
    return matchesSearch && matchesState;
  });

  return (
    <div style={{ minHeight: "100vh", background: "#0b0f17", color: "#e6edf3" }}>
      <nav style={navStyle}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <strong style={{ fontSize: 18, letterSpacing: "-0.02em" }}>BountyEscrow</strong>
          <span style={badgeStyle}>Aevum · {EXPECTED_CHAIN_ID} · tUSD8</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {(["overview", "bounties", "create", "manage"] as Tab[]).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                ...navBtnStyle,
                background: tab === t ? "#1f6feb" : "transparent",
                color: tab === t ? "#fff" : "#8b949e",
              }}
            >
              {t === "overview" ? "Overview" : t === "bounties" ? "Bounties" : t === "create" ? "Create Bounty" : "Submit & Manage"}
            </button>
          ))}
        </div>
        <button onClick={connectWallet} style={btnStyle}>
          {account ? `${account.slice(0, 6)}...${account.slice(-4)}` : "Connect Wallet"}
        </button>
      </nav>

      <main style={{ maxWidth: 980, margin: "0 auto", padding: "24px 16px" }}>
        {tab === "overview" && (
          <section style={cardStyle}>
            <h1 style={{ marginTop: 0, fontSize: 28 }}>Policy-Bounded Stablecoin Bounties on Aevum</h1>
            <p style={{ color: "#8b949e", lineHeight: 1.6 }}>
              Companies lock <strong>tUSD8</strong> (6 decimals) into smart-contract escrow with a scoped verifier,
              maximum payout cap, expiry, and challenge window. Contributors submit GitHub PRs, deterministic CI
              validates provenance and test integrity, and payouts settle on-chain with human dispute protection.
            </p>
            <div style={{ display: "flex", gap: 12, marginTop: 16, flexWrap: "wrap" }}>
              <button onClick={() => setTab("bounties")} style={btnStyle}>Explore Bounties</button>
              <button onClick={() => setTab("create")} style={{ ...btnStyle, background: "#238636" }}>Create &amp; Fund Bounty</button>
            </div>
          </section>
        )}

        <section style={cardStyle}>
          <h3 style={{ marginTop: 0, fontSize: 15 }}>Contract Configuration</h3>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
            <input aria-label="BountyEscrow Address" placeholder="BountyEscrow Address (0x...)" value={escrowAddress} onChange={(e) => setEscrowAddress(e.target.value)} style={inputStyle} />
            <input aria-label="tUSD8 Token Address" placeholder="tUSD8 Token Address (0x...)" value={tokenAddress} onChange={(e) => setTokenAddress(e.target.value)} style={inputStyle} />
          </div>
        </section>

        {tab === "bounties" && (
          <section style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>On-Chain Bounties ({filteredBounties.length}) · Fees: {collectedFees} tUSD8</h3>
              <button onClick={() => loadBounty()} disabled={loading} style={btnStyle}>{loading ? "Syncing..." : "Refresh"}</button>
            </div>
            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
              <input placeholder="Search title or ID..." value={search} onChange={(e) => setSearch(e.target.value)} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
              <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)} style={inputStyle}>
                <option value="ALL">All States</option>
                {STATE_LABELS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            {filteredBounties.length === 0 ? (
              <p style={{ color: "#8b949e", margin: 0 }}>No bounties loaded yet. Set your contract address and click Refresh.</p>
            ) : (
              <div style={{ display: "grid", gap: 8 }}>
                {filteredBounties.map((b: any) => (
                  <div
                    key={b.id.toString()}
                    onClick={() => { setBountyIdInput(b.id.toString()); setBountyData(b); setTab("manage"); }}
                    style={{ display: "flex", justifyContent: "space-between", background: "#0d1117", padding: 12, borderRadius: 8, fontSize: 13, cursor: "pointer", border: "1px solid #21262d" }}
                  >
                    <span><strong>#{b.id.toString()}</strong> — {b.title}</span>
                    <span>{formatUnits(b.amount, 6)} tUSD8 · <strong style={{ color: "#58a6ff" }}>{STATE_LABELS[b.state]}</strong></span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === "create" && (
          <section style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Create, Fund &amp; Authorize Scoped Verifier</h3>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
              <input placeholder="Bounty Title" value={title} onChange={(e) => setTitle(e.target.value)} style={inputStyle} />
              <input placeholder="GitHub Repo (owner/repo)" value={repo} onChange={(e) => setRepo(e.target.value)} style={inputStyle} />
              <input placeholder="Reward (tUSD8, 6 decimals)" value={amountStr} onChange={(e) => setAmountStr(e.target.value)} style={inputStyle} />
              <input placeholder="Scoped Verifier Address" value={verifierAddr} onChange={(e) => setVerifierAddr(e.target.value)} style={inputStyle} />
              <input placeholder="Arbitrator Address" value={arbitratorAddr} onChange={(e) => setArbitratorAddr(e.target.value)} style={inputStyle} />
            </div>
            <button onClick={handleCreateAndFund} disabled={loading} style={{ ...btnStyle, marginTop: 12 }}>
              {loading ? "Processing..." : "Create, Fund & Authorize Verifier"}
            </button>
          </section>
        )}

        {tab === "manage" && (
          <section style={cardStyle}>
            <h3 style={{ marginTop: 0 }}>Inspect, Submit PR &amp; Settle Bounty</h3>
            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
              <input placeholder="Bounty ID" value={bountyIdInput} onChange={(e) => setBountyIdInput(e.target.value)} style={{ ...inputStyle, width: 100 }} />
              <button onClick={() => loadBounty()} disabled={loading} style={btnStyle}>Load</button>
              <button onClick={() => runTx("Approve & Pay Now", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "approveAndPay", args: [BigInt(bountyIdInput)] }))} style={{ ...btnStyle, background: "#238636" }}>Approve &amp; Pay Now</button>
              <button onClick={() => runTx("Finalize Payout", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "finalizePayout", args: [BigInt(bountyIdInput)] }))} style={{ ...btnStyle, background: "#2ea043" }}>Finalize Payout</button>
              <button onClick={() => runTx("Open Dispute", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "disputeBounty", args: [BigInt(bountyIdInput), keccak256(toHex("human-dispute"))] }))} style={{ ...btnStyle, background: "#d29922" }}>Dispute</button>
              <button onClick={() => runTx("Revoke Verifier", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "revokeVerifier", args: [BigInt(bountyIdInput)] }))} style={{ ...btnStyle, background: "#da3633" }}>Revoke Verifier</button>
              <button onClick={() => runTx("Claim Refund", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "claimRefund", args: [BigInt(bountyIdInput)] }))} style={{ ...btnStyle, background: "#6e7681" }}>Claim Refund</button>
            </div>

            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
              <input placeholder="PR #" value={prNumber} onChange={(e) => setPrNumber(e.target.value)} style={{ ...inputStyle, width: 100 }} />
              <input placeholder="Commit SHA" value={commitSha} onChange={(e) => setCommitSha(e.target.value)} style={inputStyle} />
              <button onClick={() => runTx("Submit PR", (wc) => wc.writeContract({ chain: null, address: escrowAddress as `0x${string}`, abi: ESCROW_ABI, functionName: "submitWork", args: [BigInt(bountyIdInput), BigInt(prNumber), commitSha] }))} style={btnStyle}>Submit PR</button>
            </div>

            {bountyData && (
              <div style={{ background: "#0d1117", padding: 14, borderRadius: 8, fontSize: 13, lineHeight: 1.7, border: "1px solid #21262d" }}>
                <div><strong>Title:</strong> {bountyData.title}</div>
                <div><strong>State:</strong> <span style={{ color: "#58a6ff" }}>{STATE_LABELS[bountyData.state]}</span></div>
                <div><strong>Escrowed:</strong> {formatUnits(bountyData.amount, 6)} tUSD8</div>
                <div><strong>Verifier:</strong> {bountyData.policy.verifier} (Revoked: {String(bountyData.policy.revoked)})</div>
                <div><strong>Submission:</strong> PR #{bountyData.submission?.prNumber?.toString() || "0"} · {bountyData.submission?.commitSha || "none"}</div>
                <div><strong>Latest Evidence Hash:</strong> {bountyData.latestEvidence.evidenceHash}</div>
              </div>
            )}
          </section>
        )}

        {status && (
          <div role="status" style={{ padding: 12, background: "#161b22", border: "1px solid #30363d", borderRadius: 8, fontSize: 13 }}>
            {status}
          </div>
        )}
      </main>
    </div>
  );
}

const navStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  padding: "12px 24px",
  borderBottom: "1px solid #21262d",
  background: "#0d1117",
  flexWrap: "wrap",
  gap: 12,
};

const navBtnStyle: React.CSSProperties = {
  border: "none",
  borderRadius: 6,
  padding: "6px 12px",
  cursor: "pointer",
  fontWeight: 600,
  fontSize: 13,
};

const badgeStyle: React.CSSProperties = {
  fontSize: 12,
  padding: "2px 8px",
  borderRadius: 999,
  background: "#161b22",
  border: "1px solid #30363d",
  color: "#8b949e",
};

const cardStyle: React.CSSProperties = {
  background: "#161b22",
  border: "1px solid #30363d",
  borderRadius: 10,
  padding: 18,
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
