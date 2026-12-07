import hre from "hardhat";
import { parseAbi, parseUnits } from "viem";

const OFFICIAL_AEVUM_CHAIN_ID = 44005;
const OFFICIAL_TUSD8_ADDRESS = "0x456569838f1d43009A91ebA4263147Afd7233483" as const;

async function main() {
  const publicClient = await hre.viem.getPublicClient();
  const [deployer] = await hre.viem.getWalletClients();
  const chainId = await publicClient.getChainId();

  console.log("Deploying with account:", deployer.account.address);
  console.log("Network:", hre.network.name, "Chain ID:", chainId);

  let tokenAddress = process.env.TUSD8_ADDRESS as `0x${string}` | undefined;

  if (hre.network.name === "aevum") {
    if (chainId !== OFFICIAL_AEVUM_CHAIN_ID) {
      throw new Error(`Invalid Aevum chainId: expected ${OFFICIAL_AEVUM_CHAIN_ID}, got ${chainId}`);
    }
    tokenAddress = tokenAddress || OFFICIAL_TUSD8_ADDRESS;
  }

  if (!tokenAddress) {
    if (chainId !== 31337) {
      throw new Error("TUSD8_ADDRESS is required on non-local networks");
    }
    console.log("Local network: deploying MockTUSD8 (6 decimals)...");
    const mockToken = await hre.viem.deployContract("MockTUSD8");
    tokenAddress = mockToken.address;
    await mockToken.write.mint([deployer.account.address, parseUnits("10000", 6)]);
    console.log("MockTUSD8 deployed at:", tokenAddress);
  } else {
    const bytecode = await publicClient.getBytecode({ address: tokenAddress });
    if (!bytecode || bytecode === "0x") {
      throw new Error(`No bytecode found at TUSD8_ADDRESS ${tokenAddress}`);
    }
    const decimals = await publicClient.readContract({
      address: tokenAddress,
      abi: parseAbi(["function decimals() view returns (uint8)"]),
      functionName: "decimals",
    });
    if (decimals !== 6) {
      throw new Error(`Unexpected tUSD8 decimals: expected 6, got ${decimals}`);
    }
    console.log("Verified tUSD8 at:", tokenAddress, "(decimals:", decimals, ")");
  }

  const feeRecipient =
    (process.env.FEE_RECIPIENT as `0x${string}` | undefined) ||
    deployer.account.address;
  const feeBps = BigInt(process.env.FEE_BPS || "250");

  const escrow = await hre.viem.deployContract("BountyEscrow", [
    tokenAddress,
    feeRecipient,
    feeBps,
  ]);
  console.log("BountyEscrow deployed at:", escrow.address);
  console.log("Fee recipient:", feeRecipient, "Fee BPS:", feeBps.toString());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
