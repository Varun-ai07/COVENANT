import { describe, it, expect } from "vitest";
import {
  agentRegistryAbi,
  taskEscrowAbi,
  receiptVerifierAbi,
  insurancePoolAbi,
  disputeResolutionAbi,
} from "../src/abis.js";

/**
 * The ABIs are generated from the compiled artifacts, and the listener watches
 * a fixed list of event names. Those two can drift apart silently: a name the
 * ABI does not carry throws at subscribe time, and the monitor goes quiet while
 * looking healthy. These tests pin the names and the shapes that changed
 * between V2 and V5.
 */

const WATCHED: Record<string, { abi: readonly unknown[]; events: string[] }> = {
  AgentRegistry: {
    abi: agentRegistryAbi,
    events: ["AgentRegistered", "ReputationUpdated", "AgentDeactivated", "StakeIncreased", "StakeWithdrawn", "CapabilityGranted", "CapabilityRevoked"],
  },
  TaskEscrow: {
    abi: taskEscrowAbi,
    events: ["TaskCreated", "TaskFunded", "TaskSubmitted", "TaskCompleted", "TaskFailed", "TaskDisputed", "TaskSettled", "RefundIssued", "VerdictSubmitted", "TaskClaimedByWorker"],
  },
  ReceiptVerifier: {
    abi: receiptVerifierAbi,
    events: ["AttestationIssued", "AttestationRevoked", "IssuerRegistered", "SchemaRegistered"],
  },
  InsurancePool: {
    abi: insurancePoolAbi,
    events: ["MemberJoined", "PremiumPaid", "ClaimFiled", "ClaimApproved", "ClaimPaid"],
  },
  DisputeResolution: {
    abi: disputeResolutionAbi,
    events: ["DisputeCreated", "DisputeStaked", "DisputeRuled", "DisputeSettled", "DisputeVoided"],
  },
};

const eventNames = (abi: readonly unknown[]) =>
  new Set(
    (abi as Array<{ type: string; name?: string }>)
      .filter((entry) => entry.type === "event")
      .map((entry) => entry.name)
  );

describe("monitoring ABIs", () => {
  for (const [contract, { abi, events }] of Object.entries(WATCHED)) {
    it(`${contract} carries every event the listener watches`, () => {
      const names = eventNames(abi);
      for (const event of events) {
        expect(names.has(event), `${contract} has no ${event} event`).toBe(true);
      }
    });
  }

  it("describes AgentRegistered the way V5 emits it, not the V2 shape", () => {
    const registered = (agentRegistryAbi as Array<{ type: string; name?: string; inputs?: Array<{ name: string; type: string }> }>)
      .find((entry) => entry.type === "event" && entry.name === "AgentRegistered");
    expect(registered?.inputs?.map((i) => `${i.name}:${i.type}`)).toEqual(["agent:address", "stake:uint96"]);
  });

  it("has no V2-only names left", () => {
    const all = new Set<string>();
    for (const { abi } of Object.values(WATCHED)) {
      for (const name of eventNames(abi)) if (name) all.add(name);
    }
    for (const gone of ["StakeSlashed", "TaskRecorded", "WorkSubmitted", "ReceiptCreated", "DisputeFiled", "DisputeResolved", "PoolDeposited"]) {
      expect(all.has(gone), `${gone} is a V2 name and should not be in the ABIs`).toBe(false);
    }
  });
});
