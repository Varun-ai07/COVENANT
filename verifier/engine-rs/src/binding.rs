//! The deliverable attestation: what a worker actually delivered, and the one
//! hash that stands for it.
//!
//! The escrow stores a bytes32, and a bytes32 cannot be turned back into a repo.
//! A submission is therefore an attestation: a struct naming the commit, the
//! repository and the tree that will be scored, hashed with keccak256 over its
//! ABI encoding. This module reproduces the engine's encoding byte for byte,
//! because a hash that is merely self-consistent binds nothing: the client's
//! contract stores the value this function must compute.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use sha2::{Digest, Sha256};
use sha3::digest::Digest as Sha3Digest;
use sha3::Keccak256;

pub const ATTESTATION_VERSION: u8 = 1;
const PREFIX: &str = "covenant://repo?";
const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";

fn keccak(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Keccak256::new();
    Sha3Digest::update(&mut hasher, bytes);
    let out = Sha3Digest::finalize(hasher);
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&out);
    hash
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let out = hasher.finalize();
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&out);
    hash
}

pub fn hex_of(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(2 + bytes.len() * 2);
    s.push_str("0x");
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn bytes_of_hex(value: &str) -> Vec<u8> {
    let bare = value.strip_prefix("0x").unwrap_or(value);
    let mut out = Vec::with_capacity(bare.len() / 2);
    let chars: Vec<char> = bare.chars().collect();
    let mut i = 0;
    while i + 1 < chars.len() {
        let pair: String = chars[i..i + 2].iter().collect();
        match u8::from_str_radix(&pair, 16) {
            Ok(b) => out.push(b),
            Err(_) => break,
        }
        i += 2;
    }
    out
}

/// A 32-byte word, right-aligned: every type in the struct is static, so the
/// ABI encoding is exactly twelve words.
fn word(bytes: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let take = bytes.len().min(32);
    out[32 - take..].copy_from_slice(&bytes[bytes.len() - take..]);
    out
}

/// Fixed-size bytes are left-aligned and padded on the right; addresses and
/// integers are right-aligned. Getting this backwards produces a hash that is
/// self-consistent and wrong.
fn word_left(bytes: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let take = bytes.len().min(32);
    out[..take].copy_from_slice(&bytes[..take]);
    out
}

fn word_from_u256_be(value: &str) -> [u8; 32] {
    // taskId and issuedAt arrive as decimal strings; they are u256/u64 on chain.
    let mut out = [0u8; 32];
    let mut digits = value.trim().to_string();
    if digits.is_empty() {
        return out;
    }
    // Simple decimal to big-endian bytes: repeated division by 256.
    let mut buf: Vec<u8> = vec![0];
    for ch in digits.drain(..) {
        let Some(d) = ch.to_digit(10) else { continue };
        let mut carry = d as u32;
        for byte in buf.iter_mut().rev() {
            let v = (*byte as u32) * 10 + carry;
            *byte = (v & 0xff) as u8;
            carry = v >> 8;
        }
        while carry > 0 {
            buf.insert(0, (carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    let take = buf.len().min(32);
    out[32 - take..].copy_from_slice(&buf[buf.len() - take..]);
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeliverableInput {
    #[serde(rename = "repoUrl", default)]
    pub repo_url: String,
    #[serde(default)]
    pub commit: String,
    #[serde(rename = "taskId", default)]
    pub task_id: Option<String>,
    #[serde(rename = "chainId", default)]
    pub chain_id: Option<u64>,
    #[serde(default)]
    pub escrow: Option<String>,
    #[serde(default)]
    pub worker: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(rename = "artifactHash", default)]
    pub artifact_hash: Option<String>,
    #[serde(rename = "keyMaterial", default)]
    pub key_material: Option<String>,
    #[serde(rename = "keyScheme", default)]
    pub key_scheme: Option<u8>,
    #[serde(rename = "issuedAt", default)]
    pub issued_at: Option<String>,
    #[serde(rename = "workerSignature", default)]
    pub worker_signature: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SubmissionStruct {
    pub version: u8,
    pub task_id: String,
    pub chain_id: u64,
    pub escrow: String,
    pub worker: String,
    pub commit: String,
    pub repo_hash: String,
    pub path_hash: String,
    pub artifact_hash: String,
    pub key_fingerprint: String,
    pub key_scheme: u8,
    pub issued_at: String,
}

fn normalise_hex(value: &str) -> String {
    if value.starts_with("0x") {
        value.to_string()
    } else {
        format!("0x{value}")
    }
}

/// A commit that is not forty hex characters is not a commit: it becomes twenty
/// zero bytes rather than an invented pin.
fn commit_bytes(value: &str) -> [u8; 20] {
    let bare = value.trim_start_matches("0x").to_lowercase();
    let mut out = [0u8; 20];
    if bare.len() == 40 && bare.chars().all(|c| c.is_ascii_hexdigit()) {
        for (i, byte) in bytes_of_hex(&bare).into_iter().take(20).enumerate() {
            out[i] = byte;
        }
    }
    out
}

fn address_bytes(value: &str) -> [u8; 20] {
    let bare = value.trim_start_matches("0x").to_lowercase();
    let mut out = [0u8; 20];
    if bare.len() == 40 && bare.chars().all(|c| c.is_ascii_hexdigit()) {
        for (i, byte) in bytes_of_hex(&bare).into_iter().take(20).enumerate() {
            out[i] = byte;
        }
    }
    out
}

fn hash32(value: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    let bytes = bytes_of_hex(value);
    if bytes.len() == 32 {
        out.copy_from_slice(&bytes);
    }
    out
}

pub fn struct_of(input: &DeliverableInput) -> SubmissionStruct {
    let repo_url = input.repo_url.clone();
    let path = input.path.clone().unwrap_or_default();
    let commit = commit_bytes(&input.commit);
    let artifact_hash = match &input.artifact_hash {
        Some(v) if !v.is_empty() => normalise_hex(v),
        _ => hex_of(&[0u8; 32]),
    };
    let key_material = input.key_material.clone().unwrap_or_default();
    let key_fingerprint = if key_material.is_empty() {
        hex_of(&[0u8; 32])
    } else {
        hex_of(&sha256(&bytes_of_hex(&normalise_hex(&key_material))))
    };
    SubmissionStruct {
        version: ATTESTATION_VERSION,
        task_id: input.task_id.clone().unwrap_or_else(|| "0".into()),
        chain_id: input.chain_id.unwrap_or(0),
        escrow: input.escrow.clone().unwrap_or_else(|| ZERO_ADDRESS.to_string()).to_lowercase(),
        worker: input.worker.clone().unwrap_or_else(|| ZERO_ADDRESS.to_string()).to_lowercase(),
        commit: hex_of(&commit),
        repo_hash: hex_of(&keccak(repo_url.as_bytes())),
        path_hash: hex_of(&keccak(path.as_bytes())),
        artifact_hash,
        key_fingerprint,
        key_scheme: input.key_scheme.unwrap_or(0),
        issued_at: input.issued_at.clone().unwrap_or_else(|| "0".into()),
    }
}

/// The twelve words the hash is taken over, so a mismatch can be read rather
/// than guessed at.
pub fn abi_preimage(s: &SubmissionStruct) -> Vec<u8> {
    let mut buf: Vec<u8> = Vec::with_capacity(32 * 12);
    buf.extend_from_slice(&word(&[s.version]));
    buf.extend_from_slice(&word_from_u256_be(&s.task_id));
    buf.extend_from_slice(&word_from_u256_be(&s.chain_id.to_string()));
    buf.extend_from_slice(&word(&address_bytes(&s.escrow)));
    buf.extend_from_slice(&word(&address_bytes(&s.worker)));
    buf.extend_from_slice(&word_left(&bytes_of_hex(&s.commit)));
    buf.extend_from_slice(&word_left(&hash32(&s.repo_hash)));
    buf.extend_from_slice(&word_left(&hash32(&s.path_hash)));
    buf.extend_from_slice(&word_left(&hash32(&s.artifact_hash)));
    buf.extend_from_slice(&word_left(&hash32(&s.key_fingerprint)));
    buf.extend_from_slice(&word(&[s.key_scheme]));
    buf.extend_from_slice(&word_from_u256_be(&s.issued_at));
    buf
}

/// keccak256(abi.encode(struct)): twelve static words, in the escrow's order.
pub fn hash_struct(s: &SubmissionStruct) -> String {
    hex_of(&keccak(&abi_preimage(s)))
}

// ─── the string form ────────────────────────────────────────

/// `application/x-www-form-urlencoded`, which is what URLSearchParams writes:
/// alphanumerics and `*-._` stay, a space becomes `+`, everything else is
/// percent-encoded byte by byte.
fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || c == '*' || c == '-' || c == '.' || c == '_' {
            out.push(c);
        } else if c == ' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn url_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn params_of(query: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let key = url_decode(k);
        let value = url_decode(v);
        // URLSearchParams keeps the first value for a repeated key.
        if out.iter().any(|(existing, _)| existing == &key) {
            continue;
        }
        out.push((key, value));
    }
    out
}

fn get<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

pub fn encode(input: &DeliverableInput) -> String {
    let s = struct_of(input);
    let path = input.path.clone().unwrap_or_default();
    let key_material = normalise_hex(&input.key_material.clone().unwrap_or_default());
    let signature = normalise_hex(&input.worker_signature.clone().unwrap_or_default());
    let pairs: Vec<(&str, String)> = vec![
        ("v", s.version.to_string()),
        ("task", s.task_id.clone()),
        ("chain", s.chain_id.to_string()),
        ("escrow", s.escrow.clone()),
        ("worker", s.worker.clone()),
        ("url", input.repo_url.clone()),
        ("commit", s.commit.trim_start_matches("0x").to_string()),
        ("path", path),
        ("tree", s.artifact_hash.clone()),
        ("key", key_material),
        ("scheme", s.key_scheme.to_string()),
        ("issuedAt", s.issued_at.clone()),
        ("sig", signature),
    ];
    let query: Vec<String> = pairs.iter().map(|(k, v)| format!("{}={}", url_encode(k), url_encode(v))).collect();
    format!("{PREFIX}{}", query.join("&"))
}

/// A parsed attestation: the struct it carries, rebuilt the same way the engine
/// rebuilds it, plus the hash the escrow would store.
#[derive(Debug, Serialize)]
pub struct Attestation {
    pub repo_url: String,
    pub path: String,
    pub commit: String,
    pub attestation_hash: String,
    #[serde(skip_serializing)]
    pub key_material: String,
    #[serde(skip_serializing)]
    pub signature: String,
    #[serde(skip_serializing)]
    pub s: SubmissionStruct,
}

/// Everything a malformed record can fail on, named rather than nulled, so a
/// caller can say why a submission was refused.
pub fn decode(attestation: &str) -> Result<Attestation, &'static str> {
    let Some(query) = attestation.strip_prefix(PREFIX) else {
        return Err("not_a_covenant_attestation");
    };
    let params = params_of(query);
    let repo_url = get(&params, "url").unwrap_or("").to_string();
    if repo_url.is_empty() {
        return Err("no_repository_url");
    }
    let input = DeliverableInput {
        repo_url: repo_url.clone(),
        commit: get(&params, "commit").unwrap_or("").to_string(),
        task_id: Some(get(&params, "task").unwrap_or("0").to_string()),
        chain_id: get(&params, "chain").and_then(|v| v.parse().ok()).or(Some(0)),
        escrow: Some(get(&params, "escrow").unwrap_or(ZERO_ADDRESS).to_string()),
        worker: Some(get(&params, "worker").unwrap_or(ZERO_ADDRESS).to_string()),
        path: Some(get(&params, "path").unwrap_or("").to_string()),
        artifact_hash: Some(get(&params, "tree").unwrap_or(&hex_of(&[0u8; 32])).to_string()),
        key_material: get(&params, "key").map(|v| v.to_string()),
        key_scheme: get(&params, "scheme").and_then(|v| v.parse().ok()).or(Some(0)),
        issued_at: Some(get(&params, "issuedAt").unwrap_or("0").to_string()),
        worker_signature: get(&params, "sig").map(|v| v.to_string()),
    };
    let s = struct_of(&input);
    let hash = hash_struct(&s);
    Ok(Attestation {
        repo_url,
        path: input.path.clone().unwrap_or_default(),
        commit: get(&params, "commit").unwrap_or("").to_string(),
        attestation_hash: hash,
        key_material: normalise_hex(&input.key_material.clone().unwrap_or_default()),
        signature: normalise_hex(&input.worker_signature.clone().unwrap_or_default()),
        s,
    })
}

/// The bytes32 the escrow stores. A string that is not an attestation hashes as
/// itself, which is what the engine does: a caller that stored the wrong thing
/// gets a hash of the wrong thing rather than a silent zero.
pub fn deliverable_hash_of(attestation: &str) -> String {
    match decode(attestation) {
        Ok(a) => a.attestation_hash,
        Err(_) => hex_of(&keccak(attestation.as_bytes())),
    }
}

/// What a client is actually paying for: the repository and the pinned commit.
#[derive(Debug, Serialize)]
pub struct Deliverable {
    #[serde(rename = "repoUrl")]
    pub repo_url: String,
    pub commit: String,
}

pub fn decode_deliverable(attestation: &str) -> Result<Deliverable, &'static str> {
    let Some(query) = attestation.strip_prefix(PREFIX) else {
        return Err("not_a_covenant_attestation");
    };
    let params = params_of(query);
    let repo_url = get(&params, "url").unwrap_or("").to_string();
    if repo_url.is_empty() {
        return Err("no_repository_url");
    }
    // The raw field, not a normalised one: a record with no commit has to stay
    // recognisable as having no commit rather than becoming forty zeroes.
    Ok(Deliverable { repo_url, commit: get(&params, "commit").unwrap_or("").to_string() })
}

/// What the caller is verifying against: the task the escrow is paying for. A
/// verifier that accepts any attestation and scores whatever it points at is the
/// hole this module exists to close, so the expected task is checked, not assumed.
#[derive(Debug, Default, Deserialize)]
pub struct Expect {
    #[serde(rename = "taskId", default)]
    pub task_id: Option<String>,
    #[serde(rename = "chainId", default)]
    pub chain_id: Option<u64>,
    #[serde(default)]
    pub escrow: Option<String>,
}

/// The waiver. A caller that wants an unbound check has to say so in a way that
/// is awkward to type, because the default must be the safe one.
#[derive(Debug, Default, Deserialize)]
pub struct Waiver {
    #[serde(rename = "iUnderstandThisDoesNotBindToATask", default)]
    pub unbound: bool,
}

/// The git tree id of `commit:path`, as the record claims it.
fn tree_id_of(repo: &Path, commit: &str, path: &str) -> Result<String, String> {
    let spec = if path.is_empty() {
        format!("{commit}^{{tree}}")
    } else {
        format!("{commit}:{path}")
    };
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["rev-parse", &spec])
        .output()
        .map_err(|e| format!("tree_id_unverified: cannot run git ({e})"))?;
    if !out.status.success() {
        return Err(format!(
            "tree_id_unverified: {} is not in the repository ({})",
            spec,
            String::from_utf8_lossy(&out.stderr).trim().chars().take(120).collect::<String>()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// What the checks add up to.
///
/// `Err` from `verify` is a record that fails a check: something about the record
/// is wrong. This is the other answer - every check a keyless binary can make
/// passed, and the last one is a capability this binary does not carry. That is
/// not a fault in the record and it is not a pass, so it is named rather than
/// returned as an error: a caller reading an error cannot tell the two apart, and
/// retries or gives up where it should route to an engine that can do the work.
pub enum Outcome {
    /// Every check this binary can make passed.
    ///
    /// Nothing constructs this today: the last check is the one this binary
    /// cannot make, so a sound record comes back `NotJudged` until signer
    /// recovery lands. It is named now so the third answer has a shape then,
    /// and so a caller reads three answers rather than two.
    #[allow(dead_code)]
    Verified,
    /// Not judged. Carries the code a caller routes on, and the record's identity
    /// so the refusal document can name what it refused.
    NotJudged {
        code: &'static str,
        detail: String,
        task_id: String,
        worker: String,
        deliverable_hash: String,
    },
}

/// Every check a stranger can make without recovering a signature.
pub fn verify(attestation: &str, expect: &Expect, waiver: &Waiver, repo: Option<&Path>) -> Result<Outcome, String> {
    let a = decode(attestation).map_err(|e| e.to_string())?;
    // Fail closed. An attestation that is not bound to a task is exactly the hole
    // this module exists to close, so no expectation is a refusal, not a default.
    if expect.task_id.is_none() || expect.chain_id.is_none() || expect.escrow.is_none() {
        if !waiver.unbound {
            return Err(
                "expectation_required: pass the task, chain and escrow this attestation must name, or set iUnderstandThisDoesNotBindToATask"
                    .into(),
            );
        }
    }
    if let Some(task) = &expect.task_id {
        if &a.s.task_id != task {
            return Err(format!("the attestation names task {}, not {task}", a.s.task_id));
        }
    }
    if let Some(chain) = expect.chain_id {
        if a.s.chain_id != chain {
            return Err(format!("the attestation names chain {}, not {chain}", a.s.chain_id));
        }
    }
    if let Some(escrow) = &expect.escrow {
        if a.s.escrow != escrow.to_lowercase() {
            return Err(format!("the attestation names escrow {}, not {}", a.s.escrow, escrow.to_lowercase()));
        }
    }
    if a.s.version != ATTESTATION_VERSION {
        return Err(format!("attestation version {} is not {ATTESTATION_VERSION}", a.s.version));
    }
    if a.s.repo_hash != hex_of(&keccak(a.repo_url.as_bytes())) {
        return Err("the repository URL does not hash to the value the attestation carries".into());
    }
    if a.s.path_hash != hex_of(&keccak(a.path.as_bytes())) {
        return Err("the path does not hash to the value the attestation carries".into());
    }
    if a.key_material.is_empty() || a.key_material == "0x" {
        return Err("the attestation names no commit key".into());
    }
    if a.s.key_fingerprint != hex_of(&sha256(&bytes_of_hex(&a.key_material))) {
        return Err("the commit key does not match the fingerprint the attestation carries".into());
    }
    if a.s.artifact_hash == hex_of(&[0u8; 32]) {
        return Err("the attestation names no tree".into());
    }
    if a.signature.is_empty() || a.signature == "0x" {
        return Err("the attestation is not signed by the worker".into());
    }
    // The tree the record names has to be the tree of the commit it names. Without
    // this, a worker can attest commit A and hand over the tree id of commit B.
    let Some(repo) = repo else {
        return Err("tree_id_unverified: no repository was supplied, so the tree id could not be checked".into());
    };
    let tree_id = tree_id_of(repo, &a.s.commit.trim_start_matches("0x"), &a.path)?;
    let expected = hex_of(&keccak(tree_id.to_lowercase().as_bytes()));
    if expected != a.s.artifact_hash {
        return Err(format!(
            "tree_id_mismatch: {tree_id} names tree {expected}, but the record carries {}",
            a.s.artifact_hash
        ));
    }
    // Recovering the signer needs secp256k1, which this binary does not carry. The
    // record is sound as far as this binary can see, so this is "not judged" and
    // not a fault in it: a caller that needs the signer recovered routes to an
    // engine that can recover one, instead of retrying this one or giving up.
    Ok(Outcome::NotJudged {
        code: "signer_recovery_not_supported",
        detail: format!(
            "every field and the tree check out for task {}, but this binary cannot recover an ECDSA signer, so authorship is not judged here; the escrow recovers it on chain, in CovenantEscrow._validateAttestation",
            a.s.task_id
        ),
        task_id: a.s.task_id.clone(),
        worker: a.s.worker.clone(),
        deliverable_hash: a.attestation_hash.clone(),
    })
}

/// The `binding` mode: one JSON request on stdin, one JSON answer on stdout.
pub fn run(request: &Value) -> Value {
    let op = request.get("op").and_then(|v| v.as_str()).unwrap_or("");
    match op {
        "encode" => match serde_json::from_value::<DeliverableInput>(request.get("input").cloned().unwrap_or(Value::Null)) {
            Ok(input) => {
                let attestation = encode(&input);
                serde_json::json!({
                    "ok": true,
                    "attestation": attestation,
                    "hash": deliverable_hash_of(&attestation),
                })
            }
            Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
        },
        "decode" => {
            let attestation = request.get("attestation").and_then(|v| v.as_str()).unwrap_or("");
            match decode_deliverable(attestation) {
                Ok(d) => serde_json::json!({ "ok": true, "deliverable": d }),
                Err(code) => serde_json::json!({ "ok": false, "refusal": code }),
            }
        }
        "hash" => {
            let attestation = request.get("attestation").and_then(|v| v.as_str()).unwrap_or("");
            serde_json::json!({ "ok": true, "hash": deliverable_hash_of(attestation) })
        }
        "struct" => {
            let attestation = request.get("attestation").and_then(|v| v.as_str()).unwrap_or("");
            match decode(attestation) {
                Ok(a) => serde_json::json!({ "ok": true, "struct": a.s, "hash": a.attestation_hash }),
                Err(code) => serde_json::json!({ "ok": false, "refusal": code }),
            }
        }
        "abi" => {
            let attestation = request.get("attestation").and_then(|v| v.as_str()).unwrap_or("");
            match decode(attestation) {
                Ok(a) => serde_json::json!({ "ok": true, "abi": hex_of(&abi_preimage(&a.s)) }),
                Err(code) => serde_json::json!({ "ok": false, "refusal": code }),
            }
        }
        "verify" => {
            let attestation = request.get("attestation").and_then(|v| v.as_str()).unwrap_or("");
            let expect: Expect = serde_json::from_value(request.get("expect").cloned().unwrap_or(Value::Null)).unwrap_or_default();
            let waiver: Waiver = serde_json::from_value(request.get("waiver").cloned().unwrap_or(Value::Null)).unwrap_or_default();
            let repo = request.get("repoPath").and_then(|v| v.as_str()).map(Path::new);
            match verify(attestation, &expect, &waiver, repo) {
                Ok(Outcome::Verified) => serde_json::json!({ "ok": true }),
                // A refusal is a result document, not an error: band, score, gates
                // and the code a caller routes on, in the shape a scored refusal
                // returns. A binding request names no job and no policy, so both
                // are empty; the record's own hash is what the escrow stores, and
                // it is in the verdict.
                Ok(Outcome::NotJudged { code, detail, task_id, worker, deliverable_hash }) => {
                    crate::refusal_document("", "", &task_id, &worker, &deliverable_hash, code, &detail)
                }
                Err(e) => serde_json::json!({ "ok": false, "error": e }),
            }
        }
        _ => serde_json::json!({ "ok": false, "error": "unknown op: encode, decode, hash, struct, verify" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::INCONCLUSIVE_SCORE;

    fn git(repo: &Path, args: &[&str]) -> Result<String, String> {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    /// A record whose fields and tree check out is refused as "not judged", not
    /// reported as an error.
    ///
    /// The caller used to get `{"ok":false,"error":"signer_recovery_not_supported: ..."}`,
    /// which cannot be told apart from the verifier breaking: a caller reading it
    /// retries or gives up where it should route to an engine that can recover a
    /// signer. It now gets the document every other refusal returns - the band,
    /// the score, the empty gate list and the code in `refusals[]` - so the three
    /// answers (passed, not judged, this record is wrong) are told apart by shape.
    #[test]
    fn signer_recovery_is_a_refusal_document_not_an_error() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
        let head = match git(&root, &["rev-parse", "HEAD"]) {
            Ok(head) => head,
            Err(e) => {
                eprintln!("no git checkout here ({e}); the tree-id check needs one, so there is nothing to prove");
                return;
            }
        };
        let tree = git(&root, &["rev-parse", "HEAD^{tree}"]).expect("HEAD has a tree");
        let (task_id, chain_id, escrow) = ("42", 84532, "0x1111111111111111111111111111111111111111");
        let attestation = encode(&DeliverableInput {
            repo_url: "https://github.com/Varun-ai07/COVENANT".into(),
            commit: head,
            task_id: Some(task_id.into()),
            chain_id: Some(chain_id),
            escrow: Some(escrow.into()),
            worker: Some("0x2222222222222222222222222222222222222222".into()),
            path: Some(String::new()),
            artifact_hash: Some(hex_of(&keccak(tree.to_lowercase().as_bytes()))),
            key_material: Some("0x04deadbeef".into()),
            key_scheme: Some(2),
            issued_at: Some("1797784008".into()),
            worker_signature: Some("0x1234".into()),
        });
        let answer = run(&serde_json::json!({
            "op": "verify",
            "attestation": attestation,
            "expect": { "taskId": task_id, "chainId": chain_id, "escrow": escrow },
            "repoPath": root.to_string_lossy(),
        }));
        assert!(answer.get("error").is_none(), "a refusal is not an error: {answer}");
        assert!(
            answer.get("ok").is_none(),
            "the answer is the verdict document itself, not an envelope around one: {answer}"
        );
        assert_eq!(answer["band"], "inconclusive", "a capability this binary lacks is not judged: {answer}");
        assert_eq!(answer["verdict"]["score"], INCONCLUSIVE_SCORE);
        assert_eq!(answer["verdict"]["passed"], false, "an unjudged record must not carry a passing verdict");
        assert_eq!(answer["gates"].as_array().map(Vec::len), Some(0), "no gate was evaluated, so none may be reported");
        assert_eq!(
            answer["refusals"]
                .as_array()
                .map(|r| r.iter().map(|x| x["code"].as_str().unwrap_or("")).collect::<Vec<_>>()),
            Some(vec!["signer_recovery_not_supported"]),
            "the code is what a caller routes on, so it is the contract: {answer}"
        );
    }

    #[test]
    fn keccak_matches_the_known_vector() {
        assert_eq!(
            hex_of(&keccak(b"")),
            "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        );
    }

    #[test]
    fn url_encoding_matches_urlsearchparams() {
        assert_eq!(url_encode("https://github.com/a/b"), "https%3A%2F%2Fgithub.com%2Fa%2Fb");
        assert_eq!(url_encode("a b"), "a+b");
        assert_eq!(url_encode("a*-._b"), "a*-._b");
    }

    #[test]
    fn an_empty_record_still_encodes_and_hashes() {
        let input = DeliverableInput {
            repo_url: String::new(),
            commit: String::new(),
            task_id: None,
            chain_id: None,
            escrow: None,
            worker: None,
            path: None,
            artifact_hash: None,
            key_material: None,
            key_scheme: None,
            issued_at: None,
            worker_signature: None,
        };
        let s = struct_of(&input);
        assert_eq!(s.version, 1);
        assert_eq!(s.commit, hex_of(&[0u8; 20]));
        assert_eq!(hash_struct(&s).len(), 66);
    }
}
