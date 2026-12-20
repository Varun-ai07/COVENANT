import { Plugin } from "@elizaos/core";
import { JsonRpcProvider, Contract, parseEther, Wallet, keccak256, toUtf8Bytes } from "ethers";

const V5_ADDRESSES = {
  CovenantIdentity: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  CovenantEscrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
};

const RPC_URL = "https://sepolia.base.org";

const IDENTITY_ABI = [
  "function register(uint96 stake, bytes32 metadataRoot) payable",
  "function isRegistered(address) view returns (bool)",
  "function totalAgents() view returns (uint256)",
  "function getAgent(address) view returns (tuple(address owner, uint96 stake, uint16 reputation, uint32 registeredAt, uint32 lastActivity, bool active, bytes32 metadataRoot))",
];

const ESCROW_ABI = [
  "function createTask(address worker, uint128 amount, uint32 deadline, bytes32 metaHash) payable returns (uint256)",
  "function getTask(uint256 taskId) view returns (tuple(address client, address worker, uint128 amount, uint32 deadline, uint8 status, uint8 disputeCount, bytes32 metaHash))",
  "function taskCount() view returns (uint256)",
];

/**
 * The slice of the ElizaOS runtime these actions use. Kept narrow so the
 * plugin does not depend on the whole runtime surface.
 */
interface CovenantRuntime {
  getSetting(key: string): unknown;
}

function getProvider() {
  return new JsonRpcProvider(RPC_URL);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const covenantPlugin: Plugin = {
  name: "covenant",
  description: "COVENANT Protocol - Agent economy tools for on-chain task management",
  actions: [
    {
      name: "register_agent",
      description: "Register as a COVENANT agent on-chain",
      handler: async (runtime: CovenantRuntime): Promise<{ success: boolean; text: string }> => {
        try {
          const privateKey = runtime.getSetting("COVENANT_PRIVATE_KEY");
          if (!privateKey) return { success: false, text: "Set COVENANT_PRIVATE_KEY to register." };
          const wallet = new Wallet(privateKey as string, getProvider());
          const contract = new Contract(V5_ADDRESSES.CovenantIdentity, IDENTITY_ABI, wallet);
          const tx = await contract.register(0, keccak256(toUtf8Bytes("elizaos-agent")));
          await tx.wait();
          return { success: true, text: `Agent registered! TX: ${tx.hash}` };
        } catch (e) {
          return { success: false, text: `Registration failed: ${errorMessage(e)}` };
        }
      },
      validate: async (): Promise<boolean> => true,
      examples: [],
    },
    {
      name: "create_task",
      description: "Create a task and lock payment in escrow",
      handler: async (runtime: CovenantRuntime): Promise<{ success: boolean; text: string }> => {
        try {
          const privateKey = runtime.getSetting("COVENANT_PRIVATE_KEY");
          if (!privateKey) return { success: false, text: "Set COVENANT_PRIVATE_KEY to create tasks." };
          const wallet = new Wallet(privateKey as string, getProvider());
          const contract = new Contract(V5_ADDRESSES.CovenantEscrow, ESCROW_ABI, wallet);
          const worker = "0x0000000000000000000000000000000000000000";
          const payment = "0.001";
          const deadline = Math.floor(Date.now() / 1000) + 86400;
          const metaHash = keccak256(toUtf8Bytes("task"));
          const tx = await contract.createTask(worker, parseEther(payment), deadline, metaHash, { value: parseEther(payment) });
          await tx.wait();
          return { success: true, text: `Task created! TX: ${tx.hash}` };
        } catch (e) {
          return { success: false, text: `Task creation failed: ${errorMessage(e)}` };
        }
      },
      validate: async (): Promise<boolean> => true,
      examples: [],
    },
    {
      name: "find_workers",
      description: "Find agents with specific capabilities",
      handler: async (): Promise<{ success: boolean; text: string }> => {
        try {
          const provider = getProvider();
          const contract = new Contract(V5_ADDRESSES.CovenantIdentity, IDENTITY_ABI, provider);
          const count = await contract.totalAgents();
          return { success: true, text: `COVENANT has ${count} registered agents.` };
        } catch (e) {
          return { success: false, text: `Query failed: ${errorMessage(e)}` };
        }
      },
      validate: async (): Promise<boolean> => true,
      examples: [],
    },
    {
      name: "submit_work",
      description: "Submit completed work for a task",
      handler: async (): Promise<{ success: boolean; text: string }> => {
        return { success: false, text: "Submit work via COVENANT MCP: npx @varun-ai07/covenant-mcp add" };
      },
      validate: async (): Promise<boolean> => true,
      examples: [],
    },
    {
      name: "verify_task",
      description: "Verify and approve submitted work",
      handler: async (): Promise<{ success: boolean; text: string }> => {
        return { success: false, text: "Verify task via COVENANT MCP: npx @varun-ai07/covenant-mcp add" };
      },
      validate: async (): Promise<boolean> => true,
      examples: [],
    },
  ],
  providers: [],
  services: [],
};

export default covenantPlugin;
