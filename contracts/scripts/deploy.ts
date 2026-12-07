import hre from "hardhat";
import { formatUnits, parseUnits } from "viem";

async function main() {
  const [deployer] = await hre.viem.getWalletClients();
  console.log("Deploying with account:", deployer.account.address);

  let tokenAddress = process.env.TUSD8_ADDRESS as `0x${string}` | undefined;

  if (!tokenAddress) {
    console.log("No TUSD8_ADDRESS provided, deploying MockTUSD8...");
    const mockToken = await hre.viem.deployContract("MockTUSD8");
    tokenAddress = mockToken.address;
    await mockToken.write.mint([deployer.account.address, parseUnits("10000", 8)]);
    console.log("MockTUSD8 deployed at:", tokenAddress);
  } else {
    console.log("Using existing tUSD8 at:", tokenAddress);
  }

  const escrow = await hre.viem.deployContract("BountyEscrow", [tokenAddress]);
  console.log("BountyEscrow deployed at:", escrow.address);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
