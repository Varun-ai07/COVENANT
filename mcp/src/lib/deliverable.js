/**
 * What a worker actually delivered, and the one hash that stands for it.
 *
 * The escrow stores a bytes32, and a bytes32 cannot be turned back into a repo.
 * Before this module the auto-verifier tried anyway: it treated the hash as a
 * URL, failed, and the live flow could never verify anything. The other way out
 * — trust a URL the worker hands the verifier at verification time — reopens the
 * hole where any good public repository gets scored and paid.
 *
 * So a submission is an attestation: a signed struct naming the commit, the
 * repository and the tree that will be scored, plus the evidence needed to check
 * it. The escrow stores keccak256(abi.encode(struct)) and emits the whole thing,
 * so a verifier that was never part of the submission can read the log and check
 * every field without trusting the submitter.
 *
 * The string form below is how the record travels between this tool, the local
 * index and the tests. It is a rendering of the struct, not the thing that is
 * hashed: `deliverableHashOf` decodes it and hashes the struct, which is the same
 * value the escrow computes on chain.
 */
import { encodeAbiParameters, keccak256, recoverTypedDataAddress, sha256, toBytes, } from "viem";
import { loadStore, saveStore } from "./store.js";
/** 1 OpenPGP, 2 SSH. An EVM key cannot sign a git commit, so it is not a scheme. */
export const KEY_SCHEME = { openpgp: 1, ssh: 2 };
export const ATTESTATION_VERSION = 1;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = `0x${"00".repeat(32)}`;
const ZERO_COMMIT = `0x${"00".repeat(20)}`;
const STRUCT_ABI = [
    { type: "uint8" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "address" },
    { type: "address" },
    { type: "bytes20" },
    { type: "bytes32" },
    { type: "bytes32" },
    { type: "bytes32" },
    { type: "bytes32" },
    { type: "uint8" },
    { type: "uint64" },
];
/** The EIP-712 type, byte for byte the one CovenantEscrow.SUBMISSION_TYPEHASH names. */
export const SUBMISSION_TYPES = {
    Submission: [
        { name: "version", type: "uint8" },
        { name: "taskId", type: "uint256" },
        { name: "chainId", type: "uint256" },
        { name: "escrow", type: "address" },
        { name: "worker", type: "address" },
        { name: "commit", type: "bytes20" },
        { name: "repoHash", type: "bytes32" },
        { name: "pathHash", type: "bytes32" },
        { name: "artifactHash", type: "bytes32" },
        { name: "keyFingerprint", type: "bytes32" },
        { name: "keyScheme", type: "uint8" },
        { name: "issuedAt", type: "uint64" },
    ],
};
export function submissionDomain(chainId, escrow) {
    return { name: "CovenantEscrow", version: "5", chainId, verifyingContract: escrow };
}
function hex(value, fallback) {
    if (!value)
        return fallback;
    return (value.startsWith("0x") ? value : `0x${value}`);
}
function commitBytes(value) {
    if (!value)
        return ZERO_COMMIT;
    const bare = value.replace(/^0x/, "").toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(bare))
        return ZERO_COMMIT;
    return `0x${bare}`;
}
/** The tree id of `commit:path`, as a string a stranger can recompute with git. */
export function artifactHashOf(treeId) {
    return keccak256(toBytes(treeId.toLowerCase()));
}
export function keyFingerprintOf(keyMaterial) {
    return sha256(hex(keyMaterial, "0x"));
}
export function structOf(input) {
    const repoUrl = input.repoUrl ?? "";
    const path = input.path ?? "";
    const commit = commitBytes(input.commit);
    return {
        version: ATTESTATION_VERSION,
        taskId: input.taskId === undefined ? 0n : BigInt(input.taskId),
        chainId: input.chainId ?? 0,
        escrow: (input.escrow ?? ZERO_ADDRESS),
        worker: (input.worker ?? ZERO_ADDRESS),
        commit,
        repoHash: keccak256(toBytes(repoUrl)),
        pathHash: keccak256(toBytes(path)),
        artifactHash: hex(input.artifactHash, ZERO_HASH),
        keyFingerprint: input.keyMaterial ? keyFingerprintOf(input.keyMaterial) : ZERO_HASH,
        keyScheme: input.keyScheme ?? 0,
        issuedAt: input.issuedAt === undefined ? 0n : BigInt(input.issuedAt),
    };
}
/** keccak256(abi.encode(struct)), the bytes32 CovenantEscrow.submitWork stores. */
export function hashStruct(struct) {
    return keccak256(encodeAbiParameters(STRUCT_ABI, [
        struct.version,
        struct.taskId,
        BigInt(struct.chainId),
        struct.escrow,
        struct.worker,
        struct.commit,
        struct.repoHash,
        struct.pathHash,
        struct.artifactHash,
        struct.keyFingerprint,
        struct.keyScheme,
        struct.issuedAt,
    ]));
}
/**
 * The canonical string form. Query parameters are the record's fields; the
 * signature and the key travel as hex so nothing has to guess an encoding.
 */
export function encodeAttestation(att) {
    const params = new URLSearchParams();
    params.set("v", String(att.struct.version));
    params.set("task", att.struct.taskId.toString());
    params.set("chain", String(att.struct.chainId));
    params.set("escrow", att.struct.escrow.toLowerCase());
    params.set("worker", att.struct.worker.toLowerCase());
    params.set("url", att.repoUrl);
    params.set("commit", att.struct.commit.replace(/^0x/, ""));
    params.set("path", att.path);
    params.set("tree", att.struct.artifactHash);
    params.set("key", att.keyMaterial);
    params.set("scheme", String(att.struct.keyScheme));
    params.set("issuedAt", att.struct.issuedAt.toString());
    params.set("sig", att.workerSignature);
    return `covenant://repo?${params.toString()}`;
}
/** Parse a string form back into the struct and its evidence. */
export function decodeAttestation(attestation) {
    if (!attestation.startsWith("covenant://repo?"))
        return null;
    const params = new URLSearchParams(attestation.slice("covenant://repo?".length));
    const repoUrl = params.get("url") ?? "";
    if (!repoUrl)
        return null;
    const input = {
        repoUrl,
        commit: params.get("commit") ?? "",
        taskId: params.get("task") ?? "0",
        chainId: Number(params.get("chain") ?? 0),
        escrow: params.get("escrow") ?? ZERO_ADDRESS,
        worker: params.get("worker") ?? ZERO_ADDRESS,
        path: params.get("path") ?? "",
        artifactHash: params.get("tree") ?? ZERO_HASH,
        keyMaterial: params.get("key") ?? undefined,
        keyScheme: Number(params.get("scheme") ?? 0),
        issuedAt: Number(params.get("issuedAt") ?? 0),
        workerSignature: params.get("sig") ?? undefined,
    };
    const struct = structOf(input);
    return {
        struct,
        repoUrl,
        path: input.path ?? "",
        keyMaterial: hex(input.keyMaterial, "0x"),
        workerSignature: hex(input.workerSignature, "0x"),
        attestationHash: hashStruct(struct),
    };
}
export function encodeDeliverable(deliverable) {
    return encodeAttestation({
        struct: structOf(deliverable),
        repoUrl: deliverable.repoUrl,
        path: deliverable.path ?? "",
        keyMaterial: hex(deliverable.keyMaterial, "0x"),
        workerSignature: hex(deliverable.workerSignature, "0x"),
    });
}
export function decodeDeliverable(attestation) {
    if (!attestation.startsWith("covenant://repo?"))
        return null;
    const params = new URLSearchParams(attestation.slice("covenant://repo?".length));
    const repoUrl = params.get("url") ?? "";
    if (!repoUrl)
        return null;
    // The raw field, not a normalised one: a record with no commit has to stay
    // recognisable as having no commit rather than becoming forty zeroes.
    return { repoUrl, commit: params.get("commit") ?? "" };
}
/**
 * An attestation rebuilt from what the escrow emitted.
 *
 * Unlike `decodeAttestation`, the struct is taken as given: it is what the chain
 * hashed, and the evidence beside it has to match it field by field. Rebuilding
 * the struct from the evidence here would make `verifyAttestation` agree with
 * itself instead of checking anything.
 */
export function attestationFromEvent(input) {
    return {
        struct: input.struct,
        repoUrl: input.repoUrl,
        path: input.path,
        keyMaterial: input.keyMaterial,
        workerSignature: input.workerSignature,
        attestationHash: hashStruct(input.struct),
    };
}
/** The bytes32 the escrow stores for this attestation. */
export function deliverableHashOf(attestation) {
    const decoded = decodeAttestation(attestation);
    if (!decoded)
        return keccak256(toBytes(attestation));
    return decoded.attestationHash;
}
/** The five arguments CovenantEscrow.submitWork takes, in order. */
export function attestationArgs(attestation) {
    const decoded = decodeAttestation(attestation);
    if (!decoded)
        throw new Error("not a covenant attestation");
    return {
        struct: decoded.struct,
        repoUrl: decoded.repoUrl,
        path: decoded.path,
        keyMaterial: decoded.keyMaterial,
        workerSignature: decoded.workerSignature,
    };
}
/**
 * Everything a stranger has to check before trusting an attestation.
 *
 * The contract checks the same things at submission time, but a verifier reads
 * the record later, from a log, on a machine that was not there. It recomputes
 * each hash from the evidence and recovers the signer, so a record that was
 * altered after the fact fails here rather than being scored.
 */
export async function verifyAttestation(att) {
    if (att.struct.version !== ATTESTATION_VERSION) {
        throw new Error(`attestation version ${att.struct.version} is not ${ATTESTATION_VERSION}`);
    }
    if (att.struct.repoHash !== keccak256(toBytes(att.repoUrl))) {
        throw new Error("the repository URL does not hash to the value the attestation carries");
    }
    if (att.struct.pathHash !== keccak256(toBytes(att.path))) {
        throw new Error("the path does not hash to the value the attestation carries");
    }
    if (!att.keyMaterial || att.keyMaterial === "0x") {
        throw new Error("the attestation names no commit key");
    }
    if (att.struct.keyFingerprint !== keyFingerprintOf(att.keyMaterial)) {
        throw new Error("the commit key does not match the fingerprint the attestation carries");
    }
    if (att.struct.artifactHash === ZERO_HASH) {
        throw new Error("the attestation names no tree");
    }
    if (!att.workerSignature || att.workerSignature === "0x") {
        throw new Error("the attestation is not signed by the worker");
    }
    const signer = await recoverTypedDataAddress({
        domain: submissionDomain(att.struct.chainId, att.struct.escrow),
        types: SUBMISSION_TYPES,
        primaryType: "Submission",
        message: {
            version: att.struct.version,
            taskId: att.struct.taskId,
            chainId: BigInt(att.struct.chainId),
            escrow: att.struct.escrow,
            worker: att.struct.worker,
            commit: att.struct.commit,
            repoHash: att.struct.repoHash,
            pathHash: att.struct.pathHash,
            artifactHash: att.struct.artifactHash,
            keyFingerprint: att.struct.keyFingerprint,
            keyScheme: att.struct.keyScheme,
            issuedAt: att.struct.issuedAt,
        },
        signature: att.workerSignature,
    });
    if (signer.toLowerCase() !== att.struct.worker.toLowerCase()) {
        throw new Error(`the attestation is signed by ${signer}, not by the worker ${att.struct.worker}`);
    }
}
/** Attestations, keyed by task id, in the server's own store. */
export function recordDeliverable(taskId, attestation) {
    const all = loadStore("deliverables", {});
    all[String(taskId)] = attestation;
    saveStore("deliverables", all);
}
export function getDeliverable(taskId) {
    const all = loadStore("deliverables", {});
    return all[String(taskId)] ?? null;
}
/**
 * The deliverable a task is being paid for, resolved from its attestation and
 * proven against the value the escrow holds.
 *
 * This is the one place both signing paths resolve a task's target. The bot and
 * the auto-verifier used to resolve it separately, and the bot's path never
 * passed a commit at all: it cloned the default branch and signed a verdict for
 * whatever was there, so a worker could attest a reviewed commit, push another,
 * and be paid for the second. A missing attestation, a hash that does not match
 * the chain, a malformed record or a missing commit all fail closed.
 */
export function resolveAttestedDeliverable(taskId, onChainHash) {
    const attestation = getDeliverable(taskId);
    if (!attestation) {
        throw new Error(`task ${taskId}: no submission attestation is on record, so the deliverable cannot be resolved; submit the repo URL and commit`);
    }
    const computed = deliverableHashOf(attestation);
    if (computed.toLowerCase() !== onChainHash.toLowerCase()) {
        throw new Error(`task ${taskId}: the recorded attestation hashes to ${computed}, not to the on-chain ${onChainHash}`);
    }
    const decoded = decodeDeliverable(attestation);
    if (!decoded)
        throw new Error(`task ${taskId}: the attestation is malformed`);
    if (!/^[0-9a-f]{40}$/i.test(decoded.commit)) {
        throw new Error(`task ${taskId}: the attestation carries no commit, so there is no tree to score`);
    }
    return decoded;
}
