import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const escrow = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
for (const h of ["0x3e708669f461a8bbd17392343b7f91f02fa67419a8fe14d3ab1beaae9f9c51be", "0xced04a6b315aabc74f139c1f2febeaf50ab39a10a07e7e93976f16dfe2bc5f2b"]) {
  const r = await pub.getTransactionReceipt({ hash: h });
  console.log(h.slice(0, 12), "status:", r.status, "block:", r.blockNumber);
}
const abi = [{ name: "getTask", type: "function", stateMutability: "view", inputs: [{name:"",type:"uint256"}], outputs: [{name:"client",type:"address"},{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"status",type:"uint8"},{name:"disputeCount",type:"uint8"},{name:"metaHash",type:"bytes32"}] }];
const t = await pub.readContract({ address: escrow, abi, functionName: "getTask", args: [11n] });
console.log("task 11 status:", Number(t[4]));
