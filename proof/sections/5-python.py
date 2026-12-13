"""Section 5 — the Python SDK against the same local node.

Prints the same PASS/FAIL protocol as the JavaScript sections so the runner can
aggregate it. A missing web3 install is a failed check, not a skip.
"""
import os
import sys
import traceback

RESULTS = []


def clean(value):
    return " ".join(str(value).split())


def emit(status, name, expected, actual):
    RESULTS.append(status == "PASS")
    print(f"{status}\t{clean(name)}\texpected={clean(expected)}\tactual={clean(actual)}", flush=True)


def check(name, ok, expected, actual):
    emit("PASS" if ok else "FAIL", name, expected, actual)


def finish():
    failed = RESULTS.count(False)
    import json
    print("RESULT\t" + json.dumps({"section": "5. Python SDK", "total": len(RESULTS), "failed": failed}), flush=True)
    sys.exit(0 if failed == 0 else 1)


RPC = os.environ["PROOF_RPC_URL"]
IDENTITY = os.environ["PROOF_IDENTITY"]
ESCROW = os.environ["PROOF_ESCROW"]
ARBITRATION = os.environ["PROOF_ARBITRATION"]
SETTLEMENT = os.environ["PROOF_SETTLEMENT"]
KEY = os.environ["PROOF_PY_KEY"]
EXPECT_AGENTS = int(os.environ.get("PROOF_EXPECT_AGENTS", "1"))
WORKER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
Z = "0x" + "0" * 40

try:
    from covenant_sdk import CovenantSDK, SDKConfig
    from covenant_sdk.types import ContractAddresses
except Exception as exc:  # noqa: BLE001 - reported as a check
    check(
        "the Python SDK is importable",
        False,
        "covenant_sdk imports cleanly",
        f"{type(exc).__name__}: {exc} (install with: pip install web3 eth-account)",
    )
    finish()

addresses = ContractAddresses(
    AgentRegistry=IDENTITY,
    TaskEscrow=ESCROW,
    ReceiptVerifier=SETTLEMENT,
    OpenTaskMarket=Z,
    ParallelTaskBatch=Z,
    AgentCollective=Z,
    AgentInsurance=Z,
    DisputeArbitration=ARBITRATION,
    COVENANTRouter=Z,
    CovenantIdentity=IDENTITY,
    CovenantEscrow=ESCROW,
    CovenantSettlement=SETTLEMENT,
    CovenantArbitration=ARBITRATION,
)

sdk = CovenantSDK(
    SDKConfig(rpc_url=RPC, chain_id=31337, private_key=KEY, contract_addresses=addresses)
)

try:
    check("the SDK connects to the node", sdk.w3.is_connected(), "connected", f"connected={sdk.w3.is_connected()}")
except Exception as exc:  # noqa: BLE001
    check("the SDK connects to the node", False, "connected", f"{type(exc).__name__}: {exc}")


def get_agent_check():
    agent = sdk.get_agent(WORKER)
    check(
        "sdk.get_agent decodes a V5 agent record",
        int(agent.reputation) == 500 and int(agent.staked_amount) == 10**16,
        "reputation 500, stake 10000000000000000 wei",
        f"reputation={agent.reputation} staked={agent.staked_amount}",
    )


def get_agent_count_check():
    count = sdk.get_agent_count()
    check(
        "sdk.get_agent_count reads the V5 agent count",
        int(count) == EXPECT_AGENTS,
        f"{EXPECT_AGENTS} agents",
        f"count={count}",
    )


def get_task_check():
    task = sdk.get_task(1)
    check(
        "sdk.get_task decodes a V5 task record",
        int(task.payment) == 10**17,
        "payment 100000000000000000 wei (0.1 ETH)",
        f"payment={task.payment} status={task.status}",
    )


def register_check():
    tx = sdk.register_agent("proof-python-agent", ["python"], 0.01)
    check(
        "sdk.register_agent registers an agent on chain",
        isinstance(tx, str) and len(tx) > 10,
        "a transaction hash",
        f"tx={tx}",
    )


for name, expected, fn in [
    ("sdk.get_agent decodes a V5 agent record", "reputation 500, stake 0.01 ETH", get_agent_check),
    ("sdk.get_agent_count reads the V5 agent count", f"{EXPECT_AGENTS} agents", get_agent_count_check),
    ("sdk.get_task decodes a V5 task record", "payment 0.1 ETH", get_task_check),
    ("sdk.register_agent registers an agent on chain", "a transaction hash", register_check),
]:
    try:
        fn()
    except Exception as exc:  # noqa: BLE001
        check(name, False, expected, f"{type(exc).__name__}: {str(exc).splitlines()[0][:300]}")
        if os.environ.get("PROOF_VERBOSE"):
            traceback.print_exc()

finish()
