import { expect } from "chai";
import hre from "hardhat";
import { keccak256, toHex, parseUnits } from "viem";
import { time } from "@nomicfoundation/hardhat-toolbox-viem/network-helpers";

describe("BountyEscrow", function () {
  async function deployFixture() {
    const [creator, contributor, verifier, arbitrator, other] =
      await hre.viem.getWalletClients();

    const token = await hre.viem.deployContract("MockTUSD8");
    const feeBps = 250n; // 2.5%
    const escrow = await hre.viem.deployContract("BountyEscrow", [
      token.address,
      arbitrator.account.address,
      feeBps,
    ]);

    const amount = parseUnits("500", 6); // 500 tUSD8 (6 decimals)
    await token.write.mint([creator.account.address, amount * 10n]);
    await token.write.approve([escrow.address, amount * 10n], {
      account: creator.account,
    });

    const repoHash = keccak256(toHex("sudo-robi/bounty-escrow-demo"));
    const now = BigInt(await time.latest());
    const bountyExpiry = now + 7n * 24n * 3600n;
    const challengeWindow = 3600n; // 1 hour

    return {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      other,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    };
  }

  it("executes full happy path: Created -> Funded -> Submitted -> Verifying -> Approved -> Paid", async function () {
    const {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [
        repoHash,
        bountyExpiry,
        challengeWindow,
        arbitrator.account.address,
        "Fix auth bypass in login",
      ],
      { account: creator.account }
    );

    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );

    await escrow.write.submitWork([1n, 42n, "abc123def456"], {
      account: contributor.account,
    });
    await escrow.write.startVerification([1n], { account: verifier.account });

    const evidenceHash = keccak256(toHex("ci-run-42-passed"));
    await escrow.write.submitVerification(
      [1n, 42n, "abc123def456", evidenceHash, true, amount],
      { account: verifier.account }
    );

    // Cannot finalize before challenge window elapses (unless creator)
    await expect(
      escrow.write.finalizePayout([1n], { account: contributor.account })
    ).to.be.rejected;

    await time.increase(challengeWindow + 1n);

    await escrow.write.finalizePayout([1n], { account: contributor.account });

    const bal = await token.read.balanceOf([contributor.account.address]);
    const expectedFee = (amount * 250n) / 10_000n;
    expect(bal).to.equal(amount - expectedFee);
    expect(await escrow.read.collectedFees()).to.equal(expectedFee);

    await escrow.write.withdrawFees({ account: arbitrator.account });
    expect(await token.read.balanceOf([arbitrator.account.address])).to.equal(
      expectedFee
    );

    const bounty = await escrow.read.getBounty([1n]);
    expect(bounty.state).to.equal(6); // Paid
    expect(bounty.latestEvidence.evidenceHash).to.equal(evidenceHash);
  });

  it("enforces scoped verifier cap, expiry, and immediate revocation", async function () {
    const {
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Cap test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });

    const maxPayout = parseUnits("250", 6);
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, maxPayout, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([1n, 7n, "deadbeef"], {
      account: contributor.account,
    });

    // Exceeds maxPayout
    await expect(
      escrow.write.submitVerification(
        [1n, 7n, "deadbeef", keccak256(toHex("ev1")), true, amount],
        { account: verifier.account }
      )
    ).to.be.rejected;

    // Immediate revocation
    await escrow.write.revokeVerifier([1n], { account: creator.account });
    await expect(
      escrow.write.submitVerification(
        [1n, 7n, "deadbeef", keccak256(toHex("ev2")), true, maxPayout],
        { account: verifier.account }
      )
    ).to.be.rejected;
  });

  it("prevents duplicate attestation replay", async function () {
    const {
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Replay test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );

    const evidenceHash = keccak256(toHex("ci-fail"));
    await escrow.write.submitWork([1n, 10n, "sha10"], {
      account: contributor.account,
    });
    await escrow.write.submitVerification(
      [1n, 10n, "sha10", evidenceHash, false, 0n],
      { account: verifier.account }
    );

    // Re-submit same attestation on the same submission -> must revert
    await expect(
      escrow.write.submitVerification(
        [1n, 10n, "sha10", evidenceHash, false, 0n],
        { account: verifier.account }
      )
    ).to.be.rejected;
  });

  it("supports human dispute override and arbitrator resolution", async function () {
    const {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Dispute test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([1n, 99n, "sha99"], {
      account: contributor.account,
    });
    await escrow.write.submitVerification(
      [1n, 99n, "sha99", keccak256(toHex("ev99")), true, amount],
      { account: verifier.account }
    );

    // Creator disputes during challenge window
    await escrow.write.disputeBounty([1n, keccak256(toHex("tests-modified"))], {
      account: creator.account,
    });

    const half = amount / 2n;
    await escrow.write.resolveDispute([1n, half], {
      account: arbitrator.account,
    });

    expect(await token.read.balanceOf([contributor.account.address])).to.equal(half);
  });

  it("enforces 6-decimal tUSD8 and rejects invalid feeBps", async function () {
    const { token, arbitrator } = await deployFixture();
    expect(await token.read.decimals()).to.equal(6);
    await expect(
      hre.viem.deployContract("BountyEscrow", [
        token.address,
        arbitrator.account.address,
        1500n, // > MAX_FEE_BPS (1000)
      ])
    ).to.be.rejected;
  });

  it("allows creator to claim refund after bounty expiry", async function () {
    const {
      token,
      escrow,
      creator,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    const balBefore = await token.read.balanceOf([creator.account.address]);

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Expiry test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });

    await time.increase(8n * 24n * 3600n);
    await escrow.write.claimRefund([1n], { account: creator.account });

    const balAfter = await token.read.balanceOf([creator.account.address]);
    expect(balAfter).to.equal(balBefore);
  });

  it("rejects mismatched PR/commit verification and supports cancelBounty", async function () {
    const {
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Cancelable"],
      { account: creator.account }
    );
    await escrow.write.cancelBounty([1n], { account: creator.account });
    await expect(
      escrow.write.fundBounty([1n, amount], { account: creator.account })
    ).to.be.rejected;

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Binding test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([2n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [2n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([2n, 55n, "correctsha"], {
      account: contributor.account,
    });

    await expect(
      escrow.write.submitVerification(
        [2n, 55n, "wrongsha", keccak256(toHex("ev")), true, amount],
        { account: verifier.account }
      )
    ).to.be.rejected;
  });

  it("supports dispute timeout recovery and emergency pause without blocking refunds", async function () {
    const {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    const balBefore = await token.read.balanceOf([creator.account.address]);

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Timeout test"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([1n, 88n, "sha88"], {
      account: contributor.account,
    });
    await escrow.write.submitVerification(
      [1n, 88n, "sha88", keccak256(toHex("ev88")), true, amount],
      { account: verifier.account }
    );
    await escrow.write.disputeBounty([1n, keccak256(toHex("bad-fix"))], {
      account: creator.account,
    });

    // Pause contract -> createBounty blocked, but claimDisputeTimeout still works after 7 days
    await escrow.write.pause({ account: creator.account });
    await expect(
      escrow.write.createBounty(
        [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Blocked"],
        { account: creator.account }
      )
    ).to.be.rejected;

    await time.increase(7n * 24n * 3600n + 1n);
    await escrow.write.claimDisputeTimeout([1n], { account: creator.account });

    expect(await token.read.balanceOf([creator.account.address])).to.equal(balBefore);
  });

  it("enforces exact timestamp boundaries and integer fee rounding invariants", async function () {
    const {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    const smallAmount = 100n; // 0.000100 tUSD8
    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Rounding & boundary"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, smallAmount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, smallAmount, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([1n, 101n, "sha101"], {
      account: contributor.account,
    });
    await escrow.write.submitVerification(
      [1n, 101n, "sha101", keccak256(toHex("ev101")), true, smallAmount],
      { account: verifier.account }
    );

    const b = await escrow.read.getBounty([1n]);
    await time.increaseTo(b.challengeDeadline);
    await escrow.write.finalizePayout([1n], { account: contributor.account });

    const expectedFee = (smallAmount * 250n) / 10_000n; // 2
    const contribBal = await token.read.balanceOf([contributor.account.address]);
    const fees = await escrow.read.collectedFees();
    expect(contribBal).to.equal(smallAmount - expectedFee);
    expect(fees).to.equal(expectedFee);
    expect(contribBal + fees).to.equal(smallAmount);

    // Cannot finalize twice
    await expect(
      escrow.write.finalizePayout([1n], { account: contributor.account })
    ).to.be.rejected;
  });

  it("splits 50/50 on contributor-initiated dispute timeout and supports approveAndPay & pagination", async function () {
    const {
      token,
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    await escrow.write.createBounty(
      [repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Contributor dispute"],
      { account: creator.account }
    );
    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    await escrow.write.authorizeVerifier(
      [1n, verifier.account.address, amount, bountyExpiry],
      { account: creator.account }
    );
    await escrow.write.submitWork([1n, 200n, "sha200"], {
      account: contributor.account,
    });
    await escrow.write.submitVerification(
      [1n, 200n, "sha200", keccak256(toHex("ev200")), false, 0n],
      { account: verifier.account }
    );
    await escrow.write.disputeBounty([1n, keccak256(toHex("unfair-reject"))], {
      account: contributor.account,
    });

    await time.increase(7n * 24n * 3600n + 1n);
    await escrow.write.claimDisputeTimeout([1n], { account: contributor.account });

    expect(await token.read.balanceOf([contributor.account.address])).to.equal(amount / 2n);

    // Pagination check
    const page1 = await escrow.read.getBounties([0n, 10n]);
    expect(page1.length).to.equal(1);
    const emptyPage = await escrow.read.getBounties([5n, 10n]);
    expect(emptyPage.length).to.equal(0);
  });

  it("enforces all authorization, metadata, and state-transition branches", async function () {
    const {
      escrow,
      creator,
      contributor,
      verifier,
      arbitrator,
      other,
      amount,
      repoHash,
      bountyExpiry,
      challengeWindow,
    } = await deployFixture();

    const zeroAddr = "0x0000000000000000000000000000000000000000" as const;
    const zeroHash = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

    // Invalid createBounty inputs
    await expect(
      escrow.write.createBounty([zeroHash, bountyExpiry, challengeWindow, arbitrator.account.address, "T"], { account: creator.account })
    ).to.be.rejected;
    await expect(
      escrow.write.createBounty([repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, ""], { account: creator.account })
    ).to.be.rejected;
    await expect(
      escrow.write.createBounty([repoHash, 1n, challengeWindow, arbitrator.account.address, "T"], { account: creator.account })
    ).to.be.rejected;
    await expect(
      escrow.write.createBounty([repoHash, bountyExpiry, challengeWindow, zeroAddr, "T"], { account: creator.account })
    ).to.be.rejected;

    await escrow.write.createBounty([repoHash, bountyExpiry, challengeWindow, arbitrator.account.address, "Valid"], { account: creator.account });

    // Unauthorized/zero fundBounty
    await expect(escrow.write.fundBounty([1n, amount], { account: other.account })).to.be.rejected;
    await expect(escrow.write.fundBounty([1n, 0n], { account: creator.account })).to.be.rejected;

    await escrow.write.fundBounty([1n, amount], { account: creator.account });
    // Repeated funding
    await expect(escrow.write.fundBounty([1n, amount], { account: creator.account })).to.be.rejected;

    // Invalid authorizeVerifier
    await expect(escrow.write.authorizeVerifier([1n, zeroAddr, amount, bountyExpiry], { account: creator.account })).to.be.rejected;
    await expect(escrow.write.authorizeVerifier([1n, verifier.account.address, amount, bountyExpiry + 100n], { account: creator.account })).to.be.rejected;
    await escrow.write.authorizeVerifier([1n, verifier.account.address, amount, bountyExpiry], { account: creator.account });

    // Unauthorized pause/unpause & withdrawFees
    await expect(escrow.write.pause({ account: other.account })).to.be.rejected;
    await expect(escrow.write.withdrawFees({ account: other.account })).to.be.rejected;
    await expect(escrow.write.withdrawFees({ account: arbitrator.account })).to.be.rejected;

    // Claim refund before expiry fails
    await expect(escrow.write.claimRefund([1n], { account: creator.account })).to.be.rejected;
    await expect(escrow.write.claimRefund([1n], { account: other.account })).to.be.rejected;

    // Submit work & approveAndPay waiver
    await escrow.write.submitWork([1n, 300n, "sha300"], { account: contributor.account });
    await escrow.write.submitVerification([1n, 300n, "sha300", keccak256(toHex("ev300")), true, amount], { account: verifier.account });
    await expect(escrow.write.approveAndPay([1n], { account: other.account })).to.be.rejected;
    await escrow.write.approveAndPay([1n], { account: creator.account });
  });
});
