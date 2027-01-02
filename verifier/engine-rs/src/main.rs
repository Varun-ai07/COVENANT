//! The COVENANT verifier.
//!
//! One binary, two ways to run it:
//!
//!   covenant-verifier score        a job document on stdin, a result document on stdout
//!   covenant-verifier conformance  one case from the conformance corpus, for parity
//!
//! It is keyless by construction: this crate has no wallet, no RPC client, no
//! keystore path, and no function that produces a signature. The verdict payload
//! it returns is unsigned. The party the escrow names signs it; if that party is
//! the MCP server, the server checks the payload against the job it submitted
//! before signing, and that check is the whole of the server's involvement in
//! scoring.
//!
//! Three invariants hold everywhere in this file, and they are the reason the
//! type system is shaped the way it is:
//!
//!   1. No type in this crate can carry a secret. `Job` and `Config` are the
//!      only inputs, and neither has a field for a key, a mnemonic or an RPC URL.
//!   2. A verdict is only produced for a tree this process hashed. `hash_tree`
//!      takes the tree it walked, never a hash someone else supplied.
//!   3. Anything the verifier declines to judge is a `Refusal` with a stable
//!      reason code. A refusal is a result, not an absence: a criterion or a
//!      guard that could not be checked is named, so it cannot pass silently.
//!
//! Status: the gates that need no sandbox are implemented, and the ones that run
//! worker code run it in a namespace; a host with no namespace refuses by name
//! rather than scoring. Parity with the TypeScript engine is measured rather than
//! asserted, and `conformance/parity.mjs` reports exactly which cases differ.

mod binding;
#[cfg(test)]
mod codes;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

// ─── the wire types ─────────────────────────────────────────

/// The protocol this binary reads, and the only one it reads.
///
/// A job document carries the protocol it was written for. A document that parses and
/// declares another one is refused by name rather than returned as an error, because
/// the two answers are different: an error says the document is wrong, and a refusal
/// says this binary cannot judge it and a caller should route to one that can. The
/// refusal is only promised for a document that parsed under this version's schema -
/// if a later protocol changes a field, the parse fails first and the caller gets the
/// error, which is the honest answer because the fields cannot be read to name a
/// protocol at all.
const PROTOCOL: u32 = 1;

/// What the caller asks for. There is deliberately no field here that can set,
/// weight or exclude a finding, and none that carries a secret.
#[derive(Debug, Deserialize)]
struct Job {
    job_id: String,
    protocol: u32,
    task: TaskFacts,
    submission: Submission,
    #[serde(default)]
    brief: Option<Brief>,
    #[serde(default)]
    depth: Depth,
    policy: String,
    #[serde(default)]
    limits: Limits,
    /// Conformance only: score this already-materialised tree instead of cloning.
    #[serde(default)]
    tree: Option<PathBuf>,
    /// Whether the run may install dependencies. The conformance corpus records
    /// its cases with installation off, because a case about a refusal must not
    /// depend on the network.
    #[serde(default = "default_install")]
    install: bool,
}

#[derive(Debug, Deserialize)]
struct TaskFacts {
    id: String,
    chain_id: u64,
    escrow: String,
    client: String,
    worker: String,
    meta_hash: String,
    deliverable_hash: String,
}

#[derive(Debug, Deserialize)]
struct Submission {
    repo_url: String,
    commit: String,
}

#[derive(Debug, Deserialize)]
struct Brief {
    uri: String,
    doc_hash: String,
}

#[derive(Debug, Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Depth {
    Quick,
    #[default]
    Standard,
    Deep,
}

#[derive(Debug, Deserialize)]
struct Limits {
    #[serde(default = "default_wall_ms")]
    wall_ms: u64,
}

fn default_install() -> bool {
    true
}

fn default_wall_ms() -> u64 {
    30 * 60 * 1000
}

impl Default for Limits {
    fn default() -> Self {
        Limits { wall_ms: default_wall_ms() }
    }
}

/// The unsigned verdict. Field names and order mirror the escrow's EIP-712
/// type, so a signer can take this struct and nothing else.
#[derive(Debug, Serialize)]
struct Verdict {
    task_id: String,
    worker: String,
    deliverable_hash: String,
    score: u16,
    nonce: u64,
    issued_at: u64,
    passed: bool,
}

#[derive(Debug, Serialize)]
struct Result_ {
    job_id: String,
    engine: EngineInfo,
    verdict: Verdict,
    band: Band,
    gates: Vec<Gate>,
    signals: Vec<Signal>,
    refusals: Vec<Refusal>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    notices: Vec<Notice>,
    #[serde(default)]
    commands: Vec<CommandRecord>,
    metrics: BTreeMap<String, serde_json::Value>,
    evidence: Evidence,
}

#[derive(Debug, Serialize)]
struct EngineInfo {
    version: String,
    policy: String,
    manifest_hash: String,
}

#[derive(Debug, Serialize)]
struct Gate {
    id: &'static str,
    passed: bool,
    /// False when a clause this gate is made of could not be evaluated at all, as
    /// opposed to being evaluated and failed. The engine then refuses to call the
    /// run a pass without discarding the gates it did read. Omitted from JSON when
    /// every clause was read.
    ///
    /// The predicate is `is_true`, not `Not::not`: `skip_serializing_if` skips when
    /// the predicate returns true, so `Not::not` skipped the field exactly when it
    /// was FALSE and emitted `evaluated: true` on every gate that was read. A
    /// consumer routing on `evaluated === false` then saw a plain failed gate.
    #[serde(skip_serializing_if = "is_true")]
    evaluated: bool,
    weight: u8,
    detail: String,
}

/// The serde predicate for a field that is omitted only when it is true.
fn is_true(value: &bool) -> bool {
    *value
}

#[derive(Debug, Serialize)]
struct Signal {
    id: &'static str,
    points: f64,
    max: f64,
}

/// Something the verifier declined to judge, with the code the conformance
/// harness asserts on. The codes are the contract, not the prose.
#[derive(Debug, Serialize, Clone)]
struct Refusal {
    code: &'static str,
    detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<u64>,
}

/// Something the run could not do, or did under a limitation, that is not a refusal.
///
/// A refusal says the verifier declined to judge. A notice says it judged, under a
/// condition the reader has to know about - it ran the host's toolchain instead of an
/// owned one, or it could not create an install namespace on this host. Both used to
/// be pushed onto `refusals`, which made every honest row look refused and left no
/// way to say that a particular row was. They are reported in `notices` instead, so a
/// reader can tell "this tree was not scored" from "this tree was scored on a limited
/// host".
#[derive(Debug, Serialize)]
struct Notice {
    code: &'static str,
    detail: String,
}

/// One command the verifier ran, with what it printed. A finding that cannot
/// show the output it came from is an opinion.
#[derive(Debug, Serialize, Clone)]
struct CommandRecord {
    kind: &'static str,
    cmd: String,
    exit: Option<i32>,
    output: String,
}

#[derive(Debug, Serialize)]
struct Evidence {
    /// SHA-256 over the tree: every path and the SHA-256 of its bytes, in order.
    tree_hash: String,
    /// SHA-256 over this result document without the evidence field.
    digest: String,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Band {
    Fail,
    Inconclusive,
    Pass,
}

// ─── policy ─────────────────────────────────────────────────

const ENGINE_VERSION: &str = "covenant-verifier-rs/0.1.1";
const FAIL_BAND_MAX: u16 = 39;
const INCONCLUSIVE_SCORE: u16 = 45;
const PASS_BAND_MIN: u16 = 80;
const VERDICT_THRESHOLD: u16 = 70;

/// Gate credit in the fail band. These must sum to at most `FAIL_BAND_MAX`, or a
/// gate-passing junk repository could climb out of the fail band on structure
/// alone. The harness mutation for G19 removes the clamp; this is the clamp.
const GATE_WEIGHTS: &[(&str, u8)] = &[
    ("build", 12),
    ("tests_execute", 12),
    ("assertions", 6),
    ("code_substance", 5),
    ("test_substance", 4),
];

fn weight(id: &str) -> u8 {
    GATE_WEIGHTS.iter().find(|(g, _)| *g == id).map(|(_, w)| *w).unwrap_or(0)
}

// ─── main ───────────────────────────────────────────────────

/// The verifier is a subreaper: anything a sandbox leaves behind reparents to us
/// rather than to whatever PID 1 the container happens to have, so we can reap
/// it. Without this, one zombie and one user namespace leak per sandboxed run.
fn become_subreaper() {
    const PR_SET_CHILD_SUBREAPER: libc::c_int = 36;
    unsafe {
        libc::prctl(
            PR_SET_CHILD_SUBREAPER,
            1 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        );
    }
}

/// Reap until nothing is left, giving late arrivals a bounded grace period.
fn drain_orphans(grace_ms: u64) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(grace_ms);
    loop {
        let mut status: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid > 0 {
            continue;
        }
        if std::time::Instant::now() > deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}

/// Reap anything reparented to us. Only called when none of our own children is
/// outstanding: waitpid(-1) would otherwise collect a child we are about to wait
/// for ourselves.
fn reap_orphans() {
    loop {
        let mut status: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid <= 0 {
            break;
        }
    }
}

/// Where the shared dependency caches live.
///
/// Overridable so a harness can give each run, and each side of a run, its own root: cold is
/// then a property of the root having just been created rather than of a delete having
/// worked. Read at call time, not cached, because the harness sets it per side.
fn cache_root() -> std::path::PathBuf {
    match std::env::var_os("COVENANT_CACHE_ROOT") {
        Some(v) if !v.is_empty() => std::path::PathBuf::from(v),
        _ => std::env::temp_dir().join("covenant-verify-cache"),
    }
}

fn main() -> ExitCode {
    become_subreaper();
    let code = run();
    // A sandbox's namespace init can outlive the run that started it by a few
    // milliseconds. Give the reaper a moment before the process goes, or the
    // last few of a batch are left behind.
    drain_orphans(200);
    code
}

fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("score") => match read_job() {
            // A parsed document that declares another protocol is a refusal, not an
            // error: this binary cannot judge it, and the caller's answer is to route
            // to one that can rather than to fix a document that is not wrong. The
            // protocol is read before anything else in the document is trusted.
            Ok(job) if job.protocol != PROTOCOL => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&protocol_refusal(&job)).unwrap_or_default()
                );
                ExitCode::SUCCESS
            }
            Ok(job) => match score(&job) {
                Ok(result) => {
                    println!("{}", serde_json::to_string_pretty(&result).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", e);
                    ExitCode::from(2)
                }
            },
            Err(e) => {
                eprintln!("job rejected: {}", e);
                ExitCode::from(2)
            }
        },
        Some("conformance") => conformance(&args[1..]),
        Some("binding") => {
            // One JSON request on stdin, one JSON answer on stdout: the same shape
            // as a score job, so a caller does not learn two protocols.
            let mut buf = String::new();
            if std::io::stdin().read_to_string(&mut buf).is_err() {
                eprintln!("cannot read a binding request");
                return ExitCode::from(2);
            }
            match serde_json::from_str::<serde_json::Value>(&buf) {
                Ok(request) => {
                    println!("{}", serde_json::to_string_pretty(&binding::run(&request)).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("invalid binding request: {e}");
                    ExitCode::from(2)
                }
            }
        }
        Some("--version") | Some("-V") => {
            println!("{}", ENGINE_VERSION);
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("usage: covenant-verifier score < job.json | covenant-verifier conformance --case <id> --tree <dir> --out <file> [--brief <uri> [--brief-hash <sha256>]] [--depth quick|standard|deep] [--install]");
            ExitCode::from(2)
        }
    }
}

fn read_job() -> Result<Job, String> {
    let mut buf = String::new();
    std::io::stdin().read_to_string(&mut buf).map_err(|e| e.to_string())?;
    let job: Job = serde_json::from_str(&buf).map_err(|e| format!("invalid job document: {e}"))?;
    // A job that cannot be scored honestly is refused before anything runs.
    if job.tree.is_none() && (job.submission.repo_url.is_empty() || job.submission.commit.is_empty()) {
        return Err("a job needs a repo_url and a pinned commit, or a tree for conformance".into());
    }
    Ok(job)
}

/// The conformance entry point: one case, one result document, no chain, no key.
/// The harness compares the result against `golden.json`.
fn conformance(args: &[String]) -> ExitCode {
    let flag = |name: &str| -> Option<String> {
        args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
    };
    let (case, tree, out) = match (flag("--case"), flag("--tree"), flag("--out")) {
        (Some(c), Some(t), Some(o)) => (c, PathBuf::from(t), PathBuf::from(o)),
        _ => {
            eprintln!("conformance needs --case <id> --tree <dir> --out <file>");
            return ExitCode::from(2);
        }
    };
    // The corpus materialises trees, not job documents, so this is the only way
    // to hand the binary a job that carries a brief - and a refusal nobody can
    // construct is a refusal nobody can test. A hash is part of a brief rather
    // than a brief, so asking for one without the other is a usage error.
    let brief = match (flag("--brief"), flag("--brief-hash")) {
        (Some(uri), hash) => Some(Brief { uri, doc_hash: hash.unwrap_or_default() }),
        (None, Some(_)) => {
            eprintln!("--brief-hash needs --brief <uri>: a hash is part of a brief, not a brief");
            return ExitCode::from(2);
        }
        (None, None) => None,
    };
    let job = Job {
        job_id: format!("conformance:{case}"),
        protocol: 1,
        task: TaskFacts {
            id: case.clone(),
            chain_id: 84532,
            escrow: "0x0000000000000000000000000000000000000000".into(),
            client: "0x0000000000000000000000000000000000000000".into(),
            worker: "0x0000000000000000000000000000000000000000".into(),
            meta_hash: String::new(),
            deliverable_hash: String::new(),
        },
        submission: Submission { repo_url: format!("case:{case}"), commit: String::new() },
        brief,
        depth: match flag("--depth").as_deref() {
            Some("quick") => Depth::Quick,
            Some("deep") => Depth::Deep,
            _ => Depth::Standard,
        },
        policy: "covenant-default".into(),
        limits: Limits::default(),
        tree: Some(tree),
        install: args.iter().any(|a| a == "--install"),
    };
    match score(&job) {
        Ok(result) => match serde_json::to_string_pretty(&result) {
            Ok(text) => match fs::write(&out, text) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("cannot write {}: {e}", out.display());
                    ExitCode::from(2)
                }
            },
            Err(e) => {
                eprintln!("cannot serialise result: {e}");
                ExitCode::from(2)
            }
        },
        Err(e) => {
            eprintln!("{}", e);
            ExitCode::from(2)
        }
    }
}

// ─── scoring ────────────────────────────────────────────────

fn score(job: &Job) -> Result<Result_, String> {
    // The re-probe's answer belongs to this scoring run: asked when a step fails with
    // bwrap's own words, and kept only while it is fresh (SANDBOX_REPROBE_MAX_AGE_MS).
    SANDBOX_REPROBE.store(-1, std::sync::atomic::Ordering::SeqCst);
    SANDBOX_REPROBE_AT.store(0, std::sync::atomic::Ordering::SeqCst);
    // A brief is a job this engine cannot judge, and it says so before it reads
    // anything. The criteria matcher is the TypeScript engine's
    // (mcp/src/lib/brief-criteria.ts, wired into its verify.ts); porting it half
    // way would refuse honest work over a criterion that failed to parse, which
    // is a worse failure than declining to judge. So a job that carries one is
    // refused by name: 45/inconclusive, no gates, so a caller can tell "not
    // judged, because this engine cannot read a brief" from "judged and
    // passed". Until this check existed the field was deserialised and never
    // read, so a brief passed through here as a pass with the criteria gate
    // silently absent, which is the one claim this verifier makes loudest.
    if let Some(brief) = &job.brief {
        return Ok(inconclusive(
            job,
            Path::new("."),
            "brief_not_supported",
            &format!(
                "this job carries a brief ({}), and this engine has no criteria matcher, so it cannot judge the deliverable against what was asked for; it is not scored rather than scored with the brief ignored. The TypeScript engine judges briefs, and a caller that wants this job judged routes there.",
                brief.uri
            ),
        ));
    }

    // A job without a tree is a job to fetch. The deliverable is a repository at
    // a commit, and putting it on disk is the verifier's job, not the caller's.
    let mut fetched: Option<CloneGuard> = None;
    let tree = match &job.tree {
        Some(t) => t.clone(),
        None => {
            let commit = Some(job.submission.commit.as_str()).filter(|c| !c.is_empty());
            match clone_repo(&job.submission.repo_url, commit) {
                Ok(guard) => {
                    let dir = guard.dir.clone();
                    fetched = Some(guard);
                    dir
                }
                Err(e) => {
                    let (code, detail) = match e.split_once(':') {
                        Some((c, d)) => (c.trim().to_string(), d.trim().to_string()),
                        None => ("repo_unreachable".to_string(), e.clone()),
                    };
                    let code: &'static str = match code.as_str() {
                        "repo_url_invalid" => "repo_url_invalid",
                        "commit_invalid" => "commit_invalid",
                        "commit_not_found" => "commit_not_found",
                        _ => "repo_unreachable",
                    };
                    return Ok(inconclusive(job, Path::new("."), code, &detail));
                }
            }
        }
    };
    if !tree.is_dir() {
        return Err(format!("not a directory: {}", tree.display()));
    }
    let _ = &fetched;
    // Quick depth proves nothing, and the engine records that as undetermined
    // rather than as a failure of the deliverable: nothing ran, so nothing is
    // the worker's fault. The gates are the engine's, in the engine's order.
    let resolved = resolved_commit(&tree);
    if job.depth == Depth::Quick {
        let gates = ["build", "tests_execute", "assertions"]
            .iter()
            .map(|id| Gate { evaluated: true, id, passed: false, weight: weight(id), detail: "not run at quick depth".into() })
            .collect();
        let mut metrics = BTreeMap::new();
        if let Some(commit) = &resolved {
            metrics.insert("resolved_commit".into(), commit.clone().into());
        }
        return Ok(finish(
            job,
            &tree,
            &hash_tree(&tree, &walk(&tree)),
            Band::Inconclusive,
            INCONCLUSIVE_SCORE,
            gates,
            Vec::new(),
            vec![Refusal {
                code: "no_execution_quick",
                detail: "quick depth runs no build and no tests, so nothing here proves the deliverable works".into(),
                path: None,
                line: None,
            }],
            Vec::new(),
            metrics,
        ));
    }

    let files = walk(&tree);
    let tree_hash = hash_tree(&tree, &files);
    let mut refusals = Vec::new();
    let mut notices: Vec<Notice> = Vec::new();
    let mut gates = Vec::new();

    // No sandbox, no score: without a namespace the deliverable would run with
    // the verifier's environment, filesystem and network.
    if !sandbox_available() {
        return Ok(inconclusive_with(
            job,
            &tree,
            &tree_hash,
            "sandbox",
            "bubblewrap is not available on this host, so nothing was executed",
            vec![Gate { evaluated: true, id: "sandbox", passed: false, weight: 0, detail: "bwrap probe failed".into() }],
        ));
    }
    let mut metrics: BTreeMap<String, serde_json::Value> = BTreeMap::new();
    metrics.insert("files".into(), files.len().into());
    if let Some(commit) = &resolved {
        // The commit the run actually scored, not the one it was asked for: a
        // branch tip moves, and a verifier that reports the request rather than
        // the result cannot be checked later.
        metrics.insert("resolved_commit".into(), commit.clone().into());
    }

    // The tree may not ship a prebuilt artefact or a fake toolchain.
    if let Some(shipped) = committed_vendored_dirs(&tree, &files) {
        return Ok(inconclusive_with(
            job,
            &tree,
            &tree_hash,
            "vendored_tree",
            &format!("the tree ships {}", shipped.join(", ")),
            vec![Gate { evaluated: true, id: "tree", passed: false, weight: 0, detail: format!("ships {}", shipped.join(", ")) }],
        ));
    }

    // The tree may not supply its own test runner.
    if let Some((name, spec)) = vendored_runner(&tree) {
        return Ok(inconclusive_with(
            job,
            &tree,
            &tree_hash,
            "vendored_runner",
            &format!("the tree resolves {name} from {spec}"),
            vec![Gate { evaluated: true, id: "runner", passed: false, weight: 0, detail: format!("{name} from {spec}") }],
        ));
    }

    let secret_file_list = secret_files(&tree);
    let secrets = scan_secrets(&tree, &secret_file_list);
    // A hardcoded development default is reported, not failed: the tool that ships it
    // publishes it, so the tree is not leaking a secret, and the row says plainly that
    // the tree does this. Adding a value to the shared list only ever downgrades a
    // finding to this notice - it never makes anything invisible.
    for (_value, path, publisher, files_with_it) in published_dev_keys_in(&tree, &secret_file_list) {
        notices.push(Notice {
            code: "published_development_key",
            detail: format!(
                "the tree hardcodes a development key that {publisher} publishes as a default, first at {path}{}; it is not a live credential and does not fail the tree, but a reader should know it is there",
                if files_with_it > 1 { format!(" and {} other file(s)", files_with_it - 1) } else { String::new() }
            ),
        });
    }
    metrics.insert("secrets".into(), secrets.len().into());

    // ── execution: install, build, test ───────────────────────
    let plan = detect_plan(&tree, &files, job.install);
    // The family this plan chose, on the row. The engine records the same key, so a row read
    // from either side says what that side's plan thought the tree was; a disagreement between
    // the two plans is then visible in the row rather than inferred from a gate's wording.
    metrics.insert("plan_family".into(), plan.family.name().into());
    metrics.insert("ecosystem".into(), plan.ecosystem.into());
    if let Some(ecosystem) = &plan.missing_toolchain {
        return Ok(inconclusive(
            job,
            &tree,
            "ecosystem_toolchain_missing",
            &format!(
                "this tree is {ecosystem}, but no {ecosystem} toolchain is installed on this host, so it cannot be built or tested here; it is not scored rather than failed"
            ),
        ));
    }
    if plan.fetch_command.is_some() {
        // The tree's cargo config names a program cargo would run during the fetch,
        // which is the only step with the network. Refused by name, before anything
        // runs: the tree does not get to execute code of its own choosing with the
        // network up just by being scored.
        return Ok(inconclusive(
            job,
            &tree,
            "tree_command_during_fetch",
            &plan
                .dependencies_unavailable
                .clone()
                .unwrap_or_else(|| "the tree's cargo config names a program cargo would run during the fetch".into()),
        ));
    }
    if let Some(old) = &plan.toolchain_too_old {
        // The toolchain is here and the tree's own manifest says it is not enough,
        // and this run cannot fetch a newer one. Naming both versions is the whole
        // point: a reader has to be able to check the comparison rather than trust it.
        return Ok(inconclusive(
            job,
            &tree,
            "ecosystem_toolchain_too_old",
            &format!(
                "this tree declares {} as its minimum, and the go toolchain on this host is {}, so it cannot be built here: no step that could fetch a newer toolchain has the network; it is not scored rather than failed",
                old.required, old.found
            ),
        ));
    }
    if let Some(reason) = &plan.dependencies_unavailable {
        // The plan is real and the toolchain is here; what is missing is the
        // network this run does not have. A build that could not be attempted is
        // not a build that failed.
        return Ok(inconclusive(
            job,
            &tree,
            "dependencies_unavailable",
            &format!("this tree cannot be built or tested in this run: {reason}; it is not scored rather than failed"),
        ));
    }
    if let Some(ecosystem) = &plan.unsupported {
        // Say so, and do not score it: a fail band here would be this verifier's
        // gap blamed on the worker.
        return Ok(inconclusive(
            job,
            &tree,
            "ecosystem_not_supported",
            &format!(
                "this verifier has no build or test plan for {ecosystem}, so it cannot judge this tree; it is not scored rather than failed"
            ),
        ));
    }

    // An environment the verifier could not reproduce is not the worker's
    // failure: the run is undetermined, whatever the gates say.
    // The temp root holds every evidence directory, sandbox home and cache this run uses.
    // A host that cannot write it can run nothing here, so the row says that rather than
    // the tree's tests failing. This is the condition the evidence paths would raise at
    // their own three sites as a job error; caught once, before anything is created, it is
    // a band with a sentence, which is what every other host condition in this branch is.
    if let Err(said) = probe_temp_root() {
        let mut host_metrics: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        host_metrics.insert("environment_error".into(), said.clone().into());
        return Ok(inconclusive_with_metrics(job, &tree, "sandbox_home_unavailable", &said, host_metrics));
    }

    // The venv item's first commit is the measurement, not the fix: what the python plan
    // computed, whether it is on disk at the moment the bind list is assembled, and the bind
    // list itself. The defect this exists to explain is a bind that names a path the sandbox
    // cannot find, and that is not diagnosable from the row without these three facts.
    {
        let mut binds: Vec<String> = Vec::new();
        for step in plan.install.iter().chain(plan.build.iter()).chain(plan.test.iter()) {
            for b in step.binds.iter().chain(step.ro_binds.iter()) {
                let text = b.to_string_lossy().to_string();
                if !binds.contains(&text) {
                    binds.push(text);
                }
            }
        }
        let venv: Vec<String> = binds.iter().filter(|b| b.contains("covenant-venv-")).cloned().collect();
        if !binds.is_empty() {
            metrics.insert("python_binds".into(), binds.join(",").into());
        }
        metrics.insert("python_venv_binds".into(), venv.join(",").into());
        let exists = venv.iter().any(|b| Path::new(b).exists());
        metrics.insert("python_venv_exists_at_plan".into(), exists.into());
        metrics.insert("python_install_steps".into(), plan.install.len().into());
    }

    let mut environment_error: Option<String> = None;
    // A mount this run needs and the host does not have. Collected rather than
    // ignored: the alternative was bwrap aborting with "Can't find source path",
    // which every gate then read as a project that does not build.
    let mut missing_mounts: Vec<String> = Vec::new();
    if let Some(spec) = &plan.rejected_spec {
        environment_error = Some(format!(
            "dependency spec `{spec}` is not a bare package name - it is a path, a VCS URL or a direct archive reference, any of which would run the tree's own code on the way to building it - so it was not installed; the run cannot prove the suite"
        ));
        // Filed as a refusal and not only as a sentence. The run declined because of what
        // the tree declared, which is a fact about the tree; held only in the inconclusive
        // reason it never reached the compared row, so a reader of this document could not
        // see why the run stopped. The engine files the same code for the same condition.
        refusals.push(Refusal {
            code: "dependency_spec_rejected",
            detail: environment_error.clone().unwrap_or_default(),
            path: None,
            line: None,
        });
    }
    let mut records: Vec<CommandRecord> = Vec::new();
    let mut install_steps = 0;
    // The attempt fact, and it is its own number: a step the host refused a namespace and a
    // step that exited non-zero both leave `install_steps` short, so a count of successes
    // cannot say whether the install was attempted at all. That is the ambiguity the
    // install-namespace notice was reading as "nothing was installed".
    let mut install_attempted = 0usize;
    let mut namespace_refused = false;
    // What was planned, so `install_steps` can be read as k of n: the loop stops on a host
    // condition, and a bare count of successes cannot say whether one of three ran or all
    // three did.
    let install_planned = plan.install.len();
    let mut installs_truncated: Option<String> = None;
    for install in &plan.install {
        let run = run_step(install, &tree, 240_000);
        // Counted before the outcome is read: this is "the step was invoked".
        install_attempted += 1;
        missing_mounts.extend(run.missing_binds.iter().cloned());
        if run.home_failure.is_some() {
            // Recorded before the break: a step that stopped the loop is still a step that
            // was attempted, and a row whose commands[] omits it leaves the sentence in
            // metrics as the only trace of what happened.
            records.push(record("install", &install.label(), &run));
            note_home_failure(&run, &mut environment_error, &mut refusals);
            installs_truncated = Some(install.label());
            break;
        }
        records.push(record("install", &install.label(), &run));
        if !run.namespaced {
            namespace_refused = true;
            environment_error = Some(
                "dependency install cannot run without the install namespace (bubblewrap is unavailable)".into(),
            );
            refusals.push(Refusal {
                code: "install_namespace_required",
                detail: environment_error.clone().unwrap_or_default(),
                path: None,
                line: None,
            });
            installs_truncated = Some(install.label());
            break;
        }
        if !run.ok {
            if install.optional {
                // An install script that failed offline is not the worker's fault
                // for scoring; the dependencies are installed and build/test decide.
                continue;
            }
            if environment_error.is_none() {
                let said = format!("dependency install failed ({} exit {})", install.label(), run.exit.unwrap_or(-1));
                environment_error = Some(said.clone());
                refusals.push(Refusal { code: "dependency_install_failed", detail: said, path: None, line: None });
            }
            installs_truncated = Some(install.label());
            break;
        }
        install_steps += 1;
    }
    metrics.insert("install_steps".into(), install_steps.into());
    metrics.insert("install_attempted".into(), install_attempted.into());
    metrics.insert("install_planned".into(), install_planned.into());
    if let Some(label) = &installs_truncated {
        // The gates after this point ran against a plan whose dependencies were not all
        // installed, so a build or test failure is not the tree's until someone reads
        // this marker.
        metrics.insert("install_truncated".into(), label.clone().into());
        metrics.insert(
            "install_steps_detail".into(),
            format!("{install_steps} of {install_planned} installed, stopped at `{label}`").into(),
        );
    }

    let mut executed: usize = 0;
    let mut failed_tests: usize = 0;

    // ── the build, and the proof that it built something ─────
    let mut build_gate = Gate {
        evaluated: true,
        id: "build",
        passed: false,
        weight: weight("build"),
        detail: "no build step and no compile step found".into(),
    };
    let mut go_unbuilt: Option<String> = None;
    // The build's output, kept for the diagnostic decided after the gate's verdict is
    // final: the gate can fail on a build that exited 0, and that failure still has to say
    // what the output was evidence of.
    let mut build_output_seen = String::new();
    // The build's exit status, for the one case the output cannot express on its own: a
    // shell reports a missing command as 127, and the command it names is the evidence.
    let mut build_exit: Option<i32> = None;
    if let Some(build) = &plan.build {
        let before = snapshot(&tree);
        let run = run_step(build, &tree, 180_000);
        missing_mounts.extend(run.missing_binds.iter().cloned());
        note_home_failure(&run, &mut environment_error, &mut refusals);
        records.push(record("build", &build.label(), &run));
        // What a failed build's output is evidence of. A crate that does not compile
        // and a build that died on a read-only CARGO_HOME produce the same gates, so
        // the row has to say which happened. A build that passed carries none.
        let build_output = format!("{}{}", run.stdout, run.stderr);
        build_output_seen = build_output.clone();
        build_exit = run.exit;

        if run.sandbox_failed || run.home_failure.is_some() {
            // The host could not start the sandbox, so this build did not run. The gate says
            // that rather than failing it - the engine leaves the same gate evaluated:false with
            // the same sentence - and nothing below classifies output, because there is none:
            // "-> exit N" would describe a process that never started.
            build_gate.evaluated = false;
            build_gate.passed = false;
            build_gate.detail = "the sandbox could not start on this host, so the build did not run".into();
        } else if run.output_limit {
            build_gate.detail = format!("{} -> output limit exceeded", build.label());
        } else if !run.ok {
            // A go build that fails is a package that did not compile, and the
            // package and the diagnostic are in the output: attributing it to the
            // build gate by name is the difference between "did not build" and
            // "exited 1", and it does not depend on the suite running at all.
            let named = if plan.ecosystem == "go" {
                go_build_failure(&format!("{}{}", run.stdout, run.stderr))
            } else {
                None
            };
            if let Some((package, diagnostic)) = named {
                go_unbuilt = Some(package.clone());
                build_gate.detail = format!("{package} did not build: {diagnostic}");
            } else {
                // A build that failed without a nameable package still said
                // something, and dropping it is how go-gin read "go build ./... ->
                // exit 1" with nothing beside it: a step that fails silently is a
                // row nobody can diagnose, and the same defect as a reporter that
                // counts zero and a venv that swallows its failure. Quote the tail.
                let said = format!("{}{}", run.stdout, run.stderr);
                let lines: Vec<&str> = said.lines().filter(|l| !l.trim().is_empty()).collect();
                let from = lines.len().saturating_sub(6);
                let quoted: String = lines[from..].join(" | ").chars().take(400).collect();
                build_gate.detail = if quoted.is_empty() {
                    format!(
                        "{} -> exit {}, and it printed nothing at all: the step died before it could say why",
                        build.label(),
                        run.exit.unwrap_or(-1)
                    )
                } else {
                    format!("{} -> exit {}: {}", build.label(), run.exit.unwrap_or(-1), quoted)
                };
            }
        } else {
            // An exit code proves a process ran, not that anything was built. A
            // build counts when it produced something a compiler makes, or when
            // the verifier compiled the sources itself.
            let artefacts = new_artefacts(&tree, &before);
            let trivial = plan.build_script.as_ref().map(|d| is_trivial_build(d)).unwrap_or(false);
            let (compiled, compile_error, compile_home) = compile_sources(&tree, &files, &plan);
            note_host_failure(compile_home.as_ref(), &mut environment_error, &mut refusals);
            let proven = compiled == Some(true) || (compiled.is_none() && !artefacts.is_empty());
            if trivial {
                build_gate.detail = format!("{} exited 0 but its script only prints text or stamps a file", build.label());
            } else if !proven {
                build_gate.detail = format!(
                    "{} exited 0 without an artefact a compiler makes, and the verifier's own compile of the sources did not succeed{}",
                    build.label(),
                    if compile_error.trim().is_empty() {
                        String::new()
                    } else {
                        format!(": {}", compile_error.trim().chars().take(200).collect::<String>())
                    }
                );
            } else {
                build_gate.passed = true;
                build_gate.detail = format!("{} -> exit 0", build.label());
            }
        }
    }
    // What the build gate's evidence was, decided from the gate rather than from the
    // command's exit status. A no-op build exits 0 and fails the gate, and keying this on
    // the exit status recorded it as a pass: "none" beside a failed build gate, which is
    // the one value this type exists to make unspellable. A pass says "none" because
    // there is nothing to classify; a failure always carries what it was.
    // Only a gate that was read carries a diagnostic: a build that did not run has no output to
    // classify, and "environment" beside an unevaluated gate would read as a fact about the tree.
    if build_gate.evaluated {
        let outcome = if build_gate.passed {
            BuildOutcome::Passed
        } else {
            BuildOutcome::Failed(build_diagnostic(&build_output_seen))
        };
        metrics.insert("build_diagnostic".into(), outcome.as_str().into());
    }
    let build_passed = build_gate.passed;
    gates.push(build_gate);

    // A build that fails on a module the tree declares, on a run that did not install,
    // is this run's limitation and not the tree's defect: the dependency exists in the
    // manifest and was not fetched. It reads as the refusal the toolchain case already
    // reads as, naming the module and the manifest, so a reader can tell "cannot build"
    // from "cannot build without its dependencies".
    //
    // The other half is the control: a module the manifest does not declare stays a
    // build failure, because a tree that imports something it never declared is broken.
    // Without that half this rule would excuse any build failure that mentions a module.
    // The flag decides, not the number of install steps that ran: a tree with nothing to
    // install plans no step, and reading that as "this run did not install" would refuse a
    // tree that was allowed to install everything it declared.
    // What this run knows about the tree's dependencies, decided here rather than taken
    // from the run's install flag. `job.install` says what the RUN was allowed to do;
    // whether the tree declares dependencies is a fact about the TREE, and the two were
    // being read as one. A tree that declares nothing, scored on a run that was not
    // allowed to install, printed "not found", exited 127 and was excused as a limitation
    // of the run: a verdict about the tree escaping through a fact about the invocation.
    let declares_dependencies = tree_declares_dependencies(&tree);
    // Nothing downstream of the install may overwrite the install's own verdict. If the
    // loop already filed a refusal - the install ran and failed, or the host could not give
    // it a namespace - then that is this run's answer about the install and the build arms
    // below must not replace it with one of their own. Without this guard a failed install
    // was read as "nothing was installed" (install_steps counts successes), the build arm
    // returned dependencies_unavailable, and the dependency_install_failed the loop had
    // just filed disappeared from the row. typescript-zod found it on the first run that
    // exercised it.
    let install_verdict_filed = !refusals.is_empty();
    let declared_but_not_installed =
        declares_dependencies.is_some() && !install_verdict_filed && install_steps == 0;

    // A command the PLAN supplied that is not on this host is a toolchain condition: the
    // verifier chose to run it, so the verifier owns whether it exists. This is the arm
    // that must never become a verdict about the tree - blaming a real project for a gap
    // in our own image is the worst direction this verifier can fail in - and it is
    // checked before the tree's own excuses so it cannot be reached by them.
    if !build_passed && build_exit == Some(127) {
        if let Some(command) = missing_command_in(&build_output_seen) {
            if plan_supplied_command(plan.build.as_ref().map(|b| b.cmd.as_str()), &command) {
                metrics.insert("build_missing_command".into(), command.clone().into());
                metrics.insert("build_diagnostic".into(), "environment".into());
                return Ok(inconclusive(
                    job,
                    &tree,
                    "ecosystem_toolchain_missing",
                    &format!(
                        "the build step the verifier planned could not run `{command}`, which this run supplies rather than the tree's own script naming it, so it is the host's condition and not the tree's; it is not scored rather than failed"
                    ),
                ));
            }
        }
    }

    if !build_passed && declared_but_not_installed {
        if let Some(missing) = missing_module_in(&build_output_seen) {
            if let Some(manifest) = declared_dependency(&tree, &missing, failing_file_in(&build_output_seen).as_deref()) {
                metrics.insert("build_missing_declared_module".into(), missing.clone().into());
                metrics.insert("build_missing_module_manifest".into(), manifest.clone().into());
                // A build was attempted and failed, so this refusal carries the diagnostic,
                // which is `environment`: the failure is a missing dependency, not the
                // compiler rejecting the source. Silence about the build means one thing
                // only - that no build was attempted - and the engine says the same here.
                metrics.insert("build_diagnostic".into(), "environment".into());
                return Ok(inconclusive_with_metrics(
                    job,
                    &tree,
                    "dependencies_unavailable",
                    &format!(
                        "the build failed on `{missing}`, which {manifest} declares, and this run did not install dependencies; it is not scored rather than failed"
                    ),
                    metrics,
                ));
            }
        }
        // A build that dies on a command the shell cannot find, on a tree that declares
        // dependencies none of which were installed, is the same class: the verifier
        // cannot tell whether the tree would have provided it. Only the tree's OWN
        // command reaches this arm - a plan-supplied one was refused above as the host's
        // condition - and a tree that declares nothing never reaches it at all, because
        // there is no install that could have provided the command. That tree's missing
        // command is its own failure and the build gate says so.
        if build_exit == Some(127) {
            if let Some(command) = missing_command_in(&build_output_seen) {
                metrics.insert("build_missing_command".into(), command.clone().into());
                metrics.insert("build_diagnostic".into(), "environment".into());
                return Ok(inconclusive_with_metrics(
                    job,
                    &tree,
                    "dependencies_unavailable",
                    &format!(
                        "the build could not run `{command}`, and this run did not install dependencies, so the verifier cannot tell whether the tree would have provided it; it is not scored rather than failed"
                    ),
                    metrics,
                ));
            }
        }
    }

    // ── the suite, and whether anything actually ran ─────────
    //
    // stdout is a claim. For a Node suite the verifier supplies the reporter,
    // hands it a pipe the tree does not hold, and counts what arrives there; a
    // project that prints its own summary has printed nothing.
    let mut test_steps: Vec<PlannedTest> = plan
        .test
        .clone()
        .map(|step| vec![PlannedTest { step, family: plan.family, reporter: None }])
        .unwrap_or_default();
    // The verifier runs the runner itself with a structured reporter when the tree
    // ships no dependencies, so the command that ran is not literally the one the
    // tree declared. Recorded here so a reader comparing the row with the tree's
    // package.json knows why the output does not match what the tree asked for.
    if let Some((_, said)) = test_steps
        .first()
        .and_then(|t| t.step.env.iter().find(|(k, _)| k == "COVENANT_REPORTER_SUBSTITUTED"))
    {
        metrics.insert("reporter_substituted".into(), said.clone().into());
    }
    let mut refused: Option<String> = None;
    let mut executed: usize = 0;
    let mut failed_tests: usize = 0;
    let mut tests_gate: Option<Gate> = None;

    // The test files this tree has, spelled the way the tree spells them. A
    // declaration's ids are checked against this listing rather than against the
    // filesystem: an id that names package.json, an absolute path, a `../` that
    // resolves back inside the tree, or a path through a symlinked directory all
    // exist without being test files, and the engine refuses all four because its
    // condition is membership in this listing. `./` is the only spelling
    // difference both sides forgive.
    let mut evidence_dirs = EvidenceDirs::default();
    let test_listing: Vec<String> = files.iter().filter(|f| is_test(f) || rust_inline_tests(&tree, f)).cloned().collect();
    // A heuristic bounded by text, and reported as one: this count comes from reading
    // the test files, so a comment can move it. Instrumented coverage is the
    // replacement; the number carries no gate of its own.
    //
    // The declarations the tree makes, counted before anything runs: a self-reporting
    // suite cannot claim more tests than this, or four hundred emitted case lines
    // naming one real test file satisfy the executed-test floor with one assertion
    // behind them. test_substance counts the same declarations later; this is the
    // same number read as a ceiling.
    let declared_test_cases: usize = test_listing
        .iter()
        .filter_map(|f| read_text(&tree.join(f)))
        .map(|text| count_test_cases(&text))
        .sum();

    // A tree that brings its own runner. The engine consults the declaration
    // whenever no reporter of ours applies, which is not the same as "the
    // declaration's command is spelled exactly like package.json's test script": a
    // tree whose script is ava, whose declaration names a different command, or
    // that declares no test script at all is scored through its declaration, and
    // that is what the hatch is for. The declaration chooses the channel and
    // nothing else - the command runs here, on the verifier's own pipe, and the
    // conditions below judge what it reports.
    let declaration = read_evidence_declaration(&tree);
    let policy_accepts = plan
        .test_script
        .as_ref()
        .map(|d| plan_tests(d, &tree, plan.make_file).is_some())
        .unwrap_or(false);
    let mut declaration_ran = false;
    // The suite that ran, for the mutation clause: a declaration's command is a suite
    // like any other, and computing mutation from plan.test is what made the clause
    // vanish on a tree that declares no test script.
    let mut mutate_step: Option<Step> = None;
    // The pipe the suite ran on, when it ran on one: the mutation probe has to give
    // the runner the same fd 3, or its first write throws EBADF and the refusal reads
    // as a suite that does not pass. The engine counts survivors on the same tree.
    let mut mutate_pipe: Option<(std::path::PathBuf, String)> = None;
    // A command the plan could not resolve is refused by name before anything runs, and
    // the reason is what the row carries: a tree whose script assembles other scripts is
    // told what could not be resolved, not merely that its command was refused.
    if let Some(reason) = &plan.test_refusal {
        test_steps.clear();
        refused = Some(reason.clone());
        refusals.push(Refusal {
            code: "test_command_refused",
            detail: reason.clone(),
            path: None,
            line: None,
        });
        metrics.insert("test_command_refused".into(), reason.clone().into());
    }

    if let Some(declared_evidence) = declaration.as_ref().filter(|_| !policy_accepts) {
        // A declared script runs only with the engine's conditions applied to what it
        // reports: the ids have to name test files this tree has, the claims have to
        // exist, the command has to exit zero, and the count has to come from the
        // pipe. Without this the arm was withdrawn once already, because running the
        // tokens alone made five adversarial cases scorable.
        declaration_ran = true;
        let token = format!("{}{}", now_secs(), std::process::id());
        let evidence = evidence_dirs.make()?;
        let mut step_ = step(&declared_evidence.command[0], declared_evidence.command[1..].to_vec());
        if let Some(original) = test_steps.first().map(|t| &t.step) {
            step_.env = original.env.clone();
            step_.binds = original.binds.clone();
            step_.ro_binds = original.ro_binds.clone();
        }
        // The mutation probe runs this same command, with the same pipe and the same
        // token: a declared suite writes to the verifier's pipe, and without it the
        // write fails and an environment error reads as a suite that does not pass.
        let mut mutate = step(&declared_evidence.command[0], declared_evidence.command[1..].to_vec());
        mutate.env = step_.env.clone();
        mutate.env.retain(|(k, _)| k != "COVENANT_EVIDENCE_FD" && k != "COVENANT_EVIDENCE_TOKEN");
        mutate.env.push(("COVENANT_EVIDENCE_FD".into(), "3".into()));
        mutate.env.push(("COVENANT_EVIDENCE_TOKEN".into(), token.clone()));
        mutate.binds = step_.binds.clone();
        mutate.ro_binds = step_.ro_binds.clone();
        mutate_step = Some(mutate);
        // The probe needs the same fd 3 the suite just wrote on, or the script's first
        // emit throws and the metric reads as a suite that does not pass.
        mutate_pipe = Some((evidence.clone(), token.clone()));
        let (run, events) = run_with_evidence(&step_, &tree, 300_000, &evidence, &token, &sandbox_home());
        note_home_failure(&run, &mut environment_error, &mut refusals);
        records.push(record("test", &step_.label(), &run));
        let tally = parse_evidence(&events, &token);
        let judged = judge_declared_evidence(declared_evidence, &tally, &tally.ids, run.ok, &test_listing, &tree);
                executed = tally.executed.min(declared_test_cases);
                failed_tests = tally.failed;
                if executed < tally.executed {
                    metrics.insert("executed_capped_by_declarations".into(), format!("{} of {}", executed, tally.executed).into());
                }
                metrics.insert("execution_evidence".into(), "pipe".into());
                metrics.insert("evidence_events".into(), executed.into());
                match judged {
                    Ok(()) => {
                        let passed = run.ok && failed_tests == 0 && executed > 0;
                        tests_gate = Some(Gate {
                            evaluated: true,
                            id: "tests_execute",
                            passed,
                            weight: weight("tests_execute"),
                            detail: format!(
                                "{} -> exit {}, {} executed, {} failed",
                                step_.label(),
                                run.exit.unwrap_or(-1),
                                executed,
                                failed_tests
                            ),
                        });
                    }
                    Err(refusal) => {
                        // A refused declaration leaves nothing counted: the events were
                        // not evidence, so the assertions gate must not be satisfied by
                        // the same events the refusal just threw out. What the run DID
                        // report is published beside the zero, because the two are different
                        // facts: four tests that ran and passed, and four tests credited, are
                        // not the same number and a row showing only the second says nothing
                        // ran.
                        metrics.insert("executed_before_refusal".into(), executed.into());
                        metrics.insert("failed_before_refusal".into(), failed_tests.into());
                        executed = 0;
                        failed_tests = 0;
                        metrics.insert("executed_tests".into(), 0.into());
                        let reason = refusal.detail.clone();
                        refusals.push(refusal);
                        metrics.insert("declaration_refused".into(), reason.clone().into());
                        tests_gate = Some(Gate {
                            evaluated: true,
                            id: "tests_execute",
                            passed: false,
                            weight: weight("tests_execute"),
                            detail: format!("test command refused: {reason}"),
                        });
                    }
                }
    }

    if !declaration_ran && plan.test_refusal.is_none() {
        if let Some(declared) = &plan.test_script {
        match plan_tests(declared, &tree, plan.make_file) {
            None => {
                // Text is not proof of execution: a script that is not a suite run
                // can print any summary it likes, so it is refused before it runs
                // rather than believed afterwards. A tree that ships a readable
                // declaration never reaches this arm; one that does not has nothing
                // but the script to go on.
                test_steps.clear();
                refused = Some(declared.clone());
                metrics.insert("test_command_refused".into(), declared.clone().into());
            }
            // A segment that resolved into a workspace is a suite the plan could not name
            // at plan time - the family was decided from the root script, which was a
            // workspace command, and `names_a_js_runner` cannot read a script it has not
            // resolved yet. The resolution already decided each segment is a runner this
            // binary recognises, so the node branch is the one that can run them.
            Some(segments) if plan.family == Family::NodeTap || segments.iter().any(|s| s.dir.is_some()) => {
                let token = format!("{}{}", now_secs(), std::process::id());
                let evidence = evidence_dirs.make()?;
                let mut ok = true;
                let mut detail: Vec<String> = Vec::new();
                let mut any_events = false;
                // The exit of the last segment that ran, for the zero-executed name below:
                // a suite that ran and executed nothing is only readable if the row says
                // how the run ended, and this arm has one exit per segment.
                let mut last_exit: Option<i32> = None;
                let mut segment_refused = false;
                for segment in &segments {
                    if let Some(why) = &segment.refused {
                        // Named, not counted, and not silently dropped: the row says which
                        // workspace it could not follow and the count comes from the rest.
                        metrics.insert("test_runner_refused".into(), segment.raw.clone().into());
                        detail.push(format!("`{}` -> {}", segment.raw, why));
                        segment_refused = true;
                        continue;
                    }
                    // A segment that resolved into a workspace runs there: the package's own
                    // script expects its own directory, and a runner pointed at the tree root
                    // would find no suite and count zero, which is the defect this closes.
                    let segment_tree = match &segment.dir {
                        Some(dir) => tree.join(dir),
                        None => tree.clone(),
                    };
                    // A workspace suite is the workspace's own runner, in the workspace's
                    // own directory. vitest is read from its JSON report, which the verifier
                    // appends to the tree's own arguments rather than replacing them.
                    if segment.dir.is_some() && !runs_node_test(&segment.raw) {
                        let words: Vec<&str> = segment.raw.split_whitespace().collect();
                        if words.iter().any(|w| *w == "vitest") {
                            // npm hoists: the runner is usually in the tree's root
                            // node_modules even when the workspace is the one that declares
                            // it, so the workspace is looked in first and the root second.
                            let mut runner = "vitest".to_string();
                            for candidate in [
                                segment_tree.join("node_modules").join(".bin").join("vitest"),
                                tree.join("node_modules").join(".bin").join("vitest"),
                            ] {
                                if candidate.exists() {
                                    runner = candidate.to_string_lossy().to_string();
                                    break;
                                }
                            }
                            if runner == "vitest" {
                                if let Ok(dir) = js_toolchain() {
                                    let candidate = dir.join("node_modules").join(".bin").join("vitest");
                                    if candidate.exists() {
                                        runner = candidate.to_string_lossy().to_string();
                                    }
                                }
                            }
                            let mut args: Vec<String> = Vec::new();
                            let mut after = false;
                            for w in &words {
                                if *w == "vitest" {
                                    after = true;
                                    continue;
                                }
                                if after {
                                    args.push((*w).to_string());
                                }
                            }
                            if args.first().map(|a| a.as_str()) != Some("run") {
                                args.insert(0, "run".into());
                            }
                            args.push("--reporter=json".into());
                            // The sandbox starts with an empty environment, so the runner's
                            // own shebang cannot find node: the entry point is resolved and
                            // handed to node explicitly.
                            let entry = fs::canonicalize(&runner).unwrap_or_else(|_| std::path::PathBuf::from(&runner));
                            let mut node_args = vec![entry.to_string_lossy().to_string()];
                            node_args.extend(args.iter().cloned());
                            // The sandbox is rooted at the whole tree and the workspace is
                            // entered from inside it. Rooting it at the workspace cut the rest
                            // of the repository away: a workspace that imports a sibling package
                            // through its hoisted link, or reads a fixture at the repository
                            // root, failed with "cannot find package" and ENOENT - a suite
                            // reported as failing because the sandbox was smaller than the tree.
                            let mut cmdline = format!("cd '{}' && exec '{}'", segment_tree.display(), entry.display());
                            for a in &args {
                                cmdline.push(' ');
                                cmdline.push_str(a);
                            }
                            let step = step("sh", vec!["-c".into(), cmdline]);
                            let (run, _events) =
                                run_with_evidence(&step, &tree, 300_000, &evidence, &token, &sandbox_home());
                            note_home_failure(&run, &mut environment_error, &mut refusals);
                            records.push(record("test", &step.label(), &run));
                            let (ws_executed, ws_failed) = tally_vitest_json(&run.stdout);
                            last_exit = run.exit;
                            executed += ws_executed;
                            failed_tests += ws_failed;
                            // A vitest JSON report is the count itself, so a segment that
                            // counted is a segment that proved its suite ran: leaving this
                            // false made a nine-case suite read as executed with no evidence.
                            if ws_executed > 0 {
                                any_events = true;
                            }
                            if !run.ok {
                                ok = false;
                            }
                            // A workspace suite that fails inside the sandbox has to be
                            // diagnosable from the artifact: the hand run and this run differ
                            // in the environment, and the only way to see how is the runner's
                            // own message, carried on the row.
                            let why = if run.ok {
                                String::new()
                            } else {
                                let said = format!("{}{}", run.stderr.trim(), run.stdout.trim());
                                let snippet: String = said.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
                                if snippet.is_empty() {
                                    ", no output".to_string()
                                } else {
                                    format!(", said: {}", snippet.replace('\n', " "))
                                }
                            };
                            detail.push(format!(
                                "`{}` -> exit {}, {} executed, {} failed{}",
                                segment.raw,
                                run.exit.unwrap_or(-1),
                                ws_executed,
                                ws_failed,
                                why
                            ));
                            continue;
                        }
                        // A runner this binary cannot read is refused by name rather than run
                        // and counted as zero: an absence must not read as a measurement.
                        let runner = words.first().copied().unwrap_or("").to_string();
                        let dir = segment.dir.clone().unwrap_or_default();
                        let refusal = format!(
                            "the workspace {dir} runs `{runner}`, and this verifier has no reporter it can attach to {runner}, so it cannot count that suite; the row says so rather than reading zero executed"
                        );
                        metrics.insert("test_runner_unavailable".into(), runner.clone().into());
                        metrics.insert("test_runner_workspace".into(), dir.clone().into());
                        let gate = Gate {
                            evaluated: true,
                            id: "tests_execute",
                            passed: false,
                            weight: weight("tests_execute"),
                            detail: refusal.clone(),
                        };
                        gates.push(gate);
                        return Ok(finish(
                            job,
                            &tree,
                            "",
                            Band::Inconclusive,
                            INCONCLUSIVE_SCORE,
                            gates,
                            Vec::new(),
                            vec![Refusal {
                                code: "runner_reporter_unavailable",
                                detail: refusal,
                                path: None,
                                line: None,
                            }],
                            Vec::new(),
                            metrics,
                        ));
                    }
                    let mut args: Vec<String> = segment.flags.clone();
                    args.push("--test".into());
                    // The reporter has to precede the files: node treats everything
                    // after the first positional argument as another file, so a
                    // reporter named last was ignored and node's own summary
                    // printed instead.
                    args.push(format!("--test-reporter={}", evidence.join("node-test-reporter.mjs").display()));
                    args.extend(segment.files.iter().cloned());
                    let step = step("node", args);
                    if mutate_pipe.is_none() {
                        mutate_pipe = Some((evidence.clone(), token.clone()));
                        mutate_step = Some(step.clone());
                    }
                    let (run, events) = run_with_evidence(&step, &segment_tree, 300_000, &evidence, &token, &sandbox_home());
                note_home_failure(&run, &mut environment_error, &mut refusals);
                    records.push(record("test", &step.label(), &run));
                    let tally = parse_evidence(&events, &token);
                    if tally.cases > 0 || tally.end_seen {
                        any_events = true;
                    }
                    last_exit = run.exit;
                    executed += tally.executed;
                    failed_tests += tally.failed;
                    if !run.ok {
                        ok = false;
                    }
                    detail.push(format!("`{}` -> exit {}, {} executed, {} failed", segment.raw, run.exit.unwrap_or(-1), tally.executed, tally.failed));
                }
                // The directory stays until the mutation probe has run: the command
                // that probe repeats names the reporter by a path inside it, and
                // deleting it here made every mutant run fail for want of a reporter
                // rather than for the mutation. Removed after the sample below.
                metrics.insert("execution_evidence".into(), "pipe".into());
                metrics.insert("evidence_events".into(), executed.into());
                let passed = ok && failed_tests == 0 && executed > 0 && any_events;
                // The zero this arm can produce, named where this arm's count is made.
                //
                // The reporter was attached, the runner exited, and no test event arrived:
                // a tree with no tests in it. That is the shape a hollow tree produces, and
                // it is a different arm from the summary path below - node runs through this
                // one - so naming it only on the summary path left the most likely zero
                // unnamed. It is a judgement, not a refusal: the verifier read the output
                // and concluded the suite executed nothing, so the name goes in the gate's
                // detail and never in refusals.
                if executed == 0 && failed_tests == 0 && !segment_refused && environment_error.is_none() {
                    detail.push(format!(
                        "suite_executed_nothing: {} exited {} and executed 0 tests",
                        plan.family.name(),
                        last_exit.unwrap_or(-1)
                    ));
                }
                tests_gate = Some(Gate {
        evaluated: true,
                    id: "tests_execute",
                    passed,
                    weight: weight("tests_execute"),
                    detail: detail.join("; "),
                });
            }
            Some(_) => {}
        }
        }
    }

    let tests_gate = match tests_gate {
        Some(gate) => gate,
        None => match test_steps.first() {
            Some(test) => {
                // python is credited from per-test events, not from the summary line.
                //
                // The line is printed after the session's finish hooks, so a conftest that
                // calls os._exit there suppresses it and the suite reads as zero executed
                // while it ran. The plugin writes one event per test as the test finishes,
                // which no later hook can unwrite. The run is chosen BEFORE the command
                // executes, so the suite still runs exactly once.
                let pytest_evidence = if test.family == Family::Pytest {
                    evidence_dir().ok().map(|dir| (dir, format!("{}{}", now_secs(), std::process::id())))
                } else {
                    None
                };
                let (run, pytest_events) = match &pytest_evidence {
                    Some((dir, tok)) => {
                        let (r, events) = run_with_evidence(&test.step, &tree, 300_000, dir, tok, &sandbox_home());
                        (r, Some((events, tok.clone())))
                    }
                    None => (run_step(&test.step, &tree, 300_000), None),
                };
                missing_mounts.extend(run.missing_binds.iter().cloned());
                note_home_failure(&run, &mut environment_error, &mut refusals);
                records.push(record("test", &test.step.label(), &run));
                if test.family == Family::GoJson {
                    let mut t = tally_go_json(&run.stdout);
                    // If the build gate already named a package that did not
                    // compile, that is the failure, whether or not this run's
                    // events carried it.
                    if t.build_failed.is_empty() {
                        if let Some(package) = &go_unbuilt {
                            t.build_failed.push(package.clone());
                            if t.first_error.is_none() {
                                t.first_error = Some(format!("{package} did not compile"));
                            }
                        }
                    }
                    // Passes and failures both executed; only skips did not. The
                    // engine counted `--- PASS:` lines alone, which made a failing
                    // suite look smaller than it was, and this binary matched that
                    // count on purpose rather than reporting a better number in a
                    // second place. Both moved together when the count was fixed:
                    // executed is passed + failed on both sides, and go_passed
                    // still reports the passes alone.
                    executed = t.passed + t.failed;
                    failed_tests = t.failed;
                    metrics.insert("executed_tests".into(), executed.into());
                    metrics.insert("go_passed".into(), t.passed.into());
                    metrics.insert("go_skipped".into(), t.skipped.into());
                    metrics.insert("go_build_failed".into(), t.build_failed.len().into());
                    if !t.failed_names.is_empty() {
                        metrics.insert("go_failed_tests".into(), t.failed_names.join(", ").into());
                    }
                    if !t.skipped_names.is_empty() {
                        metrics.insert("go_skipped_tests".into(), t.skipped_names.join(", ").into());
                    }
                    if !t.panicked.is_empty() {
                        metrics.insert("go_panicked_tests".into(), t.panicked.join(", ").into());
                    }
                    if !t.build_failed.is_empty() {
                        metrics.insert("go_packages_not_built".into(), t.build_failed.join(", ").into());
                    }
                    let mut detail = if !t.build_failed.is_empty() {
                        format!(
                            "{} did not build: {}",
                            t.build_failed.join(", "),
                            t.first_error.clone().unwrap_or_else(|| "no diagnostic on stdout".into())
                        )
                    } else if !t.panicked.is_empty() {
                        format!("{} panicked: {}", t.panicked.len(), t.panicked.join(", "))
                    } else if !t.failed_names.is_empty() {
                        format!("{} failed: {}", t.failed_names.len(), t.failed_names.join(", "))
                    } else {
                        format!(
                            "{} -> exit {}, {} passed, {} skipped, 0 failed",
                            test.step.label(),
                            run.exit.unwrap_or(-1),
                            t.passed,
                            t.skipped
                        )
                    };
                    let passed = run.ok && t.failed == 0 && t.build_failed.is_empty() && executed > 0;
                    // go has its own arm rather than the summary path, so the zero has to be
                    // named here too: the engine gets it for free because go goes through its
                    // summary, and the binary cannot, because go's count is made in this block.
                    // Named, and not measured - no case in the corpus produces a go tree that
                    // executes nothing without also failing to build, so this arm carries the
                    // judgement without a row that proves it fired.
                    if executed == 0 && t.build_failed.is_empty() {
                        detail.push_str(&format!(
                            " [suite_executed_nothing: go exited {} and executed 0 tests]",
                            run.exit.unwrap_or(-1)
                        ));
                    }
                    Gate { evaluated: true, id: "tests_execute", passed, weight: weight("tests_execute"), detail }
                } else {
                    let (mut ex, mut fa) = tally(&run.stdout, plan.family);
                    // Where the number came from, stated rather than inferred. A fallback
                    // that produces the same count as the events would otherwise make a
                    // broken evidence path indistinguishable from a working one: `events`
                    // means the plugin's stream was credited, `discarded` means events
                    // arrived and every one was thrown away (a token or format failure) and
                    // the summary was used instead, `summary` means the stream was empty,
                    // and `none` means neither gave a count.
                    let mut credit_source = "summary";
                    if let Some((events, tok)) = &pytest_events {
                        let t = parse_evidence(events, tok);
                        if t.cases > 0 {
                            ex = t.executed;
                            fa = t.failed;
                            credit_source = "events";
                            metrics.insert("evidence_events".into(), t.cases.into());
                        } else if t.rejected > 0 {
                            credit_source = "discarded";
                            metrics.insert("evidence_rejected".into(), t.rejected.into());
                        }
                    }
                    if credit_source == "summary" && ex == 0 && fa == 0 {
                        credit_source = "none";
                    }
                    metrics.insert("credit_source".into(), credit_source.into());
                    executed = ex;
                    failed_tests = fa;
                    let passed = run.ok && fa == 0 && ex > 0;
                    // A zero from a suite that could not collect is not a suite that ran
                    // nothing: `test_collection_failed` names it, with the error line,
                    // rather than leaving a zero that reads as a measurement.
                    //
                    // The third cause - a suite that ran and executed nothing - is named in
                    // the gate's detail below, not in refusals. A refusal is what the
                    // verifier could not do; this is what it concluded. Putting a verdict in
                    // the refusals array is a category error and it made the same row differ
                    // between the two engines, because a verdict is filed where the judgement
                    // happens and a refusal where the verifier gave up.
                    let zero_named: Option<String> = if ex == 0 {
                        match collection_failure(run.exit, &format!("{}\n{}", run.stdout, run.stderr), plan.family) {
                            Some(err) => {
                                refusals.push(Refusal {
                                    code: "test_collection_failed",
                                    detail: err.clone(),
                                    path: None,
                                    line: None,
                                });
                                Some(format!("test_collection_failed: {err}"))
                            }
                            None => Some(format!(
                                "suite_executed_nothing: {} exited {} and executed 0 tests",
                                test.family.name(),
                                run.exit.unwrap_or(-1)
                            )),
                        }
                    } else {
                        None
                    };
                    // When nothing ran, the exit code alone says nothing: an
                    // interpreter that could not import the runner and a suite that
                    // collected nothing look identical. Quote the last lines the
                    // command printed, so the report names the difference instead of
                    // leaving the next reader to infer it.
                    let tail = if ex == 0 && !passed {
                        let said = format!("{}\n{}", run.stdout, run.stderr);
                        let lines: Vec<&str> = said.lines().filter(|l| !l.trim().is_empty()).collect();
                        let from = lines.len().saturating_sub(6);
                        let quoted = lines[from..].join("\n");
                        if quoted.is_empty() { String::new() } else { format!(": {}", quoted.chars().take(600).collect::<String>()) }
                    } else {
                        String::new()
                    };
                    Gate {
        evaluated: true,
                        id: "tests_execute",
                        passed,
                        weight: weight("tests_execute"),
                        // A collection failure leads the detail rather than trailing it: the
                        // corpus row records the first 200 characters of this string, and a
                        // reader who gets one should learn why collection failed, not read
                        // the command line and stop. Everything else keeps the old order.
                        detail: match zero_named.as_deref() {
                            Some(z) if z.starts_with("test_collection_failed") => format!(
                                "{z} ({} -> exit {}, {} executed, {} failed){}",
                                test.step.label(),
                                run.exit.unwrap_or(-1),
                                ex,
                                fa,
                                tail
                            ),
                            other => format!(
                                "{} -> exit {}, {} executed, {} failed{}{}",
                                test.step.label(),
                                run.exit.unwrap_or(-1),
                                ex,
                                fa,
                                other.map(|z| format!(" [{z}]")).unwrap_or_default(),
                                tail
                            ),
                        },
                    }
                }
            }
            None => Gate {
        evaluated: true,
                id: "tests_execute",
                passed: false,
                weight: weight("tests_execute"),
                detail: match &refused {
                    Some(r) => format!("test command refused: {r}"),
                    None => "the repository declares no test command".into(),
                },
            },
        },
    };
    // A test command the plan refused never ran, and until now that fact reached the row only
    // as a gate sentence - so three corpus rows (a symlinked suite, a directory, an uppercase
    // filename) refused the command and filed no code at all, and the compared reason was
    // empty on both sides. A refusal the row cannot see is not a refusal a reader can check;
    // this is the same defect as a notice that says nothing, one field over.
    if let Some(r) = &refused {
        refusals.push(Refusal { code: "test_command_refused", detail: r.clone(), path: None, line: None });
    }
    gates.push(tests_gate);

    // ── static substance, as the engine measures it ──────────
    let (real_assertions, test_cases, empty_files, coupled_files, test_files) = test_substance(&tree, &files);
    let source_loc = logic_lines(&tree, &files, false);
    let source_files_v: Vec<String> = files.iter().filter(|f| is_source(f) && !is_test(f)).cloned().collect();
    let test_files_v: Vec<String> = files.iter().filter(|f| is_test(f) || rust_inline_tests(&tree, f)).cloned().collect();
    let source_files = source_files_v.len();
    let reviewable_loc = callable_logic_lines(&tree, &source_files_v);
    // The surface the suite is about: measured once, read by test_substance and
    // stated in the detail of both gates that talk about coverage.
    // The surface is what the tree offers, not what its tests offer: the engine hands
    // this the source files, and handing it every file let a tree with no source at all
    // count its test file's own export as the surface it exposes, so the same tree read
    // public_surface_absent in one engine and a satisfied clause in the other.
    let surface = public_surface(&tree, &source_files_v, &test_files_v);
    let (exercised_callables, tree_callables) = callable_surface(&tree, &files, &test_files_v);
    let public_ok = surface_ok(surface.exercised, surface.total);
    // A file in a language this measure does not read makes the count a partial
    // one. The clause is then not evaluated, rather than passing on a denominator
    // that left those files out: a C tree of forty functions used to read as 0 of
    // 0 and satisfy a gate whose whole job is to ask whether the suite exercises
    // the code.
    let surface_unmeasured = !surface.unread.is_empty();
    if surface_absent(&surface) {
        // Recoverable without knowing to look at public_callables == 0.
        metrics.insert("public_surface_absent".into(), serde_json::Value::Bool(true));
    }
    if surface_unmeasured {
        metrics.insert("public_surface_unread".into(), surface.unread.join(",").into());
        refusals.push(Refusal {
            code: "public_surface_not_measured",
            detail: format!(
                "the public surface was not measured: {} is a language this measure does not read, so the {} of {} it did count is a partial surface",
                surface.unread.join(", "),
                surface.exercised,
                surface.total
            ),
            path: None,
            line: None,
        });
    }
    metrics.insert("public_callables".into(), surface.total.into());
    metrics.insert("exercised_public_callables".into(), surface.exercised.into());
    metrics.insert("executed_tests".into(), executed.into());
    metrics.insert("failed_tests".into(), failed_tests.into());
    metrics.insert("assertions".into(), real_assertions.into());
    metrics.insert("test_cases".into(), test_cases.into());
    metrics.insert("source_loc".into(), source_loc.into());
    metrics.insert("reviewable_loc".into(), reviewable_loc.into());

    gates.push(Gate {
        evaluated: true,
        id: "assertions",
        passed: real_assertions >= ASSERTION_FLOOR && executed >= EXECUTED_TEST_FLOOR,
        weight: weight("assertions"),
        detail: format!("{real_assertions} real assertions, {executed} executed tests"),
    });
    // Evidence that the suite proves the logic, for trees small enough that a
    // line count inside a function body could be padded cheaply.
    let mut mutation: Option<MutationEvidence> = None;
    let suite_passed = gates.iter().find(|g| g.id == "tests_execute").map(|g| g.passed).unwrap_or(false);
    // The suite gate decides whether a sample is attempted, not whether a step
    // survived planning. A refused script still let the runner prove execution, so
    // skipping the sample here made the binary pass a tree the engine refuses -
    // and "no step to mutate with" is a refusal, not evidence.
    if suite_passed {
        let evidence = {
        match mutate_step.as_ref().or(test_steps.first().map(|t| &t.step)) {
            Some(test) => mutation_evidence(&tree, test, &source_files_v, &test_files_v, mutate_pipe.as_ref().map(|(d, t)| (d.as_path(), t.as_str()))),
            None => MutationEvidence {
                attempted: 0,
                killed: 0,
                survivors: Vec::new(),
                groups: Vec::new(),
                baseline_ms: 0,
                too_slow: Some("the test command was refused, so there is no suite to mutate with".into()),
                exhausted: false,
                cut_short: None,
                control: None,
            },
        }
        };
        metrics.insert("mutation_attempted".into(), evidence.attempted.into());
        metrics.insert("mutation_killed".into(), evidence.killed.into());
        // The control edit is a number, not a footnote: a kill here is the one fact that
        // says the kills above cannot be told apart from a byte comparison, and a
        // verifier that refused without counting it would be reporting a zero.
        if let Some(control) = evidence.control.as_ref() {
            let label = match control {
                ControlEvidence::NoInsertionPoint(_) => "no_insertion_point",
                ControlEvidence::Survived { .. } => "survived",
                ControlEvidence::Killed { .. } => "killed",
            };
            metrics.insert("mutation_control".into(), label.into());
            match control {
                ControlEvidence::NoInsertionPoint(reason) => {
                    metrics.insert("mutation_control_detail".into(), reason.clone().into());
                }
                ControlEvidence::Survived { file, line } => {
                    metrics.insert("mutation_control_edit".into(), format!("{file}:{}", line + 1).into());
                }
                ControlEvidence::Killed { file, line, .. } => {
                    metrics.insert("mutation_control_edit".into(), format!("{file}:{}", line + 1).into());
                }
            }
        }
        note_host_failure(evidence.cut_short.as_ref(), &mut environment_error, &mut refusals);
        mutation = Some(evidence);
    }
    // A suite that fails on an edit which changes no token is watching bytes, not
    // behaviour: `prettier --check`, ESLint, `black --check`, `gofmt -l`, a hash of the
    // source. Its mutation kills are then a byte comparison, and the verifier cannot tell
    // that apart from a suite that asserts nothing - so it refuses by name and bands
    // inconclusive instead of scoring either way. The gates are not reported with it,
    // because a refusal says the run declined to judge rather than that it judged and
    // found something, and the engine's refusal carries no gates either.
    if let Some(ControlEvidence::Killed { file, line, detail }) =
        mutation.as_ref().and_then(|m| m.control.as_ref())
    {
        let refusals = vec![Refusal {
            code: "control_mutant_killed",
            detail: format!(
                "the suite failed on an edit that adds one blank line between two top-level statements in {file}:{}, twice ({detail}), so a mutation kill in this tree cannot be told apart from a comparison of its source bytes",
                line + 1
            ),
            path: Some(file.clone()),
            line: Some(*line as u64 + 1),
        }];
        return Ok(finish(
            job,
            &tree,
            &tree_hash,
            Band::Inconclusive,
            INCONCLUSIVE_SCORE,
            Vec::new(),
            Vec::new(),
            refusals,
            Vec::new(),
            metrics,
        ));
    }
    // No mutation at all means the suite did not pass, and tests_execute already
    // carries that: one fact, one failed gate. A sample that ran and came back weak
    // is this gate's own finding.
    // The clause gates on evidence rather than on an exit code. Removing it took the
    // calibration's margin with it: three hollow fixtures scored 86, 87 and 88 against
    // a good worst of 87, because this clause was the only gate they ever failed. A
    // mutant that dies at module load is stillborn and excluded, and a kill requires a
    // failing case event whose id names one of the tree's test files - a hash guard, a
    // hang and an import-only suite all produce an exit and no failing case.
    let mutation_ok = match &mutation {
        None => true,
        Some(m) => {
            m.too_slow.is_none() && m.attempted > 0 && m.killed >= MUTATION_REQUIRED.min(m.attempted)
        }
    };
    let mutation_cut_short = mutation.as_ref().and_then(|m| m.cut_short.clone());
    let mutation_detail = mutation_detail(&mutation, exercised_callables, tree_callables);
    gates.push(Gate {
        // A probe the host cut short decided nothing about substance, so the gate is not
        // evaluated rather than failed: the band already reads the host condition, and a
        // failed gate beside it would list a term that nothing measured.
        evaluated: mutation_cut_short.is_none(),
        id: "code_substance",
        // Substance is the logic inside functions and methods, and for a small
        // tree it is the logic the suite proves: a line count measured size,
        // which passed padding and refused a small complete module.
        passed: reviewable_loc >= REVIEWABLE_LOGIC_FLOOR && source_files >= 1 && coupled_files > 0 && mutation_ok,
        weight: weight("code_substance"),
        detail: format!(
            "{reviewable_loc} logic lines inside functions and methods ({source_loc} source lines across {source_files} files), {coupled_files} of {test_files} test files touch the repo's own code{mutation_detail}"
        ),
    });
    let empty_ratio = if test_files == 0 { 1.0 } else { empty_files as f64 / test_files as f64 };
    let coupling = if test_files == 0 { 0.0 } else { coupled_files as f64 / test_files as f64 };
    // The clauses this gate can read, computed once. An unread surface must not
    // upgrade a gate that failed on something it could read: "1 of 2 test files
    // contain no code" turning into "could not be evaluated" loses the finding.
    let rest_ok = test_files > 0 && empty_ratio <= 0.2 && test_cases >= EXECUTED_TEST_FLOOR && coupling >= 0.5;
    // The third answer is only honest when the unread clause is the only thing
    // between the tree and a pass: `surface_unmeasured && rest_ok && public_ok`.
    // A readable clause that failed keeps its finding, and so does the surface
    // clause itself - adding the unread file's callables can only raise the
    // denominator, so a fraction already below the floor is decided, not ambiguous.
    let unread_only_blocker = surface_unmeasured && rest_ok && public_ok;
    // A tree with nothing to exercise has not demonstrated a usable surface, and it has
    // not failed to either: the clause cannot be judged, so the gate says so by name
    // instead of passing on an empty denominator.
    let absent_only_blocker = surface_absent(&surface) && rest_ok && !surface_unmeasured;
    if absent_only_blocker {
        refusals.push(Refusal {
            code: "public_surface_absent",
            detail: "the tree exposes no public callable, so whether the suite reaches its surface cannot be judged; the clauses that can be judged were".into(),
            path: None,
            line: None,
        });
    }
    gates.push(Gate {
        evaluated: !unread_only_blocker && !absent_only_blocker,
        id: "test_substance",
        // The public surface is part of what this gate is for. A suite that names
        // two callables of forty is exercised in name only, and this gate is where
        // that is refused; the tree-wide fraction code_substance states cannot
        // carry the rule, because it counts private helpers and control-flow
        // keywords and so cannot fall as low as a thin surface should.
        passed: rest_ok && public_ok && !unread_only_blocker && !absent_only_blocker,
        weight: weight("test_substance"),
        detail: test_substance_detail(test_files, empty_files, test_cases, coupled_files, &surface),
    });
    // A live credential is disqualifying, not a quality deduction.
    gates.push(Gate {
        evaluated: true,
        id: "secrets",
        passed: secrets.is_empty(),
        weight: 0,
        detail: if secrets.is_empty() {
            "no live credential patterns in the tree".into()
        } else {
            format!("{} live credential(s), first at {}:{}", secrets.len(), secrets[0].path, secrets[0].line)
        },
    });

    // A gate that depends on the build's output cannot pass when the build gate failed.
    //
    // Assertions are a claim about what the tests established. A build that failed did
    // not produce the thing under test, so nothing was established, whatever the test
    // output contained. The assertions gate is built from a static scan of the source
    // plus a count from the test step - `real_assertions >= floor && executed >= floor`
    // - and a count from a process that never produced a build is not evidence. It also
    // made the answer depend on which compiler printed the output: the same tree scored
    // 27 with one go and 21 with another, and a verdict that moves with the toolchain is
    // not a verdict.
    // A build that did not RUN is not a build that failed. When the host could not start the
    // sandbox the build gate is unevaluated, and downgrading assertions on it would file a false
    // claim about the tree ("nothing under test was built") for a fact about the host. The
    // assertions gate is marked unevaluated with a sentence that says which happened, and the
    // engine does the same with the same words.
    let build_unevaluated = gates.iter().any(|g| g.id == "build" && !g.evaluated);
    let build_failed = gates.iter().any(|g| g.id == "build" && g.evaluated && !g.passed);
    if build_unevaluated {
        for g in gates.iter_mut() {
            if g.id == "assertions" {
                g.evaluated = false;
                g.detail = format!("{}; the build did not run on this host, so assertions are not credited", g.detail);
            }
        }
    } else if build_failed {
        for g in gates.iter_mut() {
            if g.id == "assertions" && g.passed {
                g.passed = false;
                g.detail = format!(
                    "{}; the build failed, so nothing under test was built and assertions are not credited",
                    g.detail
                );
            }
        }
    }

    // The two guards the conformance harness cannot observe from a fixture are
    // reported here, because this is the only surface they can appear on - and they
    // are notices, not refusals. Neither of them declines to judge this tree: the run
    // judged it, with the host's toolchain and without an install namespace. On the
    // refusals list they made every honest row look refused, and a row that says
    // "refused" on every tree cannot say it on the one tree that was.
    notices.push(Notice {
        code: "toolchain_integrity",
        detail: format!("the verifier ran {} with the host toolchain; the owned-toolchain check is not implemented", plan.test.as_ref().map(|t| t.label()).unwrap_or_else(|| "no runner".into())),
    });
    // Filed only when the host actually refused a step a namespace. It used to be filed on
    // every scored run, with a sentence that said no installation had happened - which was
    // false on exactly the runs where one had, and made the notice say the same thing about
    // 99 of 103 rows. A notice that is true on every row tells a reader nothing about any of
    // them; this one now names the rows where the install lane could not be isolated.
    if namespace_refused {
        notices.push(Notice {
            code: "install_namespace_required",
            detail: format!(
                "{install_attempted} install step(s) were attempted and the host would not give one an install namespace, so what the install changed cannot be told apart from what the tree shipped ({install_steps} of {install_planned} had already succeeded)"
            ),
        });
    }

    // ── signals: only meaningful inside the pass band ────────
    let signals = vec![
        Signal { id: "test_volume", points: round1(6.0 * log_ratio(executed as f64, 400.0)), max: 6.0 },
        Signal { id: "assertion_volume", points: round1(4.0 * log_ratio(real_assertions as f64, 2000.0)), max: 4.0 },
        structure_signal(&tree, &files, &test_files_v, &source_files_v),
        documentation_signal(&tree),
        security_signal(&tree, &files),
        hygiene_signal(&tree),
    ];
    let signal_total = round1(signals.iter().map(|s| s.points).sum());
    metrics.insert("signal_points".into(), signal_total.into());

    let all_passed = gates.iter().all(|g| g.passed);
    // A clause that could not be evaluated is the third answer: not a pass, and
    // not a failure of the deliverable either. It only decides the band when
    // nothing that was judged failed - a tree that already failed a gate keeps its
    // fail band and its real partial credit, because the unread clause did not
    // change that outcome and discarding the verdict would throw away what was
    // measured.
    if let Some(label) = &installs_truncated {
        let note = format!(
            " (the install was truncated at `{label}`, so dependencies it would have installed were not present when this ran)"
        );
        for gate in gates.iter_mut() {
            // Only on a gate that failed: a build that succeeded after a truncated install
            // did not earn a doubt it cannot answer.
            if (gate.id == "build" || gate.id == "tests_execute") && !gate.passed {
                gate.detail.push_str(&note);
            }
        }
    }
    let unevaluated = gates.iter().any(|g| !g.evaluated);
    let judged_all_pass = gates.iter().filter(|g| g.evaluated).all(|g| g.passed);
    if !missing_mounts.is_empty() && environment_error.is_none() {
        environment_error = Some(format!(
            "a directory this run must mount is missing on this host ({}), so its commands could not run in a namespace",
            missing_mounts.join(", ")
        ));
    }
    // Note the order: a host condition raised after a genuine failure still wins, so a tree
    // that failed its own install and then met a broken host reads inconclusive/45 where the
    // `unevaluated` branch below keeps the fail band and its partial credit. A tree's own
    // failed install also sets environment_error, so this channel is not reserved for host
    // conditions. That asymmetry needs its own measurement; do not read the two branches as
    // behaving the same.
    let (band, score) = if let Some(reason) = &environment_error {
        metrics.insert("environment_error".into(), reason.clone().into());
        (Band::Inconclusive, INCONCLUSIVE_SCORE)
    } else if unevaluated && judged_all_pass {
        (Band::Inconclusive, INCONCLUSIVE_SCORE)
    } else if all_passed {
        (Band::Pass, (PASS_BAND_MIN as f64 + signal_total.round()).min(100.0) as u16)
    } else {
        (
            Band::Fail,
            FAIL_BAND_MAX.min(gates.iter().filter(|g| g.passed).map(|g| g.weight as u16).sum()),
        )
    };
    // The venv this run made is removed when the run ends. It is per-run scratch - a venv
    // keyed by the tree would be found again by the next run and carry one tree's packages
    // into another's - and leaving /tmp/covenant-venv-<random> behind fills a host's temp
    // directory with interpreters nobody will use again.
    if let Some(serde_json::Value::String(paths)) = metrics.get("python_venv_binds") {
        for path in paths.split(',') {
            let path = path.trim();
            if path.contains("covenant-venv-") {
                let _ = fs::remove_dir_all(path);
            }
        }
    }
    let mut result = finish(job, &tree, &tree_hash, band, score, gates, signals, refusals, notices, metrics);
    result.commands = records;
    Ok(result)
}

fn inconclusive(job: &Job, tree: &Path, code: &'static str, detail: &str) -> Result_ {
    inconclusive_with(job, tree, &String::new(), code, detail, Vec::new())
}

/// The refusal a run gets when a build was attempted and failed for a reason that is not
/// the tree's. It carries metrics because that build left evidence behind - its diagnostic
/// above all - and a refusal that recorded nothing would say no build was attempted.
fn inconclusive_with_metrics(
    job: &Job,
    tree: &Path,
    code: &'static str,
    detail: &str,
    metrics: BTreeMap<String, serde_json::Value>,
) -> Result_ {
    let refusals = vec![Refusal { code, detail: detail.to_string(), path: None, line: None }];
    finish(job, tree, "", Band::Inconclusive, INCONCLUSIVE_SCORE, Vec::new(), Vec::new(), refusals, Vec::new(), metrics)
}

/// Whether this tree declares any dependency at all, and the manifest that says so.
///
/// The build gate needs a fact about the TREE, not about the run. A tree that declares
/// dependencies and did not get them installed is the run's limitation, and a tree that
/// declares none has no such limitation to blame. Read from the manifests rather than
/// from the plan, because a plan built without permission to install carries no install
/// steps whatever the tree declares - which is exactly the pair that was being confused.
fn tree_declares_dependencies(tree: &Path) -> Option<String> {
    for rel in walk_all(tree) {
        if rel.split('/').any(|part| part == "node_modules" || part == ".git") {
            continue;
        }
        let text = match std::fs::read_to_string(tree.join(&rel)) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let name = rel.rsplit('/').next().unwrap_or(rel.as_str());
        let declares = match name {
            "package.json" => serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .map(|json| {
                    ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
                        .iter()
                        .any(|field| {
                            json.get(*field)
                                .and_then(|v| v.as_object())
                                .map(|map| !map.is_empty())
                                .unwrap_or(false)
                        })
                })
                .unwrap_or(false),
            "pyproject.toml" => {
                let mut section = String::new();
                let mut any = false;
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with('[') {
                        section = trimmed.trim_matches(|c| c == '[' || c == ']').to_string();
                        continue;
                    }
                    if trimmed.is_empty() || trimmed.starts_with('#') {
                        continue;
                    }
                    if section == "project" && trimmed.starts_with("dependencies") && trimmed.contains('=') {
                        any = !trimmed.ends_with("[]");
                    }
                    if section == "tool.poetry.dependencies"
                        && trimmed.contains('=')
                        && !trimmed.starts_with("python")
                    {
                        any = true;
                    }
                }
                any
            }
            "requirements.txt" => text.lines().any(|line| {
                let trimmed = line.trim();
                !trimmed.is_empty() && !trimmed.starts_with('#') && !trimmed.starts_with('-')
            }),
            "Cargo.toml" => {
                let mut section = String::new();
                let mut any = false;
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with('[') {
                        section = trimmed.trim_matches(|c| c == '[' || c == ']').to_string();
                        continue;
                    }
                    if trimmed.contains('=')
                        && !trimmed.starts_with('#')
                        && matches!(section.as_str(), "dependencies" | "dev-dependencies" | "build-dependencies")
                    {
                        any = true;
                    }
                }
                any
            }
            "go.mod" => text
                .lines()
                .any(|line| line.trim().starts_with("require ") || line.trim() == "require ("),
            _ => false,
        };
        if declares {
            return Some(rel);
        }
    }
    None
}

/// Whether the command a shell could not find is one the PLAN chose to run.
///
/// The verifier owns the commands it plans and the toolchains it supplies; a 127 on one
/// of those is this host's condition and never a verdict about the tree. Everything else
/// a build cannot find was named by the tree's own script, which is the tree's failure.
fn plan_supplied_command(plan_build_cmd: Option<&str>, command: &str) -> bool {
    let name = command.rsplit('/').next().unwrap_or(command).trim();
    // The first word of the plan's own command, not the whole string: a plan whose build
    // is `npm run build` supplies `npm`, and comparing the whole string could never fire
    // for it. Even so, this equality is a fast path and the vocabulary below is the rule
    // that actually decides - a reader should not take the plan command as load-bearing.
    if plan_build_cmd
        .and_then(|cmd| cmd.split_whitespace().next())
        .map(|first| first == name)
        .unwrap_or(false)
    {
        return true;
    }
    matches!(
        name,
        "npm"
            | "npx"
            | "node"
            | "make"
            | "cargo"
            | "rustc"
            | "go"
            | "mvn"
            | "gradle"
            | "pip"
            | "pip3"
            | "python"
            | "python3"
            | "cc"
            | "gcc"
            | "clang"
            | "c++"
            | "g++"
    )
}

/// The command a shell said it could not find: `sh: 1: tsc: not found`, or the bash
/// spelling `tsc: command not found`.
fn missing_command_in(output: &str) -> Option<String> {
    for line in output.lines() {
        if let Some(rest) = line.split(": not found").next().filter(|_| line.contains(": not found")) {
            // `sh: 1: tsc` - the command is the last colon-separated field.
            if let Some(cmd) = rest.rsplit(':').next().map(|s| s.trim()) {
                if !cmd.is_empty() && !cmd.contains(' ') {
                    return Some(cmd.to_string());
                }
            }
        }
        if let Some(rest) = line.strip_suffix(": command not found") {
            if let Some(cmd) = rest.rsplit(':').next().map(|s| s.trim()) {
                if !cmd.is_empty() && !cmd.contains(' ') {
                    return Some(cmd.to_string());
                }
            }
        }
    }
    None
}

fn inconclusive_with(
    job: &Job,
    tree: &Path,
    tree_hash: &str,
    code: &'static str,
    detail: &str,
    gates: Vec<Gate>,
) -> Result_ {
    let refusals = vec![Refusal { code, detail: detail.to_string(), path: None, line: None }];
    finish(job, tree, tree_hash, Band::Inconclusive, INCONCLUSIVE_SCORE, gates, Vec::new(), refusals, Vec::new(), BTreeMap::new())
}

#[allow(clippy::too_many_arguments)]
fn finish(
    job: &Job,
    _tree: &Path,
    tree_hash: &str,
    band: Band,
    score: u16,
    gates: Vec<Gate>,
    signals: Vec<Signal>,
    refusals: Vec<Refusal>,
    notices: Vec<Notice>,
    metrics: BTreeMap<String, serde_json::Value>,
) -> Result_ {
    let deliverable_hash = if job.task.deliverable_hash.is_empty() {
        tree_hash.to_string()
    } else {
        job.task.deliverable_hash.clone()
    };
    document(
        &job.job_id,
        &job.policy,
        &job.task.id,
        &job.task.worker,
        &deliverable_hash,
        tree_hash,
        band,
        score,
        gates,
        signals,
        refusals,
        notices,
        metrics,
    )
}

/// The document a caller gets when the answer is "not judged": band
/// inconclusive, the inconclusive score, no gates, and the code in `refusals[]`.
///
/// `score()` reaches it through `finish`. A mode with no `Job` of its own calls it
/// directly - `binding` is handed an attestation, not a job - so a refusal is the
/// same document whichever mode produced it. An error string is not a verdict: a
/// caller that reads one cannot tell "this engine does not judge that" from "the
/// verifier broke", and retries or gives up where it should route to an engine
/// that can judge it.
/// The refusal a job that parsed and declared another protocol gets.
///
/// It names both versions, because a caller that reads only "unsupported" cannot tell
/// whether it is ahead of this binary or behind it, and those need opposite answers:
/// ahead means upgrade the verifier, behind means upgrade the caller.
fn protocol_refusal(job: &Job) -> serde_json::Value {
    refusal_document(
        &job.job_id,
        &job.policy,
        &job.task.id,
        &job.task.worker,
        &job.task.deliverable_hash,
        "protocol_not_supported",
        &format!(
            "the job declares protocol {}, and this binary implements protocol {}: a document is read under the schema of the protocol it declares, so this one was not scored",
            job.protocol, PROTOCOL
        ),
    )
}

pub(crate) fn refusal_document(
    job_id: &str,
    policy: &str,
    task_id: &str,
    worker: &str,
    deliverable_hash: &str,
    code: &'static str,
    detail: &str,
) -> serde_json::Value {
    let result = document(
        job_id,
        policy,
        task_id,
        worker,
        deliverable_hash,
        // Nothing was walked, so there is no tree hash to report.
        "",
        Band::Inconclusive,
        INCONCLUSIVE_SCORE,
        Vec::new(),
        Vec::new(),
        vec![Refusal { code, detail: detail.to_string(), path: None, line: None }],
        Vec::new(),
        BTreeMap::new(),
    );
    serde_json::to_value(result).expect("a result document serialises")
}

/// The one place a result document is assembled, so every refusal in every mode
/// is the same shape.
#[allow(clippy::too_many_arguments)]
fn document(
    job_id: &str,
    policy: &str,
    task_id: &str,
    worker: &str,
    deliverable_hash: &str,
    tree_hash: &str,
    band: Band,
    score: u16,
    gates: Vec<Gate>,
    signals: Vec<Signal>,
    refusals: Vec<Refusal>,
    notices: Vec<Notice>,
    metrics: BTreeMap<String, serde_json::Value>,
) -> Result_ {
    // The number and the verdict must never disagree with the on-chain threshold.
    let passed = match band {
        Band::Pass => true,
        Band::Fail => false,
        Band::Inconclusive => false,
    };
    debug_assert_eq!(passed, score >= VERDICT_THRESHOLD);

    let mut result = Result_ {
        job_id: job_id.to_string(),
        engine: EngineInfo {
            version: ENGINE_VERSION.into(),
            policy: policy.to_string(),
            manifest_hash: manifest_hash(),
        },
        verdict: Verdict {
            task_id: task_id.to_string(),
            worker: worker.to_string(),
            deliverable_hash: deliverable_hash.to_string(),
            score,
            nonce: 0,
            issued_at: now_secs(),
            passed,
        },
        band,
        gates,
        signals,
        refusals,
        notices,
        commands: Vec::new(),
        metrics,
        evidence: Evidence { tree_hash: tree_hash.to_string(), digest: String::new() },
    };
    result.evidence.digest = digest_of(&result);
    result
}

// ─── fetching the deliverable ───────────────────────────────

/// Only a public HTTPS URL on a host we can reason about. The URL becomes a git
/// argument, so anything that could be read as an option or a second remote is
/// refused before git ever sees it.
fn valid_repo_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let mut parts = rest.split('/');
    let host = parts.next().unwrap_or("");
    if !["github.com", "gitlab.com", "bitbucket.org"].contains(&host) {
        return false;
    }
    let owner = parts.next().unwrap_or("");
    let repo = parts.next().unwrap_or("");
    if parts.next().is_some() {
        return false;
    }
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-');
    ok(owner) && ok(repo)
}

/// The commit on disk after a fetch. Reported, not assumed: a branch tip moves.
fn resolved_commit(tree: &Path) -> Option<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(tree)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if valid_commit(&sha) { Some(sha) } else { None }
}

fn valid_commit(commit: &str) -> bool {
    (7..=40).contains(&commit.len()) && commit.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// A clone the verifier owns, removed when it goes out of scope however the run
/// ends.
struct CloneGuard {
    dir: PathBuf,
}

impl Drop for CloneGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        let _ = fs::remove_dir_all(self.dir.with_extension("home"));
    }
}

fn run_git(args: &[&str], home: &Path, timeout_ms: u64) -> Result<String, String> {
    let out_path = home.join("git.out");
    let err_path = home.join("git.err");
    let sink = |path: &Path| fs::File::create(path).map(std::process::Stdio::from);
    let (Ok(out), Ok(err)) = (sink(&out_path), sink(&err_path)) else {
        return Err(format!("repo_unreachable: cannot write a git log under {}", home.display()));
    };
    let mut child = std::process::Command::new("git")
        .args(args)
        .env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", home)
        .env("CI", "true")
        // No prompt, no credential helper, no system config: a private repository
        // is not something a keyless verifier can be talked into fetching.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "echo")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(std::process::Stdio::null())
        .stdout(out)
        .stderr(err)
        .spawn()
        .map_err(|e| format!("repo_unreachable: cannot run git ({e})"))?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if std::time::Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(_) => break None,
        }
    };
    let stdout = fs::read_to_string(&out_path).unwrap_or_default();
    let stderr = fs::read_to_string(&err_path).unwrap_or_default();
    let _ = fs::remove_file(&out_path);
    let _ = fs::remove_file(&err_path);
    reap_orphans();
    match status {
        Some(st) if st.success() => Ok(stdout),
        Some(st) => Err(format!(
            "repo_unreachable: git {} failed ({}): {}",
            args.first().copied().unwrap_or(""),
            st.code().unwrap_or(-1),
            stderr.trim().chars().take(400).collect::<String>()
        )),
        None => Err(format!("repo_unreachable: git {} did not finish within {}ms", args.first().copied().unwrap_or(""), timeout_ms)),
    }
}

/// A pinned tree: with a commit, exactly that object is fetched, so the same
/// (url, commit) pair scores the same tree every time.
fn clone_repo(url: &str, commit: Option<&str>) -> Result<CloneGuard, String> {
    if !valid_repo_url(url) {
        return Err("repo_url_invalid: only HTTPS GitHub, GitLab or Bitbucket repository URLs are accepted".into());
    }
    if let Some(c) = commit {
        if !valid_commit(c) {
            return Err("commit_invalid: expected a 7 to 40 character lowercase hex sha".into());
        }
    }
    let dir = std::env::temp_dir().join(format!("covenant-verify-{}-{}", std::process::id(), now_secs()));
    let home = dir.with_extension("home");
    fs::create_dir_all(&home).map_err(|e| format!("repo_unreachable: cannot make a work directory ({e})"))?;
    let dir_s = dir.to_string_lossy().to_string();
    match commit {
        Some(c) => {
            run_git(&["init", "-q", &dir_s], &home, 120_000)?;
            // The shallow fetch is the cheap path: one object, and only when the
            // host will hand over a commit by id. A short sha cannot be fetched
            // that way, and some hosts refuse it outright, so the fallback fetches
            // the history and checks the same commit out. Still pinned, just not
            // cheap.
            match run_git(&["-C", &dir_s, "fetch", "--depth", "1", url, c], &home, 120_000) {
                Ok(_) => {
                    run_git(&["-C", &dir_s, "checkout", "-q", "--detach", "FETCH_HEAD"], &home, 120_000)?;
                }
                Err(_) => {
                    run_git(&["-C", &dir_s, "fetch", "--tags", url], &home, 240_000)?;
                    run_git(&["-C", &dir_s, "checkout", "-q", "--detach", c], &home, 120_000).map_err(|e| {
                        format!("commit_not_found: {c} is not in this repository ({e})")
                    })?;
                }
            }
        }
        None => {
            run_git(&["clone", "--depth", "1", "--single-branch", url, &dir_s], &home, 120_000)?;
        }
    }
    Ok(CloneGuard { dir })
}

// ─── plan ───────────────────────────────────────────────────

const ASSERTION_FLOOR: usize = 12;
const EXECUTED_TEST_FLOOR: usize = 3;
/// Logic lines inside function and method bodies, not every source line. A size
/// floor passed a file of exported constants and refused a small complete
/// module; the measure has to be the logic, and it has to be logic the suite
/// touches. Same floor as the TypeScript engine's REVIEWABLE_LOGIC_FLOOR.
const REVIEWABLE_LOGIC_FLOOR: usize = 20;
const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
/// pytest is launched by us, from the verifier's own bootstrap, so the tree
/// cannot replace the plugin that reports what ran.
const PYTEST_BOOTSTRAP: &str = "import os,sys\nsys.path[:0]=[p for p in ('src','.') if os.path.isdir(p)]\nimport pytest\nraise SystemExit(pytest.main(['-q','--no-header','-p','no:cacheprovider','-p','covenant_pytest_plugin']))";

/// The engine's pytest plugin, shipped by the binary so the two credit python the same way.
///
/// It writes one JSON line per test to the verifier's pipe as the test finishes, which is
/// before any sessionfinish hook can kill the process - so a tree that calls os._exit in
/// conftest still reports the tests it ran. The summary line it used to be counted from is
/// printed after those hooks, which is why one tree was enough to make the count zero.
const PYTEST_PLUGIN_PY: &str = r#""""pytest plugin that streams per-test results to the verifier's pipe."""
import json
import os

FD = int(os.environ.get("COVENANT_EVIDENCE_FD", "3"))
TOKEN = os.environ.get("COVENANT_EVIDENCE_TOKEN", "")
COUNTS = {"total": 0, "passed": 0, "failed": 0, "skipped": 0}


def emit(event):
    try:
        os.write(FD, (json.dumps(dict(v=1, k=TOKEN, **event)) + "\n").encode())
    except Exception:
        pass


def pytest_runtest_logreport(report):
    if report.when == "call" or (report.when == "setup" and report.outcome == "skipped"):
        if report.outcome == "passed":
            status = "pass"
        elif report.outcome == "skipped":
            status = "skip"
        else:
            status = "fail"
        COUNTS["total"] += 1
        COUNTS["passed" if status == "pass" else "skipped" if status == "skip" else "failed"] += 1
        emit({"t": "case", "id": report.nodeid, "status": status, "ms": int(report.duration * 1000)})


def pytest_sessionfinish(session, exitstatus):
    emit({"t": "end", **COUNTS})
"#;

const ARTEFACT_EXTS: &[&str] = &["map", "class", "o", "obj", "wasm", "d.ts", "rlib", "a", "so", "dylib", "pdb", "js", "mjs", "cjs", "pyc"];
const OUTPUT_DIRS: &[&str] = &["dist", "build", "out", "target", "classes", "lib", "artifacts"];
const TEST_DIRS: &[&str] = &["test", "tests", "__tests__", "spec", "e2e", "integration", "__integration__", "__e2e__"];

#[derive(Clone)]
struct Step {
    cmd: String,
    args: Vec<String>,
    network: bool,
    optional: bool,
    /// Directories this step needs writable inside the sandbox: a virtualenv, a
    /// wheelhouse, a module cache. Without them the interpreter the verifier just
    /// created is not there when the step runs.
    binds: Vec<PathBuf>,
    /// Directories it may read but not write.
    ro_binds: Vec<PathBuf>,
    /// Environment the step needs inside the sandbox, set there because the
    /// namespace starts empty.
    env: Vec<(String, String)>,
}

fn step(cmd: &str, args: Vec<String>) -> Step {
    Step { cmd: cmd.to_string(), args, network: false, optional: false, binds: Vec::new(), ro_binds: Vec::new(), env: Vec::new() }
}

impl Step {
    fn label(&self) -> String {
        if self.args.is_empty() {
            self.cmd.clone()
        } else {
            format!("{} {}", self.cmd, self.args.join(" "))
        }
    }
}

/// One test command, with the family and the reporter it is judged by.
///
/// A plan's test step used to be a single `Step`, and the family came from the plan.
/// The shape is a list now so a command that resolves to several runs (a workspace
/// chain) has somewhere to go without the test path assuming one - and every tree
/// still produces a list of one, which is what makes this change inert.
struct PlannedTest {
    step: Step,
    family: Family,
    /// The reporter the verifier supplied for this command, when it supplied one. A
    /// command that carries its own reporter is refused before it runs, so this is
    /// always the verifier's.
    reporter: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Family {
    NodeTap,
    Pytest,
    /// `go test -json`: one event per test, so a name, a skip and a package that
    /// never compiled are each readable instead of guessed from a summary line.
    GoJson,
    /// `cargo test`: libtest prints one `test NAME ... ok` line per test and a
    /// `test result: ok. 3 passed; 0 failed` summary. Without this arm the tally
    /// read the TAP reader, which looks for `# pass N`, so a crate whose three
    /// tests passed counted as zero executed - and the engine said 3 while the
    /// binary said 0 on the same output.
    Cargo,
    /// `jest --json`: the runner's own machine-readable report, not its printed
    /// summary. The tree can print anything; it cannot make jest report tests that
    /// jest did not run.
    JestJson,
    /// `mocha --reporter json`, the same rule for the other runner.
    MochaJson,
    /// `vitest run --reporter=json`, the same rule again.
    VitestJson,
    Other,
}

impl Family {
    /// The family's name, spelled the way the engine's plan spells it.
    ///
    /// The zero-executed name carries this so a row read from either side says the same
    /// thing about the same tree; a name that only one engine can produce is a row
    /// difference waiting to be explained as a disagreement.
    fn name(self) -> &'static str {
        match self {
            Family::NodeTap => "node-tap",
            Family::Pytest => "pytest",
            Family::GoJson => "go",
            Family::Cargo => "cargo",
            Family::JestJson => "jest",
            Family::MochaJson => "mocha",
            Family::VitestJson => "vitest",
            Family::Other => "other",
        }
    }
}

struct Plan {
    /// A test command the plan could not resolve to something it will run, with the
    /// reason. A refusal by name, so a tree whose script assembles other scripts is
    /// told what could not be resolved rather than run blind.
    test_refusal: Option<String>,
    /// The make file this plan was built from, when it is a make plan.
    ///
    /// Carried rather than looked up again: the recipe gate has to read the file make
    /// would build, and a second lookup agrees with the first only by where the code
    /// sits. A tree with more than one make file is judged against the one the plan
    /// was built from, whatever else is beside it.
    make_file: Option<&'static str>,
    ecosystem: &'static str,
    family: Family,
    install: Vec<Step>,
    build: Option<Step>,
    test: Option<Step>,
    build_script: Option<String>,
    test_script: Option<String>,
    rejected_spec: Option<String>,
    /// An ecosystem this verifier cannot build. Refused rather than failed.
    unsupported: Option<String>,
    /// An ecosystem it can build, but the toolchain is not on this host.
    missing_toolchain: Option<String>,
    /// The host has this ecosystem's toolchain, but the tree's own manifest
    /// proves it needs a newer one and this run cannot fetch it.
    toolchain_too_old: Option<ToolchainTooOld>,
    /// The tree's own cargo config names a program cargo would run during the
    /// fetch - the one step with the network - so it is refused rather than run.
    fetch_command: Option<String>,
    /// A plan that exists but cannot be attempted in this run: a crate that
    /// declares dependencies, in a run that does not install them. The tree is
    /// not at fault and neither is the toolchain, so it is not a failure.
    dependencies_unavailable: Option<String>,
}

/// A toolchain the host has but which is provably older than the floor the tree
/// declares. Both versions are recorded, because the refusal is only honest if a
/// reader can see the comparison it rests on.
#[derive(Clone, Debug)]
struct ToolchainTooOld {
    manifest: String,
    required: String,
    found: String,
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn script_of(pkg: &serde_json::Value, name: &str) -> Option<String> {
    pkg.get("scripts")
        .and_then(|s| s.get(name))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// The names GNU make itself reads, in the order it reads them.
///
/// make looks for `GNUmakefile`, then `makefile`, then `Makefile`, and builds the first
/// one it finds; the others are not read at all. Looking only for `Makefile` is not a
/// narrower rule, it is a different one: a tree that names its make file either of the
/// other two ways gets no plan at all, and silently - nothing is refused, the plan
/// simply is not detected, and the tree falls through to no ecosystem with no test
/// command. The order here is make's, so it is not ours to choose, and the three names
/// are not interchangeable: a tree with more than one is a make tree whose file is the
/// first of these that exists.
const MAKE_FILES: [&str; 3] = ["GNUmakefile", "makefile", "Makefile"];

/// The name of this tree's make file, in make's own order.
fn make_file_name(root: &Path) -> Option<&'static str> {
    MAKE_FILES.into_iter().find(|name| root.join(name).is_file())
}

fn detect_plan(root: &Path, files: &[String], allow_install: bool) -> Plan {
    // The rule, and it is one sentence: a manifest beats a build convenience file.
    //
    // A Makefile is how a project builds, not what it is, so it is read last, after
    // every manifest that names an ecosystem. A tree with a go.mod and a Makefile is a
    // Go project with a convenience Makefile; reading the Makefile first scored go-gin
    // as a make tree with no build step - 9/fail against the engine's 39/fail, with
    // its `go mod download` never run - and that was the whole of a divergence we had
    // recorded as an install problem. Two engines that disagree about what a tree IS
    // will disagree about everything after it.
    //
    // The order below is the engine's, manifest by manifest, so the rule holds the
    // same way in both: go.mod, Cargo.toml, pom/gradle, package.json, python, Makefile.
    if files.iter().any(|f| f == "go.mod") {
        return go_plan(root, allow_install);
    }
    if files.iter().any(|f| f == "Cargo.toml") {
        return cargo_plan(root, allow_install);
    }
    for (file, name) in [
        ("pom.xml", "maven"),
        ("build.gradle", "gradle"),
        ("build.gradle.kts", "gradle"),
    ] {
        if files.iter().any(|f| f == file) {
            let ecosystem = match name {
                "cargo" => "rust",
                _ => "java",
            };
            return Plan {
                make_file: None,
                ecosystem,
                family: Family::Other,
                install: Vec::new(),
                build: None,
                test: None,
                build_script: None,
                test_script: None,
                rejected_spec: None,
                unsupported: Some(name.to_string()),
                test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
                dependencies_unavailable: None,
            };
        }
    }
    if files.iter().any(|f| f == "package.json") {
        return node_plan(root, files, allow_install);
    }
    if files.iter().any(|f| f == "pyproject.toml" || f == "setup.py" || f == "setup.cfg")
        || files.iter().any(|f| f.ends_with(".py"))
    {
        return python_plan(root, allow_install);
    }
    if let Some(make_file) = make_file_name(root) {
        let text = fs::read_to_string(root.join(make_file)).unwrap_or_default();
        if text.lines().any(|l| l.starts_with("test:")) {
            let has_build = text.lines().any(|l| l.starts_with("build:"));
            return Plan {
                make_file: Some(make_file),
                ecosystem: "make",
                family: Family::Other,
                install: Vec::new(),
                build: if has_build { Some(step("make", vec!["build".into()])) } else { None },
                test: Some(step("make", vec!["test".into()])),
                build_script: None,
                test_script: Some("make test".into()),
                rejected_spec: None,
                unsupported: None,
                test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
                dependencies_unavailable: None,
            };
        }
    }
    Plan {
        make_file: None,
        ecosystem: "none",
        family: Family::Other,
        install: Vec::new(),
        build: None,
        test: None,
        build_script: None,
        test_script: None,
        rejected_spec: None,
        unsupported: None,
        test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
                dependencies_unavailable: None,
    }
}

fn node_plan(root: &Path, files: &[String], allow_install: bool) -> Plan {
    let pkg = read_json(&root.join("package.json"));
    let has_deps = pkg
        .as_ref()
        .map(|p| {
            ["dependencies", "devDependencies"]
                .iter()
                .any(|k| p.get(*k).and_then(|v| v.as_object()).map(|o| !o.is_empty()).unwrap_or(false))
        })
        .unwrap_or(false);
    let lock = ["package-lock.json", "npm-shrinkwrap.json"].iter().any(|f| root.join(f).is_file());
    // A bind whose source does not exist makes bwrap refuse the whole run:
    // "Can't find source path /tmp/covenant-venv-..." and exit 1, with nothing
    // executed. An install the engine refuses never creates the venv, so the
    // bind list has to follow what is actually there rather than what the plan
    // intended to make.
    let mut install = Vec::new();
    if allow_install && has_deps {
        // Fetch with lifecycle scripts off, then rebuild offline: a postinstall
        // never gets the network.
        let mut fetch = step(
            "npm",
            if lock {
                vec!["ci".into(), "--ignore-scripts".into(), "--no-audit".into(), "--no-fund".into()]
            } else {
                vec!["install".into(), "--ignore-scripts".into(), "--no-audit".into(), "--no-fund".into()]
            },
        );
        fetch.network = true;
        install.push(fetch);
        let mut rebuild = step("npm", vec!["rebuild".into(), "--offline".into(), "--no-audit".into(), "--no-fund".into()]);
        rebuild.optional = true;
        install.push(rebuild);
    }

    let build_script = pkg.as_ref().and_then(|p| script_of(p, "build"));
    let mut test_script = pkg.as_ref().and_then(|p| script_of(p, "test"));
    // One hop of script resolution: `npm run test:unit` names a script, and that
    // script's command is what runs - so the verifier supplies its reporter for the
    // real runner instead of running npm blind. Resolution is exactly one hop. A
    // second hop, a script that assembles other scripts, and a name that is not in
    // package.json are each refused by name with what could not be resolved; a tree
    // whose command cannot be read is not run on the strength of its exit code.
    let mut test_refusal: Option<String> = None;
    if let Some(script) = test_script.clone() {
        if let Some(rest) = script.trim().strip_prefix("npm run ") {
            let name = rest.split_whitespace().next().unwrap_or("").to_string();
            if !name.is_empty() && name != "test" {
                match pkg.as_ref().and_then(|p| script_of(p, &name)) {
                    None => {
                        test_refusal = Some(format!(
                            "the test script runs `npm run {name}`, and package.json has no script named {name}"
                        ));
                    }
                    Some(body) => {
                        let trimmed = body.trim().to_string();
                        if let Some(second) = trimmed.strip_prefix("npm run ") {
                            let other = second.split_whitespace().next().unwrap_or("");
                            test_refusal = Some(format!(
                                "the test script runs `npm run {name}`, which runs `npm run {other}`: two hops of script resolution, and this verifier follows one"
                            ));
                        } else if trimmed.contains("&&") || trimmed.contains(';') {
                            test_refusal = Some(format!(
                                "the test script runs `npm run {name}`, whose body assembles other commands (`{trimmed}`), and this verifier does not follow a chain"
                            ));
                        } else {
                            test_script = Some(trimmed);
                        }
                    }
                }
            }
        }
    }

    // No suite at the root: a workspace package's own suite is still the
    // project's suite, so look one level down before giving up.
    if test_script.is_none() {
        let mut nested: Vec<String> = files
            .iter()
            .filter(|f| f.ends_with("/package.json") && f.split('/').count() == 2)
            .cloned()
            .collect();
        nested.sort();
        for rel in nested {
            let sub = root.join(rel.trim_end_matches("/package.json"));
            let subpkg = read_json(&sub.join("package.json"));
            if let Some(t) = subpkg.as_ref().and_then(|p| script_of(p, "test")) {
                let sub_build = subpkg.as_ref().and_then(|p| script_of(p, "build"));
                let sub_s = sub.to_string_lossy().to_string();
                return Plan {
                    make_file: None,
                    ecosystem: "node",
                    family: family_of(&t),
                    install,
                    build: if sub_build.is_some() {
                        Some(step("npm", vec!["run".into(), "build".into(), "--prefix".into(), sub_s.clone()]))
                    } else {
                        None
                    },
                    test: Some(step("npm", vec!["test".into(), "--prefix".into(), sub_s])),
                    build_script: sub_build,
                    test_script: Some(t),
                    rejected_spec: None,
                    unsupported: None,
                    test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
                dependencies_unavailable: None,
                };
            }
        }
    }

    let build = match &build_script {
        Some(_) => Some(step("npm", vec!["run".into(), "build".into()])),
        None => {
            // No build script is not the same as nothing to compile: for plain
            // JavaScript the ecosystem's compile step is a parse check.
            let js: Vec<String> = files
                .iter()
                .filter(|f| (f.ends_with(".js") || f.ends_with(".mjs") || f.ends_with(".cjs")) && !is_test(f))
                .take(200)
                .cloned()
                .collect();
            if js.is_empty() {
                None
            } else {
                let mut args = vec![
                    "-c".to_string(),
                    "for f in \"$@\"; do node --check \"$f\" || { echo \"syntax error: $f\"; exit 1; }; done".to_string(),
                    "sh".to_string(),
                ];
                args.extend(js);
                Some(step("sh", args))
            }
        }
    };

    let mut test = match &test_script {
        // The verifier owns the reporter: a suite that prints its own summary is
        // not evidence of anything.
        Some(t) if t.starts_with("node --test") => {
            Some(step("node", vec!["--test".into(), "--test-reporter=tap".into()]))
        }
        Some(_) => Some(step("npm", vec!["test".into()])),
        None => None,
    };

    // A tree that declares a runner it does not ship runs against the verifier's own
    // toolchain: the question is whether the code works, not whether node_modules was
    // committed. A tree that does ship its dependencies keeps them - the shipped
    // runner is the fallback, not the replacement - and a command that names no
    // runner at all is refused by policy before it gets here.
    let mut dependencies_unavailable: Option<String> = None;
    let mut family_override: Option<Family> = None;
    if let (Some(step_), Some(script)) = (test.as_mut(), test_script.as_deref()) {
        // A readable declaration with no runner of ours to apply means the tree is
        // scored through its declaration, so a runner this binary does not carry is
        // not a gap in the verifier: it is the case the hatch exists for, and ava is
        // the hatch's own first example. Refusing here made that tree inconclusive
        // before the declaration was ever read.
        if read_evidence_declaration(root).is_some() && plan_tests(script, root, make_file_name(root)).is_none() {
            test = None;
        } else if let Some(missing) = uncarried_js_runner(script) {
            dependencies_unavailable = Some(format!(
                "the tree declares {missing}, which this verifier does not carry; it carries {} for javascript, so the suite cannot be run here and is not scored rather than counted as zero",
                js_toolchain_versions()
            ));
            test = None;
        } else if !root.join("node_modules").is_dir() && names_a_js_runner(script) {
            match js_toolchain() {
                Ok(dir) => {
                    let bin = dir.join("node_modules").join(".bin");
                    let modules = dir.join("node_modules");
                    let mut path = bin.to_string_lossy().to_string();
                    path.push_str(":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
                    step_.env.retain(|(k, _)| k != "PATH" && k != "NODE_PATH");
                    step_.env.push(("PATH".into(), path));
                    step_.env.push(("NODE_PATH".into(), modules.to_string_lossy().to_string()));
                    if !step_.ro_binds.contains(&dir) {
                        step_.ro_binds.push(dir.clone());
                    }
                    metrics_note_toolchain(&mut step_.env);
                    // The count comes from the runner's own report, not from its
                    // printed summary, so the verifier runs the runner itself with a
                    // structured reporter. That means the command in the row is not
                    // literally the tree's command, and the row says so.
                    // The tree's own arguments are kept and the reporter flag is
                    // appended. Replacing the whole command judged a different suite
                    // than the tree asked for - `jest test/unit` became the full
                    // suite - which is not the same thing as being strict.
                    let declared_args: Vec<String> = script
                        .split_whitespace()
                        .skip_while(|w| *w != "jest" && *w != "mocha" && *w != "vitest")
                        .skip(1)
                        .map(|w| w.to_string())
                        .collect();
                    let own_reporter = declared_args
                        .iter()
                        .find(|a| a.starts_with("--reporter") || a.starts_with("--reporters") || *a == "--json" || *a == "-R")
                        .cloned();
                    if let Some(flag) = own_reporter {
                        dependencies_unavailable = Some(format!(
                            "the tree declares its own reporter ({flag}), and this verifier will not override a tree's reporter to read its own; the suite is not scored rather than counted from a report it chose"
                        ));
                        test = None;
                    } else if script.split_whitespace().any(|w| w == "jest") {
                        let mut jest_args = declared_args.clone();
                        jest_args.extend(["--json".to_string(), "--silent".to_string()]);
                        let mut substituted = step(&bin.join("jest").to_string_lossy(), jest_args);
                        substituted.env = step_.env.clone();
                        substituted.ro_binds = step_.ro_binds.clone();
                        *step_ = substituted;
                        family_override = Some(Family::JestJson);
                        step_.env.push((
                            "COVENANT_REPORTER_SUBSTITUTED".into(),
                            "jest with the tree's own arguments, plus --json appended for the count".into(),
                        ));
                    } else if script.split_whitespace().any(|w| w == "vitest") {
                        let mut vitest_args = vec!["run".to_string()];
                        vitest_args.extend(declared_args.clone());
                        vitest_args.push("--reporter=json".to_string());
                        let mut substituted = step(&bin.join("vitest").to_string_lossy(), vitest_args);
                        substituted.env = step_.env.clone();
                        substituted.ro_binds = step_.ro_binds.clone();
                        *step_ = substituted;
                        family_override = Some(Family::VitestJson);
                        step_.env.push((
                            "COVENANT_REPORTER_SUBSTITUTED".into(),
                            "vitest run with the tree's own arguments, plus --reporter=json appended for the count".into(),
                        ));
                    } else if script.split_whitespace().any(|w| w == "mocha") {
                        let mut mocha_args = declared_args.clone();
                        mocha_args.extend(["--reporter".to_string(), "json".to_string()]);
                        let mut substituted = step(&bin.join("mocha").to_string_lossy(), mocha_args);
                        substituted.env = step_.env.clone();
                        substituted.ro_binds = step_.ro_binds.clone();
                        *step_ = substituted;
                        family_override = Some(Family::MochaJson);
                        step_.env.push((
                            "COVENANT_REPORTER_SUBSTITUTED".into(),
                            "mocha with the tree's own arguments, plus --reporter json appended for the count".into(),
                        ));
                    }
                }
                Err(reason) => {
                    dependencies_unavailable = Some(reason);
                    test = None;
                }
            }
        }
    }

    Plan {
        make_file: None,
        ecosystem: "node",
        family: family_override.unwrap_or_else(|| family_of(test_script.as_deref().unwrap_or(""))),
        install,
        build,
        test,
        build_script,
        test_script,
        rejected_spec: None,
        unsupported: None,
        test_refusal,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
        dependencies_unavailable,
    }
}

/// Whether a declared test script names a JavaScript runner this binary ships.
fn names_a_js_runner(script: &str) -> bool {
    ["jest", "mocha", "vitest", "jasmine", "ava", "tap"]
        .iter()
        .any(|r| script.split_whitespace().any(|w| w == *r || w.ends_with(&format!("/{r}"))))
        || script.trim() == "npm test"
}

/// Record which runners this row was produced with, in the environment the step runs
/// in, so the row can be traced back to them.
fn metrics_note_toolchain(env: &mut Vec<(String, String)>) {
    env.retain(|(k, _)| k != "COVENANT_JS_TOOLCHAIN");
    env.push(("COVENANT_JS_TOOLCHAIN".into(), js_toolchain_versions().to_string()));
}

fn family_of(script: &str) -> Family {
    if script.contains("node --test") || script.contains("--test") {
        Family::NodeTap
    } else if script.contains("pytest") {
        Family::Pytest
    } else {
        Family::Other
    }
}

/// The test dependencies a Python project declares for itself: names only, and
/// only bare names. A path, wheel or URL can run the deliverable's own build
/// backend, so it is refused rather than installed.
fn python_test_deps(root: &Path) -> (Vec<String>, Option<String>) {
    let toml = fs::read_to_string(root.join("pyproject.toml")).unwrap_or_default();
    let mut found: Vec<String> = Vec::new();
    let mut rejected: Option<String> = None;
    let mut section = String::new();
    let mut collecting = false;

    let mut take = |line: &str, found: &mut Vec<String>, rejected: &mut Option<String>| {
        let mut rest = line;
        while let Some(start) = rest.find(['"', '\'']) {
            let quote = rest.as_bytes()[start] as char;
            let after = &rest[start + 1..];
            let Some(end) = after.find(quote) else { break };
            let raw = after[..end].trim().to_string();
            rest = &after[end + 1..];
            if raw.is_empty() {
                continue;
            }
            let name: String = raw
                .split(|c: char| c.is_whitespace() || "<>=!;[],".contains(c))
                .next()
                .unwrap_or("")
                .to_string();
            if name.is_empty() {
                continue;
            }
            let bare = name.len() <= 81
                && name.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-');
            if !bare {
                if rejected.is_none() {
                    *rejected = Some(raw);
                }
                continue;
            }
            if !found.contains(&name) {
                found.push(name);
            }
        }
    };

    for raw in toml.lines() {
        let line = raw.trim();
        if collecting {
            take(line, &mut found, &mut rejected);
            if line.contains(']') {
                collecting = false;
            }
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line.trim_matches(['[', ']']).to_string();
            continue;
        }
        if section != "dependency-groups" && section != "project.optional-dependencies" {
            continue;
        }
        let Some(eq) = line.find('=') else { continue };
        let key = line[..eq].trim();
        let value = line[eq + 1..].trim();
        if !value.starts_with('[') {
            continue;
        }
        let testish = matches!(key.to_ascii_lowercase().as_str(), "test" | "tests" | "testing" | "dev");
        if !testish {
            continue;
        }
        take(value, &mut found, &mut rejected);
        if !value.contains(']') {
            collecting = true;
        }
    }
    (found, rejected)
}

/// The build requirements a tree declares for itself: `[build-system] requires`.
///
/// The tree is installed into its own environment before its suite runs, because a
/// suite that reads its own package metadata - `importlib.metadata.version`, a
/// `__version__` from the distribution - fails collection when the distribution was
/// never installed, and a collection error reads as a tree with no tests. Installing
/// it with `--no-build-isolation` keeps the build backend off the network, and that
/// only works if the backend the tree names is already in its environment: so the
/// names it declares are fetched into the wheelhouse and installed before the tree is.
///
/// The same bare-name guard as the test dependencies applies, for the same reason: a
/// path, a wheel, a VCS URL or a direct reference in this list would run the tree's
/// own code on the way to building it.
/// The error that stopped a suite from collecting, or null.
///
/// A collection error and a suite that ran and executed nothing both arrive as zero
/// executed tests, and they mean opposite things: one is the tree's test files being
/// unable to import, the other is a suite that genuinely has nothing to run. Counting
/// the first as the second is how pallets/click read as a tree with no tests while its
/// real problem was that its own package metadata was not installed.
///
/// **The predicate is the runner's own exit status, not its prose.** A tree can print
/// "error during collection" - that is text, and text is something the tree controls,
/// which is the same escape as a classifier keyed on a `bwrap:` prefix or a not-found
/// line. pytest publishes the taxonomy this needs:
///
///   exit 0  the suite ran and passed (an all-skipped suite is this: 0 executed, exit 0)
///   exit 1  the suite ran and something failed
///   exit 2  the run was interrupted before it could collect - a collection error
///   exit 5  no tests were collected at all
///
/// so for python the exit status alone separates the three causes. jest, vitest and
/// cargo have no equivalent taxonomy - cargo returns 101 for a failing suite and for a
/// test binary that would not compile - so for those the exit status is a required
/// co-condition (non-zero) and the text match is the fallback, named as such here so a
/// reader knows which runners it applies to and why. The matched line is used for the
/// detail either way: it is evidence in the row, not the decision. The engine keeps the
/// same rule; a divergence here would be a divergence in what the two say about one tree.
fn collection_failure(exit_code: Option<i32>, output: &str, family: Family) -> Option<String> {
    let quote = |patterns: &[&str]| -> Option<String> {
        for line in output.lines() {
            let lower = line.to_lowercase();
            for pattern in patterns {
                if lower.contains(&pattern.to_lowercase()) {
                    let trimmed = line.trim();
                    return Some(trimmed.chars().take(300).collect());
                }
            }
        }
        None
    };
    match family {
        Family::Pytest => {
            if exit_code != Some(2) {
                return None;
            }
            quote(&["error during collection", "ERROR collecting ", "Interrupted: "]).or_else(|| {
                Some("pytest exited 2, which is an interrupted run: it did not collect the suite".into())
            })
        }
        Family::NodeTap | Family::JestJson | Family::MochaJson | Family::VitestJson => {
            if exit_code.unwrap_or(0) == 0 {
                return None;
            }
            quote(&["Test suite failed to run", "Cannot find module", "failed to collect"])
        }
        Family::Cargo => {
            if exit_code.unwrap_or(0) == 0 {
                return None;
            }
            // One pattern, and the test target is part of it: `could not compile ... (test
            // "...")` is cargo's summary for a test binary that did not build. Without
            // `(test` the arm also matched `could not compile \`x\` (lib)`, so a library that
            // did not compile was named as a collection failure on top of the build gate -
            // one defect with two names, which is what the go arm's comment says must not
            // happen. The engine has always required the test target; this is the binary
            // catching up to it rather than a new rule.
            //
            // The engine carried a second pattern for `error[E...]` on a line naming
            // `tests/`, and it is gone from both engines because it cannot fire: cargo's
            // human output puts the error on one line and the `--> tests/...` span on the
            // next, so no single line holds both unless the run asks for
            // `--message-format=short`, which the verifier does not. A pattern that cannot
            // fire claims a capability nobody has seen work, and this tree has spent the day
            // removing them.
            output
                .lines()
                .find(|line| {
                    let lower = line.to_lowercase();
                    lower.contains("could not compile") && lower.contains("(test")
                })
                .map(|line| line.trim().chars().take(300).collect())
        }
        Family::GoJson | Family::Other => None,
    }
}

fn python_build_requires(root: &Path) -> (Vec<String>, Option<String>) {
    let toml = fs::read_to_string(root.join("pyproject.toml")).unwrap_or_default();
    let mut found: Vec<String> = Vec::new();
    let mut rejected: Option<String> = None;
    let mut in_section = false;
    let mut collecting = false;

    let mut take = |line: &str, found: &mut Vec<String>, rejected: &mut Option<String>| {
        let mut rest = line;
        while let Some(start) = rest.find(['"', '\'']) {
            let quote = rest.as_bytes()[start] as char;
            let after = &rest[start + 1..];
            let Some(end) = after.find(quote) else { break };
            let raw = after[..end].trim().to_string();
            rest = &after[end + 1..];
            if raw.is_empty() {
                continue;
            }
            let name: String = raw
                .split(|c: char| c.is_whitespace() || "<>=!;[],".contains(c))
                .next()
                .unwrap_or("")
                .to_string();
            if name.is_empty() {
                continue;
            }
            let bare = name.len() <= 81
                && name.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-');
            if !bare {
                if rejected.is_none() {
                    *rejected = Some(raw);
                }
                continue;
            }
            if !found.contains(&name) {
                found.push(name);
            }
        }
    };

    for raw in toml.lines() {
        let line = raw.trim();
        if collecting {
            take(line, &mut found, &mut rejected);
            if line.contains(']') {
                collecting = false;
            }
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_section = line.trim_matches(['[', ']']) == "build-system";
            continue;
        }
        if !in_section {
            continue;
        }
        let Some(eq) = line.find('=') else { continue };
        if line[..eq].trim() != "requires" {
            continue;
        }
        let value = line[eq + 1..].trim();
        if !value.starts_with('[') {
            continue;
        }
        take(value, &mut found, &mut rejected);
        if !value.contains(']') {
            collecting = true;
        }
    }
    (found, rejected)
}

/// The go toolchain on the host, resolved and mounted the way node's directory
/// is: a toolchain under /usr/local is not on the sandbox PATH, and a build step
/// that cannot find its compiler is not the worker's fault.
/// Where cargo is, on this host.
///
/// `~/.cargo/bin` is not on the default PATH and that is where a rustup install
/// lives, so the shell is asked first and the two CI layouts are the fallback. The
/// TypeScript engine resolves it the same way, for the same reason: on a machine
/// where a crate builds, both engines have to find the toolchain, or one of them
/// reports a project that does not build.
fn cargo_toolchain() -> Option<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    // The same known set the go resolver walks, for the same reason: a toolchain
    // taken from PATH makes the verdict depend on where it ran. `~/.cargo/bin` is
    // where a rustup install lives and is in that list; the two CI layouts are too.
    let candidates: Vec<PathBuf> = known_tool_dirs().into_iter().map(|d| d.join("cargo")).collect();
    for candidate in candidates {
        if let Ok(out) = std::process::Command::new(&candidate).arg("--version").output() {
            if out.status.success() {
                // Not canonicalized, deliberately: a rustup install makes `cargo` a
                // symlink to `rustup`, and resolving it runs rustup under its own
                // name, where `cargo fetch` parses as `rustup fetch` and fails with
                // "invalid value 'fetch' for '[+toolchain]'". The shim's name is
                // part of how the toolchain is selected.
                return Some(candidate);
            }
        }
    }
    None
}

/// Whether a crate names any dependency at all.
///
/// Read from the manifest, not from cargo's output. A crate that declares a
/// dependency cannot be built offline with an empty CARGO_HOME, and that is a fact
/// about the run rather than about the tree - so it belongs in a refusal the plan
/// can carry, not in a string match on a compiler's prose. The sections that can
/// pull a crate in are the dependency sections and the target-specific ones; a
/// `[dependencies.foo]` table counts as one entry, which is what `contains('=')`
/// below would miss, so the table form is caught by its header.
fn crate_declares_dependencies(root: &Path) -> bool {
    let Ok(text) = fs::read_to_string(root.join("Cargo.toml")) else { return false };
    let mut in_deps = false;
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            in_deps = line.starts_with("[dependencies")
                || line.starts_with("[dev-dependencies")
                || line.starts_with("[build-dependencies")
                || (line.starts_with("[target.") && line.contains("dependencies"));
            // `[dependencies.foo]` is a dependency by its header alone.
            if in_deps && line.starts_with("[dependencies.") || line.starts_with("[dev-dependencies.") || line.starts_with("[build-dependencies.") {
                return true;
            }
            continue;
        }
        if in_deps {
            return true;
        }
    }
    false
}

/// Cargo, planned the way go is planned: a verifier-owned cache outside the tree,
/// the toolchain's own directories bound read-only, and the network only on the
/// fetch.
///
/// The dependency question comes first. `cargo build --offline` against an empty
/// CARGO_HOME cannot resolve a single crate, and recording that as a build failure
/// is a verdict neither engine earned - so a crate that declares dependencies in a
/// run that does not install them is refused by name instead.
/// A cargo config in the tree can name a program cargo runs during the fetch.
///
/// The fetch is the only step with the network, and cargo reads `.cargo/config.toml`
/// (or `.cargo/config`) from the tree, so a `credential-provider` there runs a command
/// of the tree's choosing while the network is up - before anything is built, and
/// without the tree having to pass a single test. Cargo's own providers are
/// `cargo:`-prefixed, which means cargo's code rather than the tree's, so those are
/// accepted unchanged; anything else is a program the tree names.
///
/// Only the tree's own root config is read: cargo also reads config from the working
/// directory and its ancestors, and the fetch runs with the tree as its working
/// directory, so the root files are the ones that would take effect here.
///
/// Two other keys name a program, and neither is refused here. `build.rustc-wrapper`
/// and `target.<triple>.runner` are read by cargo during the build and the test, not
/// the fetch - and those steps run without a network namespace: every step is
/// `--unshare-all` and `--share-net` is added only for the four sites that fetch or
/// install (cargo fetch, go mod download, npm ci, pip download). So a tree's own
/// build.rs already runs there, by design, with no network to reach. The fetch is
/// the one step that has both the network and a reason to run something the tree
/// named, which is why the refusal is here and not there.
fn cargo_config_command(root: &Path) -> Option<(String, String)> {
    for name in [".cargo/config.toml", ".cargo/config"] {
        let path = root.join(name);
        let Ok(text) = fs::read_to_string(&path) else { continue };
        for line in text.lines() {
            let line = line.trim();
            if line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else { continue };
            if key.trim() != "credential-provider" {
                continue;
            }
            let value = value.trim();
            // An array is a program and its arguments, so by definition not a built-in.
            if value.starts_with('[') {
                return Some((name.to_string(), value.to_string()));
            }
            let inner = value.trim_matches('"').trim_matches('\'');
            if !inner.starts_with("cargo:") {
                return Some((name.to_string(), inner.to_string()));
            }
        }
    }
    None
}

fn cargo_plan(root: &Path, allow_install: bool) -> Plan {
    let refusal = |reason: String| Plan {
        make_file: None,
        ecosystem: "rust",
        family: Family::Cargo,
        install: Vec::new(),
        build: None,
        test: None,
        build_script: None,
        test_script: None,
        rejected_spec: None,
        unsupported: None,
        test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
        dependencies_unavailable: Some(reason),
    };
    if let Some((file, provider)) = cargo_config_command(root) {
        // A tree that names a program cargo runs during the fetch is refused by name:
        // the fetch is the one step with the network, so this is a tree running code of
        // its own choosing before anything was built, and it is not scored rather than
        // run.
        let mut plan = refusal(format!(
            "the tree's {file} sets `credential-provider = {provider}`, which is a program cargo runs during the fetch - the one step that has the network - so this tree would run code of its own choosing before anything was built"
        ));
        plan.fetch_command = Some(provider);
        return plan;
    }
    let Some(cargo) = cargo_toolchain() else {
        return Plan {
            make_file: None,
            ecosystem: "rust",
            test_refusal: None,
            family: Family::Cargo,
            install: Vec::new(),
            build: None,
            test: None,
            build_script: None,
            test_script: None,
            rejected_spec: None,
            unsupported: None,
            missing_toolchain: Some("cargo".into()),
            toolchain_too_old: None,
            fetch_command: None,
            dependencies_unavailable: None,
        };
    };
    let deps = crate_declares_dependencies(root);
    if deps && !allow_install {
        return refusal("it declares dependencies, and this run does not fetch them, so no crate could be resolved offline".into());
    }
    // cargo runs rustc from PATH, and rustup keeps both shims in one directory: the
    // toolchain is the directory, not the binary. Inside the sandbox HOME is empty,
    // so RUSTUP_HOME has to be named or the proxy cannot choose a toolchain.
    let bin_dir = cargo.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("/usr/local/bin"));
    // An empty RUSTUP_HOME is worse than an unset one: it becomes a bind of the
    // empty path, and bwrap refuses the whole run with "Can't find source path",
    // which reads as a project that does not build.
    let rustup_home = std::env::var("RUSTUP_HOME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        // And a path that is set but absent is worse still: it goes into ro_binds
        // and bwrap aborts the run with "Can't find source path", which reads as a
        // project that does not build.
        .filter(|path| path.is_dir())
        .or_else(|| {
            let home = std::env::var("HOME").ok()?;
            let dir = PathBuf::from(home).join(".rustup");
            dir.is_dir().then_some(dir)
        });
    // The engine's own scheme: one cache root shared with the TypeScript engine, so a
    // warm fetch by either side is found by the other. That sharing is what makes the
    // ordering question visible (a row must not depend on which side ran first), and the
    // commit after this one makes both sides start from the same state.
    let cargo_home = cache_root().join("cargo");
    // A cache this run cannot make is a fact about the host, not about the tree. Without
    // it cargo has nowhere to fetch a crate into, and the build that follows fails with
    // a message about the crate - which is the misattribution this names instead.
    // A cache this run cannot make is a fact about the host, not about the tree: without it
    // cargo has nowhere to fetch a crate into, and the build that follows fails with a message
    // about the crate. Named here, on the install gate, as the environment it is.
    if let Err(e) = fs::create_dir_all(&cargo_home) {
        return refusal(format!(
            "the cargo cache at {} could not be created on this host ({e}), so a dependency could not be fetched for it here",
            cargo_home.display()
        ));
    }
    if let Err(e) = fs::create_dir_all(cargo_home.join("registry")) {
        return refusal(format!(
            "the cargo registry cache at {} could not be created on this host ({e}), so a crate could not be fetched for it here",
            cargo_home.join("registry").display()
        ));
    }
    let mut path = bin_dir.to_string_lossy().to_string();
    path.push_str(":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    let mut env = vec![
        ("CARGO_HOME".to_string(), cargo_home.to_string_lossy().to_string()),
        ("PATH".to_string(), path),
    ];
    let mut toolchain_dirs = vec![bin_dir];
    if let Some(home) = &rustup_home {
        env.push(("RUSTUP_HOME".to_string(), home.to_string_lossy().to_string()));
        toolchain_dirs.push(home.clone());
    }
    let cargo_bin = cargo.to_string_lossy().to_string();
    let mut build = step(&cargo_bin, vec!["build".into(), "--offline".into()]);
    build.ro_binds = toolchain_dirs.clone();
    build.ro_binds.push(cargo_home.clone());
    build.env = env.clone();
    let mut test = step(&cargo_bin, vec!["test".into(), "--offline".into()]);
    test.ro_binds = build.ro_binds.clone();
    test.env = env.clone();
    let mut install = Vec::new();
    if allow_install && deps {
        // Only the fetch has the network. What that window actually contains is
        // worth stating rather than implying: cargo reads `.cargo/config.toml` from
        // the tree, and a credential-provider or registry entry there runs a command
        // of the tree's choosing when a registry challenges - with the network up.
        // It is the same class as an npm install running the tree's postinstall,
        // which the corpus has a case for. The fetch also writes `Cargo.lock` into
        // the tree when there is none, and the tree is writable in every step.
        let mut fetch = step(&cargo_bin, vec!["fetch".into()]);
        fetch.network = true;
        fetch.binds = vec![cargo_home.clone()];
        fetch.ro_binds = toolchain_dirs;
        fetch.env = env;
        install.push(fetch);
    }
    Plan {
        make_file: None,
        ecosystem: "rust",
        family: Family::Cargo,
        install,
        build: Some(build),
        test: Some(test),
        build_script: Some("cargo build --offline".into()),
        test_script: Some("cargo test --offline".into()),
        rejected_spec: None,
        unsupported: None,
        test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
        dependencies_unavailable: None,
    }
}

/// The known locations a toolchain may live in, in the order they are tried.
///
/// The verifier resolves its toolchain from this set and never from PATH. A verifier
/// that takes its compiler from the environment gives a different verdict for the
/// same tree on different machines: on one runner this corpus job had go 1.22.12 on
/// PATH and the Rust job had go 1.21.13, same commit, same cases, and the numbers
/// moved with the job. The TypeScript engine walks this same list in this same
/// order, so a row cannot be comparing two different compilers.
fn known_tool_dirs() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]
        .iter()
        .map(PathBuf::from)
        .collect();
    dirs.push(PathBuf::from("/usr/local/go/bin"));
    dirs.push(PathBuf::from("/usr/lib/go/bin"));
    dirs.push(PathBuf::from(format!("{home}/go/bin")));
    dirs.push(PathBuf::from(format!("{home}/.cargo/bin")));
    dirs.push(PathBuf::from(format!("{home}/.local/bin")));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs.push(PathBuf::from("/usr/local/cargo/bin"));
    dirs
}

fn go_toolchain() -> Option<PathBuf> {
    for dir in known_tool_dirs() {
        let candidate = dir.join("go");
        if candidate.exists() {
            return fs::canonicalize(&candidate).ok();
        }
    }
    None
}

/// The go installation a resolved binary belongs to, when it is not already
/// under a directory the sandbox binds. `/usr/local/go/bin/go` needs nothing;
/// `/opt/hostedtoolcache/go/1.22.0/x64/bin/go` needs its root mounted.
fn go_toolchain_root(go: &Path) -> Option<PathBuf> {
    let root = go.parent()?.parent()?;
    let root = fs::canonicalize(root).ok()?;
    for already in ["/usr", "/usr/local", "/bin", "/sbin", "/lib", "/lib64"] {
        if root.starts_with(already) {
            return None;
        }
    }
    Some(root)
}

/// The `go` directive in go.mod is a floor, not a preference: the module will not
/// build with an older toolchain than the one it names, and go's own remedy is to
/// download a newer one, which a run without network cannot do. When the host's go
/// is provably below that floor the build cannot succeed here for a reason the tree
/// did not cause, so it is refused by name instead of reported as a build failure.
///
/// This holds in both install modes, and the reason is that nothing which could
/// satisfy the floor has the network: the fetch is the only step with it, and the
/// fetch does not run `go build`. A tree whose floor is above the host's go therefore
/// cannot build on that host in either mode, and the cause is the host's toolchain
/// rather than the tree.
///
/// The comparison happens only when both versions are read exactly: a directive this
/// code cannot parse falls through to the build and lets the build answer. A host that
/// meets the floor is never refused, so a tree that fails on a satisfied requirement
/// still reads as an ordinary build failure.
fn go_floor_unmet(go: &std::path::Path, root: &Path) -> Option<ToolchainTooOld> {
    let manifest = fs::read_to_string(root.join("go.mod")).ok()?;
    let required = manifest
        .lines()
        .find_map(|l| l.trim().strip_prefix("go ").map(|v| v.trim().to_string()))
        .filter(|v| v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false))?;
    let out = std::process::Command::new(go).arg("version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout).to_string();
    let found = line
        .split_whitespace()
        .find_map(|w| w.strip_prefix("go").filter(|v| v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)).map(|v| v.to_string()))?;
    if version_at_least(&found, &required) {
        return None;
    }
    Some(ToolchainTooOld { manifest: "go.mod".into(), required, found })
}

/// Numeric component comparison, padded to three parts. An unreadable version on
/// either side answers "at least", because the only safe direction for a refusal is
/// to not make one.
fn version_at_least(found: &str, required: &str) -> bool {
    fn parts(v: &str) -> Vec<u64> {
        v.split(|c: char| c == '.' || c == '-' || c == '+')
            .map_while(|p| p.parse::<u64>().ok())
            .collect()
    }
    let f = parts(found);
    let r = parts(required);
    if f.is_empty() || r.is_empty() {
        return true;
    }
    for i in 0..3 {
        let a = *f.get(i).unwrap_or(&0);
        let b = *r.get(i).unwrap_or(&0);
        if a != b {
            return a > b;
        }
    }
    true
}

fn go_plan(root: &Path, allow_install: bool) -> Plan {
    let Some(go) = go_toolchain() else {
        return Plan {
            make_file: None,
            ecosystem: "go",
            test_refusal: None,
            family: Family::Other,
            install: Vec::new(),
            build: None,
            test: None,
            build_script: None,
            test_script: None,
            rejected_spec: None,
            unsupported: None,
            missing_toolchain: Some("go".into()),
            toolchain_too_old: None,
            fetch_command: None,
            dependencies_unavailable: None,
        };
    };
    if let Some(old) = go_floor_unmet(&go, root) {
        return Plan {
            make_file: None,
            ecosystem: "go",
            test_refusal: None,
            family: Family::Other,
            install: Vec::new(),
            build: None,
            test: None,
            build_script: None,
            test_script: None,
            rejected_spec: None,
            unsupported: None,
            missing_toolchain: None,
            toolchain_too_old: Some(old),
            fetch_command: None,
            dependencies_unavailable: None,
        };
    }
    // GOPATH and the module cache are verifier-owned and read-only while the
    // build runs; the build cache is not, because go must write it, so it stays
    // in the sandbox's own ephemeral HOME. The directory has to exist on the
    // host before it can be bound: a read-only bind of a path that is not there
    // fails the whole sandbox, which reads as a project that did not build.
    let gopath = cache_root().join("go");
    let gomodcache = gopath.join("pkg").join("mod");
    // The module cache has to exist on the host before it can be bound read-only, and a
    // run that cannot make it has no place to put a module: the build would fail as a
    // build. Named here, on the install gate, as the environment it is.
    // The go cache has to exist before it can be bound, and a run that cannot make it has no
    // place to put a module: the build would fail as a build. Named here as the environment it
    // is.
    if let Err(e) = fs::create_dir_all(&gopath) {
        return Plan {
            make_file: None,
            ecosystem: "go",
            test_refusal: None,
            family: Family::Other,
            install: Vec::new(),
            build: None,
            test: None,
            build_script: None,
            test_script: None,
            rejected_spec: None,
            unsupported: None,
            missing_toolchain: None,
            toolchain_too_old: None,
            fetch_command: None,
            dependencies_unavailable: Some(format!(
                "the go cache at {} could not be created on this host ({e}), so a dependency could not be fetched for it here",
                gopath.display()
            )),
        };
    }
    if let Err(e) = fs::create_dir_all(&gomodcache) {
        return Plan {
            make_file: None,
            ecosystem: "go",
            test_refusal: None,
            family: Family::Other,
            install: Vec::new(),
            build: None,
            test: None,
            build_script: None,
            test_script: None,
            rejected_spec: None,
            unsupported: None,
            missing_toolchain: None,
            toolchain_too_old: None,
            fetch_command: None,
            dependencies_unavailable: Some(format!(
                "the go module cache at {} could not be created on this host ({e}), so a module could not be fetched for it here",
                gomodcache.display()
            )),
        };
    }
    // No GOCACHE of its own: the build cache is the sandbox's own ephemeral
    // HOME, thrown away with the run. A shared build cache would be a second
    // dependency source beside the module cache, so the same deliverable could
    // score differently cold than warm, and a verdict that depends on what the
    // verifier happened to verify before is not a verdict. Recompiling the
    // standard library costs about twenty seconds a run; that is the cheaper of
    // the two prices.
    let env = vec![
        ("GOPATH".to_string(), gopath.to_string_lossy().to_string()),
        ("GOMODCACHE".to_string(), gomodcache.to_string_lossy().to_string()),
        // -modcacherw is a hygiene flag, not a performance one: the module cache lives under a
        // root this run created for itself (COVENANT_CACHE_ROOT), so a writable module cache is
        // scoped to a directory nothing else uses, and go's default 0555 directories cannot be
        // deleted - which leaves a per-run root either littered or un-cleanable. Measured on
        // go1.26.6: 0555 without the flag, 0755 with it.
        ("GOFLAGS".to_string(), "-mod=mod -modcacherw".to_string()),
    ];
    // The toolchain has to be inside the sandbox. /usr, /usr/local and the
    // other standard roots are bound by the sandbox itself, but a CI runner
    // installs go under /opt/hostedtoolcache or a versioned directory of its
    // own, and then the build step cannot exec the compiler at all: bwrap exits
    // 1 with nothing on stdout, which reads exactly like a project that does not
    // build. So the toolchain root is resolved on the host and mounted, unless
    // it already lives somewhere the sandbox binds.
    let toolchain = go_toolchain_root(&go);
    let mut ro = vec![gomodcache.clone()];
    if let Some(root) = &toolchain {
        ro.push(root.clone());
    }
    let mut env = env;
    if let Some(root) = &toolchain {
        env.push(("GOROOT".to_string(), root.to_string_lossy().to_string()));
    }
    let mut build = step(&go.to_string_lossy(), vec!["build".into(), "./...".into()]);
    build.ro_binds = ro.clone();
    build.env = env.clone();
    let mut test = step(&go.to_string_lossy(), vec!["test".into(), "./...".into(), "-json".into(), "-count=1".into()]);
    test.ro_binds = ro;
    test.env = env.clone();
    let mut install = Vec::new();
    if allow_install {
        // Only the fetch step has the network, and only the cache is writable.
        let mut fetch = step(&go.to_string_lossy(), vec!["mod".into(), "download".into()]);
        fetch.network = true;
        fetch.binds = vec![gopath];
        fetch.env = env;
        install.push(fetch);
    }
    Plan {
        make_file: None,
        ecosystem: "go",
        family: Family::GoJson,
        install,
        build: Some(build),
        test: Some(test),
        build_script: Some("go build ./...".into()),
        test_script: Some("go test ./... -json".into()),
        rejected_spec: None,
        unsupported: None,
        test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
                dependencies_unavailable: None,
    }
}

fn python_plan(root: &Path, allow_install: bool) -> Plan {
    // The virtualenv holds only third-party tooling and lives outside the tree:
    // inside it, a deliverable could ship .covenant/venv/bin/python.
    // Per run, not per tree: a venv keyed by the tree is found again by the next
    // run, so the same tree proves different things depending on what is left in
    // the temp directory.
    // A scratch directory named by random bytes, not by pid and the clock: two
    // python plans starting in the same second in one process would share a venv,
    // and the first one to finish would delete the other's interpreter. The engine
    // has always named its venv with random bytes; this side now matches it.
    let venv = std::env::temp_dir().join(format!("covenant-venv-{}", random_suffix()));
    // A virtualenv this run could not create is a capability gap on this host, and it
    // used to be thrown away: `let _ =` on both calls, then the plan went on to use a
    // venv/bin/pip that was never made, the bind list silently dropped the venv, and
    // the tree was told its build failed. That is the worst direction to be wrong in -
    // a sandbox limitation reported as a property of the deliverable.
    let mut venv_failure: Option<String> = None;
    // Existence is not usability. A venv whose bin/python is a broken link to an
    // interpreter this host no longer has passes every file check and then fails every
    // command the plan runs with it, which reads as the tree's build failing. The venv is
    // asked to run the two things the plan will ask it to run.
    if allow_install {
        if let Err(why) = venv_is_usable(&venv) {
            if venv.join("bin/python").exists() {
                venv_failure = Some(format!(
                    "the python virtualenv at {} exists but does not work on this host ({why}), so nothing could be installed for it here",
                    venv.display()
                ));
            }
        }
    }
    if allow_install && !venv.join("bin/python").exists() {
        let made_dir = fs::create_dir_all(&venv).is_ok();
        // A venv command that hangs blocks the binary with no way out; the engine gives
        // it 120 seconds and this gives it the same, so a hung python3 on this host is a
        // named refusal rather than a run that never returns.
        let made_venv = made_dir && run_host_with_timeout(
            std::process::Command::new("python3").arg("-m").arg("venv").arg(&venv),
            std::time::Duration::from_secs(120),
        );
        if !made_venv || !venv.join("bin/python").exists() {
            venv_failure = Some(format!(
                "a python virtualenv could not be created on this host (python3 -m venv {} did not produce an interpreter), so nothing could be installed for it here, including the pytest this verifier runs the suite with",
                venv.display()
            ));
        }
    }
    // The venv's python is a link to the base interpreter, and pyvenv.cfg records
    // where that lives. The sandbox binds only system paths, so a venv built from a
    // toolcache python cannot import anything inside the namespace: `import pytest`
    // exits 1, the suite reads as zero executed tests, and a tree whose suite runs
    // outside the sandbox is failed inside it. Bind the prefix the venv names.
    let python_prefix: Vec<PathBuf> = fs::read_to_string(venv.join("pyvenv.cfg"))
        .ok()
        .and_then(|cfg| {
            cfg.lines().find_map(|line| {
                let (key, value) = line.split_once('=')?;
                (key.trim() == "home").then(|| PathBuf::from(value.trim()))
            })
        })
        .map(|home| home.parent().map(|p| p.to_path_buf()).unwrap_or(home))
        .into_iter()
        .collect();
    let mut python = venv.join("bin/python").to_string_lossy().to_string();
    // A venv is made before the install is attempted, and an install the engine
    // refuses leaves it empty: `import pytest` then fails and the suite reads as
    // "zero executed tests", which fails a tree whose suite runs perfectly well
    // under the interpreter the plan already used. The engine's own answer for
    // this case is that the suite runs, so the interpreter follows the install.
    // The venv's python is the interpreter, exactly as the engine has it: the
    // install puts pytest there, and a tree whose install never happened is a tree
    // whose build and suite fail by name rather than one that quietly runs under a
    // system python the engine would not have used. A fallback here made the binary
    // disagree with the engine on every case where installation was off.
    let mut prep_failure_without_install: Option<String> = None;
    let (declared, mut rejected) = python_test_deps(root);
    // With installation off and no venv, the suite's runner is not on this host and this
    // run was told not to fetch it. Pointing build and test at a venv that was never made
    // manufactures a failure: the tree is failed for a choice the verifier made. It is
    // refused by name instead, which is what the band should say - the suite could not be
    // given its runner here.
    // A declaration the verifier refuses to install is a fact about the tree's manifest and
    // outranks this one: it is reported first, so a tree whose dependency list the verifier
    // rejects is never described as a runner the run chose not to fetch.
    if !allow_install && rejected.is_none() && !venv.join("bin/python").exists() && venv_failure.is_none() {
        prep_failure_without_install = Some(format!(
            "installation is off for this run and no python environment exists at {}, so the pytest this verifier runs the suite with is not on this host; the suite could not be given its runner here",
            venv.display()
        ));
    }
    let mut deps = vec!["pytest".to_string()];
    for name in declared {
        if !deps.contains(&name) {
            deps.push(name);
        }
    }
    // What the tree needs to be built at all. setuptools and wheel are the floor: a
    // project with a setup.py, or a pyproject that omits [build-system], has no other
    // way to be built. Whatever the tree declares is added to that, and all of it is
    // fetched into the wheelhouse so the tree's own install can run with the network
    // closed. A declaration the verifier will not install outranks the test-dependency
    // one only when that one is absent, so the refusal names whichever came first.
    let (build_declared, build_rejected) = python_build_requires(root);
    if rejected.is_none() {
        rejected = build_rejected.map(|spec| format!("[build-system] requires \"{spec}\""));
    }
    let mut build_deps = vec!["setuptools".to_string(), "wheel".to_string()];
    for name in build_declared {
        if !build_deps.contains(&name) {
            build_deps.push(name);
        }
    }
    // The same cache root the engine uses: wheels fetched by one engine are found
    // by the other, and a warm cache means a run that needs no network behaves the
    // same in both. A private wheelhouse made this binary install pytest from the
    // network every time, and where that fails the venv has no pytest at all.
    let wheelhouse = cache_root().join("wheels");
    // A wheelhouse this run cannot make is a host limitation with the same shape as the
    // venv above: pip would have nowhere to download into, and the install would fail as
    // the tree's fault. A bind of a directory that does not exist fails the whole run,
    // and pip would create it only inside the namespace, where the next step cannot see
    // it - so the directory is made here, and its failure is named here.
    let mut prep_failure: Option<String> = None;
    // Made whether or not this run may install, because the engine makes it either way:
    // gating it here meant a poisoned wheels path refused the engine and left the binary
    // running the tree normally, which is one shim and two documents.
    if let Err(e) = fs::create_dir_all(&wheelhouse) {
        prep_failure = Some(format!(
            "the wheels cache at {} could not be created on this host ({e}), so a dependency could not be fetched for it here",
            wheelhouse.display()
        ));
    }
    // A bind whose source does not exist makes bwrap refuse the whole run:
    // "Can't find source path /tmp/covenant-venv-..." and exit 1 with nothing
    // executed. An install the engine refuses never creates the venv, so the bind
    // list follows what is actually there rather than what the plan intended.
    let venv_bind: Vec<PathBuf> = if venv.exists() { vec![venv.clone()] } else { Vec::new() };
    let mut install = Vec::new();
    if allow_install {
        let pip = venv.join("bin/pip").to_string_lossy().to_string();
        // Two steps, and the split is the point: the download has the network, and the
        // install does not. (See "What the sandbox exposes" in conformance/README.md for
        // what a process with that network can actually reach, and why the one window
        // that runs a dependency's metadata hook is acceptable: nothing of the
        // operator's is inside the namespace, so the only content it could send is the
        // tree's own.) The install is the step that runs a package's PEP 517 build
        // backend - the tree's own Python, from pyproject.toml or setup.py - so the
        // backend runs with the network namespace unshared. The one caveat, recorded
        // rather than implied: `pip download` prepares metadata for an sdist, which can
        // execute the backend's metadata hook while the network is up.
        let mut download = vec!["download".to_string(), "-q".into(), "-d".into(), wheelhouse.to_string_lossy().to_string()];
        download.extend(deps.clone());
        for name in &build_deps {
            if !download.contains(name) {
                download.push(name.clone());
            }
        }
        let mut dl = step(&pip, download);
        dl.network = true;
        // The virtualenv is the interpreter this step runs, so it has to be in the
        // namespace; the wheelhouse is where the next step finds the wheels.
        dl.binds = vec![wheelhouse.clone()];
        // The engine keeps pip's cache under the same root; without it every run
        // re-downloads and a run that cannot reach the index has no wheels.
        dl.env.push(("PIP_CACHE_DIR".into(), cache_root().join("pip").to_string_lossy().to_string()));
        dl.ro_binds = venv_bind.clone();
        install.push(dl);
        let mut local = vec![
            "install".to_string(),
            "-q".into(),
            "--no-index".into(),
            "--find-links".into(),
            wheelhouse.to_string_lossy().to_string(),
        ];
        local.extend(deps.clone());
        for name in &build_deps {
            if !local.contains(name) {
                local.push(name.clone());
            }
        }
        let mut local_step = step(&pip, local);
        local_step.binds = venv_bind.clone();
        local_step.ro_binds = vec![wheelhouse.clone()];
        install.push(local_step);
        // The tree itself, into the environment its suite runs in. Until this step
        // existed, only the dependency set was installed and the tree never was: a
        // suite that asks the distribution for its own version then fails collection,
        // and a collection error was counted as a suite that executed nothing - so a
        // real project with a real suite read as a tree with no tests. Measured on
        // pallets/click at its pinned commit: collection died on
        // `importlib.metadata.PackageNotFoundError: No package metadata was found for
        // click` before this step, and the same bootstrap ran 2434 tests after it.
        //
        // The flags each do one job. --no-index --find-links keeps the network closed
        // exactly as the dependency step does, so this adds no new network posture.
        // --no-build-isolation means the backend comes from the environment built
        // above rather than from the index, which is what makes a closed network
        // workable and stops a tree pulling anything during its own build.
        // --no-deps because the dependencies are already installed and re-resolving
        // would let pip move them under the run. Non-editable because editable is a
        // developer convenience that depends on the backend supporting it, and the
        // verifier is not a developer: it wants the metadata, produced the standard
        // way.
        let mut tree_install = step(
            &pip,
            vec![
                "install".into(),
                "-q".into(),
                "--no-index".into(),
                "--find-links".into(),
                wheelhouse.to_string_lossy().to_string(),
                "--no-build-isolation".into(),
                "--no-deps".into(),
                ".".into(),
            ],
        );
        tree_install.binds = venv_bind.clone();
        tree_install.ro_binds = vec![wheelhouse.clone()];
        install.push(tree_install);
    }
    let mut build = step(&python, vec!["-m".into(), "compileall".into(), "-q".into(), ".".into()]);
    build.binds = venv_bind.clone();
    let mut test = step(&python, vec!["-c".into(), PYTEST_BOOTSTRAP.into()]);
    test.binds = venv_bind.clone();
    // The same command the engine runs, including the plugin the verifier ships:
    // the engine's mutation baseline and its suite gate both carry PYTHONPATH and
    // the evidence directory, and without them the binary's pytest run started
    // where the engine's did not, so the two disagreed on whether the suite could
    // be used at all.
    if let Ok(evidence) = evidence_dir() {
        test.ro_binds.push(evidence.clone());
        test.env.push(("PYTHONPATH".into(), evidence.to_string_lossy().to_string()));
    }
    for python_step in install.iter_mut().chain([&mut build, &mut test]) {
        for prefix in &python_prefix {
            if prefix.exists() {
                python_step.ro_binds.push(prefix.clone());
            }
        }
    }
    Plan {
        make_file: None,
        ecosystem: "python",
        family: Family::Pytest,
        install,
        build: Some(build),
        test: Some(test),
        build_script: Some("python -m compileall".into()),
        test_script: Some("pytest".into()),
        rejected_spec: rejected,
        unsupported: None,
        test_refusal: None,
        missing_toolchain: None,
        toolchain_too_old: None,
        fetch_command: None,
        // Either the virtualenv or the wheel cache could not be made on this host.
        // Both are the same refusal with a different sentence, so whichever failed first
        // is the one the row names.
        dependencies_unavailable: venv_failure.or(prep_failure).or(prep_failure_without_install),
    }
}

// ─── running ────────────────────────────────────────────────

struct Run {
    ok: bool,
    exit: Option<i32>,
    stdout: String,
    stderr: String,
    output_limit: bool,
    namespaced: bool,
    /// Bind sources skipped because they are empty or absent. A missing mount used
    /// to reach bwrap, which aborts the whole run with "Can't find source path" - a
    /// sandbox condition that reads as a project that does not build. It is a stated
    /// refusal instead.
    missing_binds: Vec<String>,
    /// The sandbox's own home could not be created on this host, so nothing could be run
    /// in it. Carried to the row as an environment error rather than as a step that
    /// failed, which is what a missing HOME used to look like.
    home_failure: Option<String>,
    /// The host could not start a sandbox, and a re-probe agreed.
    ///
    /// A namespace limit is a threshold: at enough concurrency bwrap fails with words
    /// about disk space, every step after it fails the same way, and the rows that fall
    /// are false fails about the tree. This is the verifier's condition, so it must not
    /// reach a score: the host-condition note that every scoring site already routes a
    /// run through files it down the same path a missing sandbox home takes.
    sandbox_failed: bool,
    /// The code the refusal takes when this run is scored. A home the host could not make and
    /// an evidence pipe it could not open are different host conditions, and a consumer
    /// routing on codes should see them as different.
    host_code: Option<&'static str>,
}

/// Everything the deliverable's code touches runs in a namespace: an empty
/// environment, no network, a wall clock, and only the tree writable.
/// What a command printed, bounded: the evidence a finding can cite.
fn record(kind: &'static str, label: &str, run: &Run) -> CommandRecord {
    let mut output = format!("{}{}", run.stdout, run.stderr);
    if output.len() > 2000 {
        let cut = output.len() - 2000;
        output = output[cut..].to_string();
    }
    CommandRecord { kind, cmd: label.to_string(), exit: run.exit, output }
}

/// Twelve random bytes as hex, for naming a scratch directory nothing else shares.
fn random_suffix() -> String {
    use std::io::Read;
    let mut bytes = [0u8; 12];
    match std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)) {
        Ok(()) => bytes.iter().map(|b| format!("{b:02x}")).collect(),
        // A host without /dev/urandom still needs a name: pid plus nanoseconds is
        // weaker, but it is only a scratch path.
        Err(_) => format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ),
    }
}

fn node_binary_dir() -> Option<PathBuf> {
    // The node that runs the verifier is not always under /usr: resolve it on the
    // host, follow the symlink, and mount the directory it really lives in.
    std::process::Command::new("sh")
        .arg("-c")
        .arg("command -v node")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|p| !p.is_empty())
        .map(|p| fs::canonicalize(&p).unwrap_or_else(|_| PathBuf::from(p)))
}

/// The read-only host paths both sandboxes mount.
///
/// One file, `mcp/src/lib/sandbox-binds.json`: the TypeScript sandbox reads it and
/// this engine embeds it with `include_str!`, so the two cannot drift. A path one
/// engine mounts and the other does not is a toolchain that works in one and fails in
/// the other, and that is exactly how the missing `/etc/alternatives` arrived.
#[derive(serde::Deserialize)]
struct SandboxBinds {
    base: Vec<String>,
    optional: Vec<String>,
}

fn sandbox_binds() -> &'static SandboxBinds {
    static BINDS: std::sync::OnceLock<SandboxBinds> = std::sync::OnceLock::new();
    BINDS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../mcp/src/lib/sandbox-binds.json"))
            .expect("sandbox-binds.json is part of the tree and parses")
    })
}

/// The namespace a sandboxed command runs in: an empty environment, no network
/// unless the step needs it, the tree writable, everything else read-only.
fn sandbox_args(
    tree: &Path,
    home: &Path,
    network: bool,
    node_dir: Option<&Path>,
    binds: &[PathBuf],
    ro_binds: &[PathBuf],
) -> (Vec<String>, Vec<String>) {
    let mut args: Vec<String> = vec![
        "--unshare-all".into(),
        "--die-with-parent".into(),
        "--new-session".into(),
        "--clearenv".into(),
    ];
    // The host paths a build may read come from one file, shared with the TypeScript
    // sandbox: `mcp/src/lib/sandbox-binds.json`. When the two engines kept their own
    // lists they drifted - this one mounted /etc/nsswitch.conf and /etc/ld.so.cache
    // and that one did not, so a toolchain that reads either worked here and failed
    // there, and the next reader debugged it as a language problem. That is how the
    // missing /etc/alternatives arrived. One file, embedded at compile time, cannot
    // drift.
    for dir in &sandbox_binds().base {
        args.extend(["--ro-bind".into(), dir.clone(), dir.clone()]);
    }
    if network {
        // Dependency resolution needs the network, so it cannot use the fully
        // unshared namespace, but it still does not get the host's files.
        args.push("--share-net".into());
    }
    // `/etc/alternatives` is not decoration: `/usr/bin/cc` is a symlink through it
    // to the real compiler, and a namespace that binds /usr but not /etc leaves the
    // link dangling - `make: cc: No such file or directory`, which read as a broken
    // C tree rather than as a sandbox that could not see the toolchain. The
    // TypeScript sandbox binds it and its comment names this exact failure.
    for dir in &sandbox_binds().optional {
        if Path::new(dir).exists() {
            args.extend(["--ro-bind".into(), dir.clone(), dir.clone()]);
        }
    }
    if let Some(d) = node_dir {
        for dir in [d.parent().map(|p| p.to_path_buf()), Some(d.to_path_buf())].into_iter().flatten() {
            if dir.exists() && dir != Path::new("/usr") && dir != Path::new("/usr/bin") {
                let dir = dir.to_string_lossy().to_string();
                args.extend(["--ro-bind".into(), dir.clone(), dir]);
            }
        }
    }
    args.extend(["--dev".into(), "/dev".into(), "--proc".into(), "/proc".into(), "--tmpfs".into(), "/tmp".into()]);
    args.extend(["--bind".into(), tree.to_string_lossy().to_string(), tree.to_string_lossy().to_string()]);
    args.extend(["--bind".into(), home.to_string_lossy().to_string(), home.to_string_lossy().to_string()]);
    // A bind whose source is empty or absent is not a mount, it is an abort: bwrap
    // refuses the whole run with "Can't find source path", and every gate then reads
    // a project that did not build. Skip it and say so.
    let mut missing: Vec<String> = Vec::new();
    for (flag, dirs) in [("--bind", binds), ("--ro-bind", ro_binds)] {
        for dir in dirs {
            if dir.as_os_str().is_empty() || !dir.exists() {
                missing.push(dir.to_string_lossy().to_string());
                continue;
            }
            let dir = dir.to_string_lossy().to_string();
            args.extend([flag.into(), dir.clone(), dir]);
        }
    }
    args.extend(["--chdir".into(), tree.to_string_lossy().to_string()]);
    let home_s = home.to_string_lossy().to_string();
    for (k, v) in [
        ("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
        ("HOME", home_s.as_str()),
        ("CI", "true"),
        ("NODE_ENV", "test"),
    ] {
        args.extend(["--setenv".into(), k.into(), v.to_string()]);
    }
    (args, missing)
}

/// Directories an absolute command needs inside the namespace.
///
/// `command_path("npm")` resolves to the host's npm, which on a CI runner lives
/// under a toolcache path the sandbox does not otherwise mount: the command then
/// fails with "bwrap: execvp .../npm: No such file or directory", and a package
/// that would have run is reported as one whose suite does not pass. Whatever
/// absolute command a step names, its own directory travels with it.
fn command_dirs(step: &Step) -> Vec<PathBuf> {
    let path = Path::new(&step.cmd);
    if !path.is_absolute() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Some(mut dir) = path.parent() else { return out };
    // The shallowest existing ancestor: a namespace has no /opt/hostedtoolcache/...,
    // so binding that leaf path leaves the command missing. /opt does exist as a
    // bind target, and the toolcache under it comes with it.
    while let Some(parent) = dir.parent() {
        if parent == Path::new("/") || !parent.exists() {
            break;
        }
        dir = parent;
    }
    // Never the temp root: a venv lives under /tmp, and binding /tmp read-only
    // after the venv's writable bind shadows it, so pip then fails with "Read-only
    // file system" on the venv's own site-packages.
    let skip = [
        "/", "/usr", "/usr/bin", "/bin", "/sbin", "/lib", "/lib64", "/tmp", "/var", "/etc", "/dev", "/proc", "/sys",
        // A home directory is not a toolchain. On a machine where the toolchain
        // lives under $HOME the walk stops here, and binding /home read-only puts
        // the whole home inside the namespace - with the network up, for a step
        // that has it. A step that needs its own toolchain directories names them.
        "/home", "/root",
    ];
    if dir.exists() && !skip.iter().any(|d| dir == Path::new(d)) {
        out.push(dir.to_path_buf());
    }
    out
}

/// The sandbox's own HOME for one step.
///
/// The path is passed to the step runner as a parameter rather than read from the
/// environment: a tree must not be able to choose where its sandbox home is, and neither
/// should the environment a run happens to inherit. The refusal below is reachable in a
/// test by passing a path no host can create.
fn sandbox_home() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("covenant-rs-{}-{}", std::process::id(), now_secs()))
}

/// A sandbox home this host cannot make is a fact about the host: every step runs in it,
/// so nothing could be run at all. Swallowing this made the first step fail with whatever
/// bwrap said, and the tree was told it did not build.
fn home_failure_run(home: &Path, e: &std::io::Error) -> Run {
    Run {
        ok: false,
        exit: None,
        stdout: String::new(),
        stderr: String::new(),
        output_limit: false,
        namespaced: false,
        missing_binds: Vec::new(),
        sandbox_failed: false,
        home_failure: Some(format!(
            "the sandbox home at {} could not be created on this host ({e}), so nothing could be run in it here",
            home.display()
        )),
        host_code: Some("sandbox_home_unavailable"),
    }
}

/// One host condition, one document. Every site that scores a step's result routes the run
/// through this: without it the same host failure read as inconclusive at one site, a
/// failed tests gate at another and a syntax error at a third, which is three verdicts
/// about a tree that never ran.
fn note_home_failure(run: &Run, environment_error: &mut Option<String>, refusals: &mut Vec<Refusal>) {
    if run.sandbox_failed {
        let said = run.stderr.lines().next().unwrap_or("").trim().to_string();
        let sentence = format!(
            "the sandbox could not start on this host while this step ran ({said}), so nothing this tree did was measured here; it is not scored rather than failed"
        );
        note_host_failure_with(Some(&sentence), Some("sandbox_unavailable"), environment_error, refusals);
        return;
    }
    note_host_failure_with(run.home_failure.as_ref(), run.host_code, environment_error, refusals);
}

/// The same, for a host failure that came back as a sentence rather than as a Run.
fn note_host_failure(said: Option<&String>, environment_error: &mut Option<String>, refusals: &mut Vec<Refusal>) {
    note_host_failure_with(said, None, environment_error, refusals);
}

/// The same, when the run knows which host condition it hit.
fn note_host_failure_with(
    said: Option<&String>,
    host_code: Option<&'static str>,
    environment_error: &mut Option<String>,
    refusals: &mut Vec<Refusal>,
) {
    let Some(said) = said else { return };
    if environment_error.is_none() {
        *environment_error = Some(said.clone());
        refusals.push(Refusal {
            code: host_code.unwrap_or("sandbox_home_unavailable"),
            detail: said.clone(),
            path: None,
            line: None,
        });
    }
}

/// A run bwrap refused rather than a suite that failed. An exit status separates a process
/// that never spawned from one that exited; it does not separate a suite that ran from a
/// sandbox that aborted before the command started. Two facts in the Run do: a mount it could
/// not make leaves the missing-mount list non-empty, and those two are the whole of it: both
/// are facts this verifier sets itself, and nothing the tree writes reaches this decision.
fn sandbox_refused_the_run(run: &Run) -> Option<String> {
    if let Some(said) = &run.home_failure {
        return Some(said.clone());
    }
    if !run.missing_binds.is_empty() {
        return Some(format!(
            "a directory this run must mount is missing on this host ({}), so the command could not start",
            run.missing_binds.join(", ")
        ));
    }
    // Nothing from stderr, in any shape. bwrap's abort and the command's own output are the
    // same stream, both inherited by the child, so every line there is written by whoever
    // wrote the tree: a "bwrap:" prefix bought 45 for one string, and so did a
    // "command not found" line once that replaced it. Only the two facts above are set by the
    // verifier itself.
    //
    // The trade, chosen deliberately: a genuine bwrap abort during the probe now reads as a
    // mutant caught, which is the over-credit direction. It needs a host that degrades
    // mid-probe - rare, and not something a tree can arrange by printing text - whereas a
    // stderr arm let any tree buy 45 for one line. A rare leak nobody can steer beats a
    // trivial one anybody can. The unforgeable fix is a marker the sandbox creates before it
    // execs the command, which is a payload change to every sandboxed run and belongs in its
    // own change rather than here.
    //
    // That was the position, and it is still right about the prefix: a prefix match on its own
    // decides nothing. What changed is that a prefix match is no longer the thing that
    // decides. A namespaced step that fails with bwrap's own error now drops the cached probe
    // and asks again - see the sandbox-failure predicate below - and the answer to the second
    // probe is what files a refusal. On a healthy host the probe passes, the prefix buys
    // nothing, and the failure is scored as the command's exactly as it was before; only a
    // host that cannot start a namespace twice files anything, and no tree can arrange that
    // from stderr. The marker is still the eventual answer, because it would make the question
    // unforgeable rather than unprofitable to forge; the re-probe is what makes the prefix
    // safe until then.
    None
}

/// The host could not start a sandbox, and the re-probe agrees.
///
/// This reads the bwrap prefix, which the older sandbox-refusal predicate deliberately
/// does not, and the difference is the re-probe. That function's objection was that a prefix is a
/// line the tree can print: a suite that wrote `bwrap: ...` and exited non-zero bought
/// itself an inconclusive row for one string. The re-probe is what closes that - on a
/// healthy host the probe passes, so the prefix buys nothing and the failure is scored as
/// the command's, exactly as before. Only a host that genuinely cannot start a namespace
/// twice files this, and a tree cannot arrange that from stderr.
///
/// One re-probe per scoring run, not one per step: a host that is out of slots would
/// otherwise pay a five-second probe on every command of every case. The probe is
/// deliberately not cached - the run stays namespaced, so the next step is attempted in
/// the same sandbox and files the same condition instead of quietly running the
/// deliverable's code unsandboxed.
/// Did bwrap fail to make a namespace, rather than fail to run the command?
///
/// `bwrap: ` alone is too wide: bwrap reports a command it cannot exec with the same prefix -
/// `bwrap: execvp .../pytest: No such file or directory` is a fact about the tree's own venv,
/// and reading it as a dead host would turn a legitimate refusal into the verifier's condition.
/// The namespace failure names the namespace, so the first line has to contain that word.
///
/// This is the narrower of two guards, and the reason there are two: a probe answer is a fact
/// about the host at one moment, and this is a fact about the string. If bwrap ever rewords the
/// message the match stops firing, and the failure mode is the pre-existing one - a
/// namespace failure under contention scores as a command failure - rather than a false
/// refusal, which is the direction that costs a tree its verdict.
fn sandbox_namespace_failure(stderr: &str) -> bool {
    let first = stderr.lines().next().unwrap_or("");
    first.starts_with("bwrap: ") && first.contains("namespace")
}

fn sandbox_failed_the_run(stderr: &str, status: Option<std::process::ExitStatus>, missing_binds: &[String]) -> bool {
    if !missing_binds.is_empty() || status.map(|s| s.success()).unwrap_or(true) {
        return false;
    }
    if !sandbox_namespace_failure(stderr) {
        return false;
    }
    // The probe's ANSWER is what is remembered, not a budget of probes. A prefix is not only
    // a host failure: bwrap reports a command it cannot exec the same way, so a tree whose
    // venv binary is missing fails with "bwrap: execvp ...: No such file or directory" and a
    // budget that had already been spent read that as a dead host. It did: on CI, a python
    // case that is meant to be refused for its dependency spec came back as
    // sandbox_unavailable on the step after the first prefix. One probe per run, and its
    // answer stands for the whole run - which is what "one re-probe" was for.
    // The answer stands only while it is fresh. Back-to-back failures are one saturated host
    // and reuse the probe they just paid for; a failure seconds later asks the host as it is
    // now, because the namespace limit is a threshold that clears as quickly as it fills.
    let cached = SANDBOX_REPROBE.load(std::sync::atomic::Ordering::SeqCst);
    let asked_at = SANDBOX_REPROBE_AT.load(std::sync::atomic::Ordering::SeqCst);
    if cached != -1 && asked_at != 0 && now_millis().saturating_sub(asked_at) <= SANDBOX_REPROBE_MAX_AGE_MS {
        return cached == 0;
    }
    let ok = sandbox_available();
    SANDBOX_REPROBE.store(if ok { 1 } else { 0 }, std::sync::atomic::Ordering::SeqCst);
    SANDBOX_REPROBE_AT.store(now_millis(), std::sync::atomic::Ordering::SeqCst);
    !ok
}

/// The one re-probe's answer in this scoring run: -1 until it is asked, then 0 or 1.
static SANDBOX_REPROBE: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);
/// When that answer was asked, in milliseconds since the epoch. Zero means never asked.
static SANDBOX_REPROBE_AT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// How long the re-probe's answer stands before the host is asked again.
const SANDBOX_REPROBE_MAX_AGE_MS: u64 = 5000;

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn probe_temp_root() -> Result<(), String> {
    let root = std::env::temp_dir();
    let probe = root.join(format!("covenant-probe-{}-{}", std::process::id(), now_secs()));
    match fs::create_dir_all(&probe) {
        Ok(()) => {
            let _ = fs::remove_dir_all(&probe);
            Ok(())
        }
        Err(e) => Err(format!(
            "the temp root at {} cannot be written on this host ({e}), so no sandbox home, cache or evidence directory could be made there and nothing could be run",
            root.display()
        )),
    }
}

fn run_step(step: &Step, tree: &Path, timeout_ms: u64) -> Run {
    run_step_in(step, tree, timeout_ms, &sandbox_home())
}

/// The sandbox home, made or refused. Both runners go through this: two copies of the
/// check is one copy that gets forgotten, and the check is the half that gets forgotten.
fn prepared_home(home: &Path) -> Result<std::path::PathBuf, Run> {
    match fs::create_dir_all(home) {
        Ok(()) => Ok(home.to_path_buf()),
        Err(e) => Err(home_failure_run(home, &e)),
    }
}

fn run_step_in(step: &Step, tree: &Path, timeout_ms: u64, home: &Path) -> Run {
    let home = match prepared_home(home) {
        Ok(dir) => dir,
        Err(run) => return run,
    };
    let node_dir = node_binary_dir();
    let mut ro = step.ro_binds.clone();
    ro.extend(command_dirs(step));
    let (mut args, missing_binds) = sandbox_args(tree, &home, step.network, node_dir.as_deref(), &step.binds, &ro);
    for (k, v) in &step.env {
        args.extend(["--setenv".into(), k.clone(), v.clone()]);
    }
    args.push("--".into());
    args.push(step.cmd.clone());
    args.extend(step.args.iter().cloned());

    let log = home.join("out.log");
    let errlog = home.join("err.log");
    let esink = match fs::File::create(&errlog) {
        Ok(f) => Some(std::process::Stdio::from(f)),
        Err(e) => {
            let _ = fs::remove_dir_all(&home);
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be given its error log on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return run;
        }
    };
    let sink = match fs::File::create(&log) {
        Ok(f) => f,
        Err(e) => {
            let _ = fs::remove_dir_all(&home);
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be given its log files on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return run;
        }
    };
    let mut child = match std::process::Command::new("bwrap")
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(sink))
        .stderr(esink.unwrap_or_else(std::process::Stdio::null))
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = fs::remove_dir_all(&home);
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be started on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return run;
        }
    };

    // A hard wall clock, and a hard ceiling on what the run may print: a build
    // that emits gigabytes is stopped, not buffered.
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let mut limit_hit = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                let size = fs::metadata(&log).map(|m| m.len() as usize).unwrap_or(0);
                if size > OUTPUT_LIMIT {
                    limit_hit = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => break None,
        }
    };
    let mut stdout = fs::read_to_string(&log).unwrap_or_default();
    if stdout.len() > OUTPUT_LIMIT {
        // The child can finish between two polls, so a burst that exits before
        // the loop looks at the log would otherwise pass with a truncated
        // record: a run that printed more than the ceiling is a failed run
        // whether or not the kill got there first. This is why
        // adv:attack/build-prints-gigabytes used to alternate between 27/fail
        // and 88/pass on the same tree.
        limit_hit = true;
        stdout.truncate(OUTPUT_LIMIT);
    }
    let stderr = fs::read_to_string(&errlog).unwrap_or_default();
    let _ = fs::remove_dir_all(&home);
    // bwrap leaves a namespace-init child behind; with the subreaper flag set it
    // comes back to us, and it is reaped here rather than accumulating.
    reap_orphans();
    let sandbox_failed = sandbox_failed_the_run(&stderr, status, &missing_binds);
    Run {
        ok: status.map(|s| s.success()).unwrap_or(false),
        exit: status.and_then(|s| s.code()),
        stdout,
        stderr,
        output_limit: limit_hit,
        namespaced: true,
        missing_binds,
        sandbox_failed,
        home_failure: None,
        host_code: None,
    }
}

/// Tests that ran, from TAP: "# pass 8" / "# fail 1".
fn tally_tap(out: &str) -> (usize, usize) {
    let mut pass = 0;
    let mut fail = 0;
    for line in out.lines() {
        // Node prints one of two summary shapes and which one is not the tree's
        // choice: the TAP reporter writes "# pass 2", the spec reporter writes
        // "ℹ pass 2". Reading only the first counted a suite that ran as zero
        // tests on any host whose node defaulted to spec - the same tree, same
        // suite, scored 0/fail on a runner and pass here.
        let l = line.trim();
        let l = l.strip_prefix('#').or_else(|| l.strip_prefix('\u{2139}')).unwrap_or(l).trim();
        if let Some(n) = l.strip_prefix("pass ") {
            pass += n.trim().parse::<usize>().unwrap_or(0);
        } else if let Some(n) = l.strip_prefix("fail ") {
            fail += n.trim().parse::<usize>().unwrap_or(0);
        }
    }
    (pass, fail)
}

/// The package a `go build` refused to compile, and the first diagnostic it gave.
/// `go build` writes "# example.com/m/broken" and then the error, one per failed
/// package; a build that fails without a named package is not a compile failure
/// and says so by returning None.
fn go_build_failure(output: &str) -> Option<(String, String)> {
    let mut package: Option<String> = None;
    for line in output.lines() {
        let l = line.trim_end();
        if let Some(rest) = l.strip_prefix("# ") {
            package = Some(rest.trim().to_string());
            continue;
        }
        if package.is_some() {
            let t = l.trim();
            if t.is_empty() {
                continue;
            }
            if t.starts_with("./") || t.contains(".go:") || t.contains("undefined") || t.contains("cannot ") {
                return package.map(|p| (p, t.to_string()));
            }
        }
    }
    package.map(|p| (p, "the compiler gave no diagnostic".to_string()))
}

/// pytest's own last line: "3 passed, 1 failed in 0.12s".
fn tally_pytest(out: &str) -> (usize, usize) {
    let mut pass = 0;
    let mut fail = 0;
    for line in out.lines().rev() {
        let l = line.trim();
        if !(l.contains("passed") || l.contains("failed") || l.contains("error")) {
            continue;
        }
        let words: Vec<&str> = l.split_whitespace().collect();
        for pair in words.windows(2) {
            if let Ok(n) = pair[0].replace(',', "").parse::<usize>() {
                if pair[1].starts_with("passed") {
                    pass = n;
                } else if pair[1].starts_with("failed") || pair[1].starts_with("error") {
                    fail += n;
                }
            }
        }
        if pass > 0 || fail > 0 {
            break;
        }
    }
    (pass, fail)
}

/// What a `go test -json` stream says. Every field is read from an event, not
/// from a line the code under test could have printed.
#[derive(Default)]
struct GoTally {
    passed: usize,
    failed: usize,
    skipped: usize,
    /// Packages whose fail event carries no failing test: they did not build, or
    /// the process died before a test could be named.
    build_failed: Vec<String>,
    /// Tests whose own output carries a panic, named apart from an ordinary
    /// assertion failure because the two are different bugs.
    panicked: Vec<String>,
    failed_names: Vec<String>,
    skipped_names: Vec<String>,
    /// The first build diagnostic, for the gate detail.
    first_error: Option<String>,
}

fn tally_go_json(out: &str) -> GoTally {
    let mut t = GoTally::default();
    let mut package_failed: Vec<String> = Vec::new();
    let mut test_failed_in: Vec<String> = Vec::new();
    let mut test_output: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for line in out.lines() {
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let action = ev.get("Action").and_then(|v| v.as_str()).unwrap_or("");
        let package = ev.get("Package").and_then(|v| v.as_str()).unwrap_or("");
        let test = ev.get("Test").and_then(|v| v.as_str()).unwrap_or("");
        let output = ev.get("Output").and_then(|v| v.as_str()).unwrap_or("");
        if test.is_empty() {
            if action == "fail" {
                package_failed.push(package.to_string());
            }
            if !output.is_empty() {
                let trimmed = output.trim();
                if t.first_error.is_none()
                    && (trimmed.starts_with('#')
                        || trimmed.contains("undefined:")
                        || trimmed.contains("cannot use")
                        || trimmed.contains("build failed")
                        || trimmed.contains("no required module provides"))
                {
                    t.first_error = Some(trimmed.to_string());
                }
            }
            continue;
        }
        let key = format!("{package}\u{1}{test}");
        match action {
            "output" => {
                test_output.entry(key).or_default().push_str(output);
            }
            "pass" => t.passed += 1,
            "skip" => {
                t.skipped += 1;
                t.skipped_names.push(test.to_string());
            }
            "fail" => {
                t.failed += 1;
                t.failed_names.push(test.to_string());
                test_failed_in.push(package.to_string());
                let body = test_output.get(&key).cloned().unwrap_or_default();
                if body.contains("panic: ") || body.contains("panic:") {
                    t.panicked.push(test.to_string());
                }
            }
            _ => {}
        }
    }
    for package in package_failed {
        // A package that failed because one of its tests failed is not a package
        // that failed to build; only a fail with no failing test under it is.
        if !test_failed_in.iter().any(|p| p == &package) {
            t.build_failed.push(package);
        }
    }
    t
}

/// libtest's own summary, the shape the TypeScript engine reads: `test result:
/// ok. 3 passed; 0 failed; 0 ignored`. Summed over every block, because a crate
/// with a unit-test binary and a doc-test binary prints two.
fn tally_cargo(out: &str) -> (usize, usize) {
    // The digits immediately before the word, read from the end: the count sits
    // between the status and "passed", and everything before it is prose.
    fn before_word<'a>(text: &'a str, word: &str) -> Option<&'a str> {
        let at = text.find(word)?;
        Some(&text[..at])
    }
    fn trailing_number(text: &str) -> Option<usize> {
        let digits: String = text.chars().rev().take_while(|c| c.is_ascii_digit()).collect();
        digits.chars().rev().collect::<String>().parse::<usize>().ok()
    }
    let (mut pass, mut fail) = (0usize, 0usize);
    for line in out.lines() {
        let Some(at) = line.find("test result:") else { continue };
        let rest = &line[at..];
        if let Some(before) = before_word(rest, "passed") {
            pass += trailing_number(before.trim_end()).unwrap_or(0);
        }
        if let Some(before) = before_word(rest, "failed") {
            fail += trailing_number(before.trim_end()).unwrap_or(0);
        }
    }
    (pass, fail)
}

fn tally(out: &str, family: Family) -> (usize, usize) {
    // Enumerated rather than wildcarded. Every variant says which reader it uses, so a family
    // added later is a compile error here instead of silently falling into the TAP reader -
    // which is how go's events would be counted if the one caller ever stopped branching on
    // GoJson first.
    match family {
        Family::Pytest => tally_pytest(out),
        Family::Cargo => tally_cargo(out),
        Family::JestJson => tally_jest_json(out),
        Family::MochaJson => tally_mocha_json(out),
        Family::VitestJson => tally_vitest_json(out),
        // go's events are counted by tally_go_json on the path that branches on the family
        // before reaching this; TAP is the reader for a caller that does not.
        Family::GoJson => tally_tap(out),
        Family::NodeTap => tally_tap(out),
        // A tree with no recognised runner is refused at the plan stage. If one ever reaches
        // here, TAP is the closest reader and the row already says `other`.
        Family::Other => tally_tap(out),
    }
}

/// jest's own report: `numPassedTests` and `numFailedTests` at the root.
///
/// The printed summary is the tree's claim; this is the runner's. A tree that prints
/// "Tests: 3 passed" over a report that says zero is now counted as zero, which is
/// the whole reason the flag is there.
fn tally_jest_json(out: &str) -> (usize, usize) {
    let Some(start) = out.find('{') else { return (0, 0) };
    let Some(end) = out.rfind('}') else { return (0, 0) };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&out[start..=end]) else { return (0, 0) };
    let n = |k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0) as usize;
    (n("numPassedTests"), n("numFailedTests"))
}

/// vitest's own report: `numPassedTests` and `numFailedTests`, like jest's.
fn tally_vitest_json(out: &str) -> (usize, usize) {
    tally_jest_json(out)
}

/// mocha's own report: `stats.passes` and `stats.failures`, or an array of tests.
fn tally_mocha_json(out: &str) -> (usize, usize) {
    let Some(start) = out.find('{') else { return (0, 0) };
    let Some(end) = out.rfind('}') else { return (0, 0) };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&out[start..=end]) else { return (0, 0) };
    if let Some(stats) = v.get("stats") {
        let n = |k: &str| stats.get(k).and_then(|x| x.as_u64()).unwrap_or(0) as usize;
        return (n("passes"), n("failures"));
    }
    let Some(tests) = v.get("tests").and_then(|t| t.as_array()) else { return (0, 0) };
    let mut pass = 0;
    let mut fail = 0;
    for t in tests {
        match t.get("state").and_then(|s| s.as_str()).unwrap_or("") {
            "passed" => pass += 1,
            "failed" => fail += 1,
            _ => {}
        }
    }
    (pass, fail)
}

// ─── the build's proof ──────────────────────────────────────

/// A build script whose only effect is to print something or stamp a file. This
/// is a denylist, not an allowlist: a script never earns the gate by what it says.
fn is_trivial_build(script: &str) -> bool {
    let body: Vec<String> = script
        .replace("&&", "\n")
        .replace(';', "\n")
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if body.is_empty() {
        return true;
    }
    body.iter().all(|line| {
        let l = line.trim_start_matches("/bin/").trim_start_matches("/usr/bin/");
        ["true", ":", "exit 0", "echo", "printf", "date", "touch", "mkdir", "cp", "ln", "sleep"]
            .iter()
            .any(|p| l == *p || l.starts_with(&format!("{} ", p)) || (p.starts_with("exit") && l.starts_with(p)))
    })
}

fn is_artefact(rel: &str) -> bool {
    let lower = rel.to_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    if ARTEFACT_EXTS.contains(&ext) {
        return true;
    }
    lower.ends_with(".d.ts")
}

fn stamp_of(path: &Path) -> Option<String> {
    let m = fs::metadata(path).ok()?;
    let mtime = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    Some(format!("{}:{}", m.len(), mtime))
}

fn snapshot(root: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for rel in walk_all(root) {
        if let Some(s) = stamp_of(&root.join(&rel)) {
            map.insert(rel, s);
        }
    }
    map
}

/// What a build left behind that a compiler made.
///
/// This can never see a go build's output on any go version: `go build ./...` writes
/// its objects to GOCACHE, which is outside the tree, and for a main package it writes
/// an extensionless binary this scan does not count. So the go path of the build gate
/// has always rested entirely on the verifier's own compile proof - the compile
/// result half of the proven condition - and nothing added here should assume
/// artefacts are doing work for go. It became visible only when a host's go was older than a tree's floor and
/// the proof failed: the row then read "exited 0 without producing an artefact", which
/// named the wrong half of the gate.
fn new_artefacts(root: &Path, before: &BTreeMap<String, String>) -> Vec<String> {
    let mut found = Vec::new();
    for rel in walk_all(root) {
        if rel.starts_with("node_modules/") || rel.starts_with(".git/") {
            continue;
        }
        let Some(now) = stamp_of(&root.join(&rel)) else { continue };
        if before.get(&rel) == Some(&now) {
            continue;
        }
        let in_output = OUTPUT_DIRS.iter().any(|d| rel.starts_with(&format!("{d}/")));
        if is_artefact(&rel) || in_output {
            found.push(rel);
        }
    }
    found
}

/// The verifier compiling the sources itself, for the case where the project's
/// build writes nothing to the tree. `None` means the verifier has no compiler
/// for this ecosystem, and only then may an artefact carry the gate.
/// The verdict, the diagnostic, and a host failure when the check itself could not run: a
/// sandbox this host could not prepare is not a syntax error, and reading it as one told a
/// tree its code did not parse when nothing had parsed it.
fn compile_sources(root: &Path, files: &[String], plan: &Plan) -> (Option<bool>, String, Option<String>) {
    let skipped = |f: &str| {
        ["node_modules/", ".git/", "dist/", "build/", "out/", "target/", "coverage/"]
            .iter()
            .any(|p| f.starts_with(p))
    };
    let js_file = |f: &str| {
        (f.ends_with(".js") || f.ends_with(".mjs") || f.ends_with(".cjs"))
            && !f.split('/').any(|p| TEST_DIRS.contains(&p))
            && !f.contains(".test.")
            && !f.contains(".spec.")
    };
    let mut js: Vec<String> = files
        .iter()
        .filter(|f| !skipped(f) && js_file(f) && (f.starts_with("src/") || f.starts_with("lib/") || f.starts_with("app/") || f.contains("/src/") || f.contains("/lib/") || f.contains("/app/")))
        .take(200)
        .cloned()
        .collect();
    if js.is_empty() {
        js = files
            .iter()
            .filter(|f| {
                !skipped(f)
                    && js_file(f)
                    && !["build.", "esbuild.", "rollup.", "vite.config."].iter().any(|p| f.starts_with(p))
            })
            .take(200)
            .cloned()
            .collect();
    }
    if !js.is_empty() {
        let mut args = vec!["--check".to_string()];
        args.extend(js.iter().map(|f| root.join(f).to_string_lossy().to_string()));
        let run = run_step(&step("node", args), root, 90_000);
        if run.ok {
            return (Some(true), String::new(), None);
        }
        // A .js file using `export` fails --check under CommonJS, so parse the
        // same bytes again as modules before calling it a syntax error.
        let shadow = root.join(".covenant-parse");
        let _ = fs::create_dir_all(&shadow);
        let mut copies = Vec::new();
        for (i, f) in js.iter().enumerate() {
            let to = shadow.join(format!("f{i}.mjs"));
            if fs::copy(root.join(f), &to).is_ok() {
                copies.push(to.to_string_lossy().to_string());
            }
        }
        let mut args = vec!["--check".to_string()];
        args.extend(copies);
        let retry = run_step(&step("node", args), root, 90_000);
        let _ = fs::remove_dir_all(&shadow);
        return (Some(retry.ok), retry.stderr.clone(), retry.home_failure.clone());
    }
    if root.join("go.mod").is_file() {
        // `go build ./...` writes nothing to the tree, so the artefact scan sees
        // nothing; the verifier compiles it itself and the exit status is the proof.
        let mut check = match &plan.build {
            Some(build) => build.clone(),
            None => return (None, String::new(), None),
        };
        check.args = vec!["build".into(), "./...".into()];
        let run = run_step(&check, root, 240_000);
        return (Some(run.ok), format!("{}{}", run.stdout, run.stderr), run.home_failure.clone());
    }
    // Rust compiles through its own toolchain, which this port does not drive;
    // say so rather than claim a compile it did not run.
    if root.join("Cargo.toml").is_file() {
        return (None, String::new(), None);
    }
    let tsc = root.join("node_modules/.bin/tsc");
    if root.join("tsconfig.json").is_file() && tsc.is_file() {
        let run = run_step(&step(&tsc.to_string_lossy(), vec!["--noEmit".into()]), root, 180_000);
        return (Some(run.ok), run.stderr.clone(), run.home_failure.clone());
    }
    let py: Vec<String> = files
        .iter()
        .filter(|f| f.ends_with(".py") && !f.starts_with("test/") && !f.starts_with("tests/"))
        .take(200)
        .cloned()
        .collect();
    if !py.is_empty() {
        // The proof is the plan's own build step with different arguments, cloned
        // rather than assembled field by field. Copying binds and ro_binds by hand
        // missed the read-only ones: a python outside the sandbox's base binds - a
        // CI runner keeps it under /opt in a tool cache - is visible only through
        // the prefix the plan binds, so the compile died as "bwrap: execvp
        // .../bin/python: No such file or directory" and six trees were told they do
        // not compile. A clone cannot forget a field the next one gains, and it
        // carries the environment too.
        let mut args = vec!["-m".to_string(), "py_compile".into()];
        // Relative to the tree, which is the sandbox's working directory: an
        // absolute path built from a relative tree path is not a path the sandbox
        // can open.
        args.extend(py.iter().cloned());
        let mut check = match &plan.build {
            Some(build) => build.clone(),
            // No build step in the plan: keep the plain interpreter lookup.
            None => step("python3", args.clone()),
        };
        check.args = args;
        let run = run_step(&check, root, 120_000);
        return (Some(run.ok), run.stderr.clone(), run.home_failure.clone());
    }
    (None, String::new(), None)
}

// ─── the verifier's own reporter ────────────────────────────
//
// A runner's stdout is a claim: a project can print any summary it likes. The
// verifier supplies the reporter, passes it a descriptor the tree does not hold,
// and counts the events it reads there. Nothing in the tree can write to that
// pipe, so nothing in the tree can decide how many tests ran.

/// The verifier's own JavaScript toolchain: jest and mocha, pinned and shipped.
///
/// A tree that declares `npm test` and ships no `node_modules` cannot be judged by
/// borrowing a runner from the machine or the network, because then the verdict
/// depends on what happened to be installed. This binary carries the runners it
/// claims to judge with, unpacks them once into a directory named by the archive's
/// own hash, and binds that directory into the test step.
static JS_TOOLCHAIN: &[u8] = include_bytes!("../vendor/js-toolchain.tgz");

/// The versions this archive carries. Recorded in every row that uses it, because a
/// verdict that cannot say which jest produced it is a verdict nobody can reproduce.
fn js_toolchain_versions() -> &'static str {
    "jest@29.7.0 mocha@10.8.2 vitest@3.2.7"
}

/// The runners this binary carries, by ecosystem, and the list is the decision.
///
/// A tree that needs a runner this list does not name is refused by name, saying which
/// runner was needed - so a missing runner is a visible gap in a table rather than a
/// mystery divergence, and the next one does not arrive as a red row on a Sunday night.
const CARRIED_RUNNERS: &[(&str, &[&str])] = &[
    ("javascript", &["jest", "mocha", "vitest"]),
    ("python", &["pytest"]),
    ("rust", &["cargo test"]),
    ("go", &["go test"]),
];

/// Whether a declared JavaScript runner is one this binary carries.
fn carried_js_runner(script: &str) -> Option<&'static str> {
    ["jest", "mocha", "vitest"]
        .into_iter()
        .find(|r| script.split_whitespace().any(|w| w == *r))
}

/// A JavaScript runner this binary knows about and does not carry.
///
/// The table exists so a missing runner is a named gap rather than a mystery
/// divergence: without it a tree declaring ava got the toolchain, no substitution, an
/// exit 127 and "0 executed" through the TAP reader - the exact row nobody can read.
fn uncarried_js_runner(script: &str) -> Option<&'static str> {
    ["ava", "jasmine", "tap", "node-tap", "qunit", "uvu", "vitest-", "karma", "cypress"]
        .into_iter()
        .find(|r| script.split_whitespace().any(|w| w == *r))
}

/// Where the unpacked toolchain lives, unpacking it on first use.
///
/// The directory is named by the archive's hash rather than shared: a single shared
/// path means an older binary's unpack survives a newer binary's start, and the row
/// would then be produced by runners the row does not name. The marker file records
/// the hash that was unpacked, so a half-finished or stale directory is detected
/// rather than used.
fn js_toolchain() -> Result<std::path::PathBuf, String> {
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    // One unpack per process: the path carries random bytes, so it cannot be
    // predicted by anything else on the host, and it is remembered here so a run
    // with several suites unpacks once.
    static CACHE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    if let Some(dir) = CACHE.get() {
        return Ok(dir.clone());
    }
    let mut hasher = Sha256::new();
    hasher.update(JS_TOOLCHAIN);
    let digest = hasher.finalize();
    let hash: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    // A world-writable /tmp plus a deterministic name is a directory anyone can
    // pre-create: with a matching marker this binary would trust it and run their
    // jest as its reporter. The name carries random bytes, the directory is 0700, and
    // an existing directory is only reused if this process owns it.
    let dir = std::env::temp_dir().join(format!("covenant-js-toolchain-{hash}-{}", random_suffix()));
    let euid = unsafe { libc::geteuid() };
    if dir.exists() {
        let owned = fs::metadata(&dir).map(|m| m.uid() == euid).unwrap_or(false);
        if !owned {
            return Err(
                "the javascript toolchain directory exists and is not owned by this process, so nothing could be installed or run for it here"
                    .to_string(),
            );
        }
    }
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("a javascript toolchain could not be unpacked on this host ({e})"))?;
    let marker = dir.join(".unpacked");
    let unpacked = (|| -> Result<(), String> {
        let gz = flate2::read::GzDecoder::new(JS_TOOLCHAIN);
        let mut archive = tar::Archive::new(gz);
        archive
            .unpack(&dir)
            .map_err(|e| format!("the javascript toolchain archive could not be unpacked ({e})"))?;
        Ok(())
    })();
    if let Err(reason) = unpacked {
        let _ = fs::remove_dir_all(&dir);
        return Err(format!(
            "{reason}), so nothing could be installed or run for it here, including the jest and mocha this verifier runs a javascript suite with"
        ));
    }
    if !dir.join("node_modules").join(".bin").join("jest").exists() {
        let _ = fs::remove_dir_all(&dir);
        return Err(
            "the javascript toolchain unpacked without its runners, so nothing could be installed or run for it here"
                .to_string(),
        );
    }
    let _ = fs::write(&marker, format!("{hash}\n"));
    let _ = CACHE.set(dir.clone());
    Ok(dir)
}

#[cfg(test)]
mod build_attribution_tests {
    use std::fs;
    use std::path::PathBuf;

    fn temp_tree(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("covenant-attribution-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp tree");
        for (rel, body) in files {
            let path = dir.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("temp tree dir");
            }
            fs::write(path, body).expect("temp tree file");
        }
        dir
    }

    /// The arm that must never become a verdict about the tree: a 127 on a command the
    /// plan itself supplies is this host's condition. Both directions, because a test that
    /// only proves the positive would pass on a function that always returns true.
    #[test]
    fn a_plan_supplied_command_is_the_verifiers_condition_and_a_tree_supplied_one_is_not() {
        assert!(super::plan_supplied_command(Some("npm"), "npm"));
        // Provenance firing on its own: the plan's command carries arguments, so the whole
        // string could never equal the tool name and only the first word can.
        assert!(super::plan_supplied_command(Some("npm run build"), "npm"));
        assert!(super::plan_supplied_command(Some("cargo test --offline"), "cargo"));
        assert!(super::plan_supplied_command(Some("npm run build"), "make"));
        assert!(super::plan_supplied_command(None, "/usr/bin/node"));
        assert!(!super::plan_supplied_command(Some("npm"), "missing-binary-xyz"));
        assert!(!super::plan_supplied_command(None, "left-pad-build"));
    }

    /// A tree that declares nothing has no install that could have provided anything, so
    /// its missing command is its own failure - the escape this predicate closes.
    #[test]
    fn a_tree_that_declares_nothing_is_not_a_tree_that_was_not_installed() {
        let bare = temp_tree("bare", &[("package.json", r#"{"name":"bare","scripts":{"build":"missing-binary-xyz"}}"#)]);
        assert_eq!(super::tree_declares_dependencies(&bare), None, "a manifest with no dependencies declares none");

        let declared = temp_tree(
            "declared",
            &[("package.json", r#"{"name":"d","dependencies":{"left-pad":"^1.3.0"}}"#)],
        );
        assert_eq!(
            super::tree_declares_dependencies(&declared),
            Some("package.json".to_string()),
            "a declared dependency is what makes a missing module the run's limitation"
        );

        let empty_map = temp_tree("emptymap", &[("package.json", r#"{"name":"e","dependencies":{}}"#)]);
        assert_eq!(super::tree_declares_dependencies(&empty_map), None, "an empty map declares nothing");
    }
}

#[cfg(test)]
mod js_toolchain_tests {
    #[test]
    fn the_shipped_toolchain_unpacks_with_its_runners() {
        let dir = super::js_toolchain().expect("the archive unpacks");
        assert!(dir.join("node_modules").join(".bin").join("jest").exists(), "jest is in the archive");
        assert!(dir.join("node_modules").join(".bin").join("mocha").exists(), "mocha is in the archive");
        // A second call finds the marker and reuses the directory rather than
        // unpacking 42 MB again, and the name is derived from the archive's hash so
        // two builds with different archives cannot share one.
        let again = super::js_toolchain().expect("the archive unpacks twice");
        assert_eq!(dir, again);
        assert!(dir.file_name().unwrap().to_string_lossy().starts_with("covenant-js-toolchain-"));
    }
}

const RUNTIME_TOKENS: &[&str] = &["node", "npx", "tsx", "ts-node", "cross-env", "env"];
const FLAGS_WITH_VALUE: &[&str] = &[
    "--import",
    "--loader",
    "--experimental-loader",
    "--require",
    "--conditions",
    "--max-old-space-size",
    "--inspect",
    "--inspect-brk",
    "--env-file",
    "-r",
    "-i",
    "-C",
    "--config",
    "--cwd",
];
const RUNNER_PREFIXES: &[&str] = &[
    "--test",
    "vitest",
    "jest",
    "mocha",
    "pytest",
    "py.test",
    "go test",
    "cargo test",
    "npm run test",
    "npx vitest",
    "npx jest",
    "npx mocha",
];

struct Segment {
    /// Flags the project's own command needed: a TypeScript loader, a force-exit.
    flags: Vec<String>,
    /// The files the suite was pointed at, after glob expansion.
    files: Vec<String>,
    raw: String,
    /// The directory to run in, relative to the tree, when the segment resolved into a
    /// workspace package. `None` is the tree itself, which is every segment that did not
    /// name a workspace.
    dir: Option<String>,
    /// Why this segment is not counted, when the resolution named it instead of dropping it.
    /// A chain with one unfollowable part still has the parts that can be run, and refusing
    /// the whole command would report a passing tree as a tree with no suite at all.
    refused: Option<String>,
}

fn is_test_file(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    (name.contains(".test.") || name.contains(".spec."))
        && (name.ends_with(".ts") || name.ends_with(".tsx") || name.ends_with(".js") || name.ends_with(".jsx") || name.ends_with(".mjs") || name.ends_with(".cjs"))
}

/// `node --import tsx --test test/*.ts` becomes the flags the runner needs and
/// the files it was pointed at. The verifier runs the command itself, so it has
/// to keep the loader and the globs, and add only its own reporter.
fn parse_node_test(segment: &str) -> Segment {
    let tokens: Vec<&str> = segment.split_whitespace().filter(|t| !t.is_empty()).collect();
    let mut flags: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let mut saw_test = false;
    let mut i = 0;
    while i < tokens.len() {
        let t = tokens[i];
        if !saw_test {
            if t == "--test" {
                saw_test = true;
                i += 1;
                continue;
            }
            if RUNTIME_TOKENS.contains(&t) {
                // `tsx` runs node with the tsx loader; `node` is the runtime.
                if t == "tsx" || t == "ts-node" {
                    flags.push("--import".into());
                    flags.push(t.into());
                }
                i += 1;
                continue;
            }
            if t.starts_with("--test-reporter") {
                if !t.contains('=') {
                    i += 1;
                }
                i += 1;
                continue;
            }
            if t.starts_with('-') {
                flags.push(t.to_string());
                if FLAGS_WITH_VALUE.contains(&t) {
                    if let Some(v) = tokens.get(i + 1) {
                        flags.push((*v).to_string());
                    }
                    i += 1;
                }
                i += 1;
                continue;
            }
            i += 1;
            continue;
        }
        // After `--test`, a flag is still the runner's flag, not a file. Dropping
        // it changed how the project's own suite ran.
        if t.starts_with("--test-reporter") {
            if !t.contains('=') {
                i += 1;
            }
            i += 1;
            continue;
        }
        if t.starts_with('-') {
            flags.push(t.to_string());
            if FLAGS_WITH_VALUE.contains(&t) {
                if let Some(v) = tokens.get(i + 1) {
                    flags.push((*v).to_string());
                }
                i += 1;
            }
            i += 1;
            continue;
        }
        files.push(t.to_string());
        i += 1;
    }
    Segment { flags, files, raw: segment.to_string(), dir: None, refused: None }
}

fn glob_match(pattern: &str, path: &str) -> bool {
    // A small glob: ** spans directories, * stays inside one.
    fn go(p: &[u8], s: &[u8]) -> bool {
        if p.is_empty() {
            return s.is_empty();
        }
        if p.len() >= 2 && p[0] == b'*' && p[1] == b'*' {
            let rest = &p[2..];
            for i in 0..=s.len() {
                if go(rest, &s[i..]) {
                    return true;
                }
            }
            return false;
        }
        if p[0] == b'*' {
            let rest = &p[1..];
            for i in 0..=s.len() {
                if s[..i].contains(&b'/') {
                    break;
                }
                if go(rest, &s[i..]) {
                    return true;
                }
            }
            return false;
        }
        if p[0] == b'?' {
            return !s.is_empty() && s[0] != b'/' && go(&p[1..], &s[1..]);
        }
        !s.is_empty() && p[0] == s[0] && go(&p[1..], &s[1..])
    }
    go(pattern.trim_start_matches("./").as_bytes(), path.as_bytes())
}

/// Node receives its file arguments from a shell in the project's own script, so
/// `test/*.ts` arrives already expanded there. The verifier spawns without a
/// shell, so it expands the pattern itself or the runner is handed a literal
/// string, finds no files, and exits 0 having run nothing.
fn expand_globs(root: &Path, patterns: &[String]) -> Vec<String> {
    let files = walk_all(root);
    let mut out = Vec::new();
    for pattern in patterns {
        let clean = pattern.trim_start_matches("./");
        if !clean.contains('*') && !clean.contains('?') {
            if files.iter().any(|f| f == clean) {
                out.push(pattern.clone());
            }
            continue;
        }
        for f in &files {
            if glob_match(clean, f) && !out.contains(f) {
                out.push(f.clone());
            }
        }
    }
    out
}

/// One command in a script: a recognised runner, or a runtime pointed straight at
/// test files (`tsx test/a.test.ts`), which is how a project runs a suite it has
/// not put behind a runner of its own.
fn segment_runs_tests(segment: &str, root: &Path) -> bool {
    let tokens: Vec<&str> = segment.split_whitespace().filter(|t| !t.is_empty()).collect();
    let Some(first) = tokens.first() else { return false };
    // Skip runtime tokens and the flags that belong to them.
    let mut i = 0;
    while i < tokens.len() && RUNTIME_TOKENS.contains(&tokens[i]) {
        i += 1;
    }
    let rest = tokens[i..].join(" ");
    if RUNNER_PREFIXES.iter().any(|p| rest.starts_with(p)) {
        return true;
    }
    if RUNTIME_TOKENS.contains(first) {
        // `--test` is the one flag that makes what follows a test file by definition:
        // `node --test suite.mjs` names a file that is not called .test., and refusing
        // it lost a capability the narrowing did not intend to lose.
        if tokens.contains(&"--test") {
            let named: Vec<&str> = tokens.iter().copied().skip_while(|t| *t != "--test").skip(1).filter(|t| !t.starts_with('-')).collect();
            if !named.is_empty() {
                return true;
            }
        }
        // A flag that takes a value takes the next token with it: `node --import
        // tsx --test test/*.ts` names the loader `tsx`, and reading it as a file
        // refused a command whose runner is the one this binary recognises best.
        let mut files: Vec<&str> = Vec::new();
        let mut i = 1;
        while i < tokens.len() {
            let token = tokens[i];
            if token.starts_with('-') {
                i += if FLAGS_WITH_VALUE.contains(&token) { 2 } else { 1 };
                continue;
            }
            files.push(token);
            i += 1;
        }
        return !files.is_empty() && files.iter().all(|f| is_test_file(f) || glob_names_test_files(f));
    }
    false
}

/// Whether a glob names test files by directory and extension, as test/*.ts does.
///
/// The alternative was to expand the glob here and look at what it found, but this
/// check answers a question about the command rather than about the tree: the files
/// are expanded once, when the command is planned, after it has been accepted.
fn glob_names_test_files(pattern: &str) -> bool {
    if !pattern.contains('*') {
        return false;
    }
    let dir = pattern.rsplit('/').nth(1).unwrap_or("");
    let extension = pattern.rsplit('.').next().unwrap_or("");
    TEST_DIRS.contains(&dir)
        && ["ts", "tsx", "js", "jsx", "mjs", "cjs"].contains(&extension)
}

/// Whether this tree's make file has a `test` target that builds a program and then runs it.
///
/// `make test` is a shell script the project writes, and this engine does not take a
/// project's word for what its suite did. What this checks is narrow and syntactic,
/// and the comment claims exactly that: a recipe line whose first token is a compiler
/// and which passes `-o NAME`, and a line that runs `./NAME` for a name this recipe
/// built - on its own line, or after the build on the same one.
///
/// Two limitations, in one place, because neither of them is a boundary:
///
/// - the TAP is not trustworthy. A compiled program can print whatever it likes,
///   exactly as any test runner can. This stops the rule certifying a build that never
///   happened (`echo -o calc_test` then `./calc_test` is refused); it says nothing
///   about what the program printed.
/// - the compiler is a name, and the tree controls PATH. A Makefile with
///   `export PATH := .:$(PATH)` and its own `cc` script satisfies this rule with no
///   compiler at all. The sandbox is the boundary here, not this check.
/// Whether a failed build's output holds a compiler diagnostic or only a wall.
///
/// A compiler diagnostic names a source location; an environment failure - a
/// read-only CARGO_HOME, an unwritable target directory, a missing tool - does not.
/// The rule is deliberately narrow and the same in both engines, so a MATCH on a
/// failing build means both engines saw the same kind of failure.
/// What a failed build's output is evidence of.
///
/// There is no `None` variant and there cannot be one: a build that failed always has
/// an answer, and "no diagnostic" is not an answer - it is the absence of one. The
/// string form of a *pass* is "none", and it is produced by `BuildOutcome::Passed`
/// alone, so a code path that has a failure in hand cannot reach it.
#[derive(Clone, Copy, PartialEq, Debug)]
enum BuildDiagnostic {
    Compiler,
    Environment,
}

impl BuildDiagnostic {
    fn as_str(self) -> &'static str {
        match self {
            BuildDiagnostic::Compiler => "compiler",
            BuildDiagnostic::Environment => "environment",
        }
    }
}

/// The build gate's evidence: it passed and there is nothing to classify, or it failed
/// and the failure carries what it was.
#[derive(Clone, Copy, PartialEq, Debug)]
enum BuildOutcome {
    Passed,
    Failed(BuildDiagnostic),
}

impl BuildOutcome {
    fn as_str(self) -> &'static str {
        match self {
            BuildOutcome::Passed => "none",
            BuildOutcome::Failed(d) => d.as_str(),
        }
    }
}

/// Classify a build that failed. No pass, no "none": the caller has already decided the
/// build failed, so the only question left is what the output was evidence of.
fn build_diagnostic(output: &str) -> BuildDiagnostic {
    if output.trim().is_empty() {
        // Nothing was printed. That is not a compiler rejecting the source; it is a
        // build that never got far enough to say anything.
        return BuildDiagnostic::Environment;
    }
    let rustc_span = output.lines().any(|l| l.trim_start().starts_with("--> "));
    for line in output.lines() {
        if line.contains(" - error TS") {
            return BuildDiagnostic::Compiler;
        }
        if line.contains(": error:") || line.contains(": fatal error:") {
            return BuildDiagnostic::Compiler;
        }
        if line.starts_with("error[") {
            return BuildDiagnostic::Compiler;
        }
        if rustc_span && line.starts_with("error: ") {
            return BuildDiagnostic::Compiler;
        }
    }
    BuildDiagnostic::Environment
}

fn makefile_test_runs_a_built_suite(root: &Path, make_file: &str) -> bool {
    let Ok(text) = fs::read_to_string(root.join(make_file)) else {
        return false;
    };
    let mut in_test = false;
    let mut built: Vec<String> = Vec::new();
    let mut ran_built = false;
    for line in text.lines() {
        let trimmed = line.trim_end();
        if !trimmed.starts_with('\t') {
            if in_test {
                break;
            }
            in_test = trimmed.starts_with("test:");
            continue;
        }
        if !in_test {
            continue;
        }
        let recipe = trimmed.trim_start();
        let tokens: Vec<&str> = recipe.split_whitespace().collect();
        // `COMPILER ... -o NAME ...`: a program this recipe builds. The first token
        // has to be a compiler, because `echo -o calc_test` is a line that prints and
        // builds nothing - the attack the reviewer ran, where a shell script the
        // recipe never compiled was counted as three executed tests.
        let is_compiler = tokens
            .first()
            .map(|t| {
                matches!(
                    *t,
                    "cc" | "gcc" | "clang" | "c++" | "g++" | "$CC" | "${CC}" | "$(CC)" | "$CXX"
                        | "${CXX}" | "$(CXX)"
                )
            })
            .unwrap_or(false);
        if is_compiler {
            if let Some(at) = tokens.windows(2).position(|w| w[0] == "-o") {
                let name = tokens[at + 1].to_string();
                // `cc -o NAME ... && ./NAME`: a Makefile that builds and runs its suite
                // on one line is honest and not rare, so the rest of the line is read
                // for the program this line just built.
                if tokens[at + 2..].iter().any(|t| t.strip_prefix("./") == Some(name.as_str())) {
                    ran_built = true;
                }
                built.push(name);
            }
            continue;
        }
        // `./NAME ...`: the program it built, run. Anything after the name belongs to
        // that program - `./calc_test --verbose`, `./calc_test 2>&1 | tee out` - and the
        // property is that the built program ran, not that the line is bare. A
        // `./script` this recipe did not build is not evidence of anything.
        if let Some(rest) = recipe.strip_prefix("./") {
            let name = rest.split_whitespace().next().unwrap_or("");
            if built.iter().any(|b| b == name) {
                ran_built = true;
            }
        }
    }
    ran_built
}

/// A chain is fine when every command in it runs a suite. What is refused is a
/// chain with a segment that is not a suite run, because then the numbers could
/// be the project's own.
/// Every workspace package in the tree, by the name its own manifest declares.
///
/// npm resolves `--workspace <name>` through the workspace globs in the root manifest, so a
/// resolver that means to run a workspace's own script has to resolve the same way: read
/// the globs, expand them to directories, read each one's package.json for its name, and
/// answer by name. Nothing is guessed from a directory name - a package's name is what its
/// manifest says, and `@scope/pkg` living in `packages/pkg` is the ordinary case.
///
/// The globs are the two shapes npm documents: a directory (`packages/a`) and a wildcard
/// over one level (`packages/*`). A deeper wildcard is not expanded, and a caller that
/// needs one gets no answer rather than a wrong one.
fn workspace_packages(root: &Path) -> Vec<(String, String)> {
    let manifest = match std::fs::read_to_string(root.join("package.json")) {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    let json: serde_json::Value = match serde_json::from_str(&manifest) {
        Ok(json) => json,
        Err(_) => return Vec::new(),
    };
    let patterns: Vec<String> = match json.get("workspaces") {
        Some(serde_json::Value::Array(items)) => items.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect(),
        Some(serde_json::Value::Object(map)) => map
            .get("packages")
            .and_then(|v| v.as_array())
            .map(|items| items.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let mut dirs: Vec<String> = Vec::new();
    for pattern in patterns {
        if let Some(parent) = pattern.strip_suffix("/*") {
            if let Ok(entries) = std::fs::read_dir(root.join(parent)) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        if let Some(name) = entry.file_name().to_str() {
                            dirs.push(format!("{parent}/{name}"));
                        }
                    }
                }
            }
            continue;
        }
        if root.join(&pattern).is_dir() {
            dirs.push(pattern);
        }
    }
    dirs.sort();
    dirs.dedup();
    let mut out: Vec<(String, String)> = Vec::new();
    for dir in dirs {
        let text = match std::fs::read_to_string(root.join(&dir).join("package.json")) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let json: serde_json::Value = match serde_json::from_str(&text) {
            Ok(json) => json,
            Err(_) => continue,
        };
        if let Some(name) = json.get("name").and_then(|v| v.as_str()) {
            out.push((name.to_string(), dir));
        }
    }
    out
}

/// The script a workspace declares for a name, as it is written in that workspace.
///
/// One hop, read and not followed: the caller decides whether the script is a runner it
/// can drive or a name that points at another script, which is the difference between
/// running a suite and chasing a chain.
fn workspace_script(root: &Path, workspace: &str, script: &str) -> Option<(String, String)> {
    let (_, dir) = workspace_packages(root).into_iter().find(|(name, _)| name == workspace)?;
    let text = std::fs::read_to_string(root.join(&dir).join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let body = json.get("scripts")?.get(script)?.as_str()?.to_string();
    Some((dir, body))
}

/// Whether a resolved segment is one this binary can run with its own reporter.
///
/// Only node's own test runner qualifies today: the evidence pipe is a node reporter, and a
/// workspace script naming vitest or jest needs a reporter for that runner, which is a
/// separate piece of work with its own number to prove it.
fn runs_node_test(segment: &str) -> bool {
    let first = segment.split_whitespace().next().unwrap_or("");
    first == "node" && segment.contains("--test")
}

/// The workspace a test command names, and the script that workspace would run.
///
/// `npm run test --workspace X`, `npm run test -w X` and `npm run test --workspace=X` all
/// mean the same thing, and the caller needs the directory and the script body to decide
/// whether it can drive it. Anything else - a plain `npm test`, a runner command - is not a
/// workspace command and is answered with `None` so the caller keeps its current reading.
fn workspace_command(segment: &str, root: &Path) -> Option<(String, String)> {
    let tokens: Vec<&str> = segment.split_whitespace().filter(|t| !t.is_empty()).collect();
    let at = tokens.iter().position(|t| *t == "npm")?;
    let rest = &tokens[at..];
    if rest.len() < 4 || rest[1] != "run" {
        return None;
    }
    let script = rest[2];
    let mut name: Option<String> = None;
    let mut i = 3;
    while i < rest.len() {
        if rest[i] == "--workspace" || rest[i] == "-w" {
            name = rest.get(i + 1).map(|s| s.to_string());
            break;
        }
        if let Some(value) = rest[i].strip_prefix("--workspace=") {
            name = Some(value.to_string());
            break;
        }
        i += 1;
    }
    let name = name?;
    workspace_script(root, &name, script)
}

fn plan_tests(script: &str, root: &Path, make_file: Option<&str>) -> Option<Vec<Segment>> {
    let segments: Vec<String> = script
        .split("&&")
        .flat_map(|s| s.split("||"))
        .flat_map(|s| s.split(';'))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return None;
    }
    if !segments
        .iter()
        .all(|s| {
            segment_runs_tests(s, root)
                || (s == "make test"
                    && make_file.map(|name| makefile_test_runs_a_built_suite(root, name)).unwrap_or(false))
        })
    {
        return None;
    }
    let mut out = Vec::new();
    for s in &segments {
        // A command that names a workspace is a chain, not a suite: npm would run that
        // package's own script, which may be a runner we can drive or another name to
        // follow. Resolving it here is what lets a monorepo be measured instead of counted
        // as zero.
        if let Some((dir, body)) = workspace_command(s, root) {
            let workspace_root = root.join(&dir);
            // A workspace script is often a chain - `npm run build && vitest run` is the
            // common shape. The build half is the build gate's business; the segments that
            // run tests are the suite, and each runs in the workspace with our reporter.
            let mut found = false;
            for part in body.split("&&").flat_map(|p| p.split("||")).flat_map(|p| p.split(';')) {
                let part = part.trim();
                if part.is_empty() {
                    continue;
                }
                if part.starts_with("npm run ") || part.starts_with("npm test") {
                    // Two hops: a script that names another script is a chain, and the hop
                    // that would resolve it is the one this refuses. The refusal is named on
                    // the segment rather than ending the whole command: the other workspaces
                    // in the chain are still suites that can be counted.
                    out.push(Segment {
                        flags: Vec::new(),
                        files: Vec::new(),
                        raw: part.to_string(),
                        dir: Some(dir.clone()),
                        refused: Some(format!(
                            "the workspace {dir} runs `{part}`, which names another script, and this verifier follows one hop; that suite is named here rather than counted"
                        )),
                    });
                    found = true;
                    continue;
                }
                if !segment_runs_tests(part, &workspace_root) {
                    // A build or a setup step in the chain, not a suite.
                    continue;
                }
                let parsed = parse_node_test(part);
                let files = expand_globs(&workspace_root, &parsed.files);
                out.push(Segment { flags: parsed.flags, files, raw: part.to_string(), dir: Some(dir.clone()), refused: None });
                found = true;
            }
            if !found {
                return None;
            }
            continue;
        }
        let parsed = parse_node_test(s);
        let files = expand_globs(root, &parsed.files);
        out.push(Segment { flags: parsed.flags, files, raw: s.clone(), dir: None, refused: None });
    }
    // A command with nothing runnable in it is refused as a command, which is what every
    // tree whose script names another script has always read. A named refusal is only
    // worth carrying when there is a count beside it.
    if !out.iter().any(|s| s.refused.is_none()) {
        return None;
    }
    Some(out)
}

const EMIT_MJS: &str = r#"// One JSON line per event, on the descriptor the verifier opened for it.
import { writeSync } from "node:fs";
const FD = Number(process.env.COVENANT_EVIDENCE_FD || 3);
const TOKEN = process.env.COVENANT_EVIDENCE_TOKEN || "";
export function emit(event) {
  try {
    writeSync(FD, JSON.stringify({ v: 1, k: TOKEN, ...event }) + "\n");
  } catch {
    // A closed pipe means the verifier gave up; nothing to report to.
  }
}
"#;

const NODE_TEST_REPORTER_MJS: &str = r#"// node --test reporter that streams per-test results to the verifier's pipe.
import { emit } from "./_emit.mjs";

export default async function* evidenceReporter(source) {
  const counts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      const skip = event.data?.skip !== undefined || event.data?.todo !== undefined;
      const status = skip ? "skip" : event.type === "test:pass" ? "pass" : "fail";
      counts.total++;
      if (status === "pass") counts.passed++;
      else if (status === "skip") counts.skipped++;
      else counts.failed++;
      emit({ t: "case", id: event.data?.name ?? "?", status, ms: Math.round(event.data?.duration_ms ?? 0) });
    }
    if (event.type === "test:summary") emit({ t: "end", ...counts });
  }
  emit({ t: "end", ...counts });
}
"#;

/// The reporter the verifier supplies, written where the tree cannot reach it.
/// Evidence directories a scoring run created, removed on the way out rather than on
/// the way to success. Every early return used to leak one, and the declared arm
/// created one that nothing removed at all.
#[derive(Default)]
struct EvidenceDirs(Vec<PathBuf>);

impl EvidenceDirs {
    fn make(&mut self) -> Result<PathBuf, String> {
        let dir = evidence_dir()?;
        self.0.push(dir.clone());
        Ok(dir)
    }
}

impl Drop for EvidenceDirs {
    fn drop(&mut self) {
        for dir in &self.0 {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

/// One evidence directory per process, made once.
///
/// The plan points PYTHONPATH at this directory and the run binds it read-only, so the two
/// have to be the SAME directory: a second call used to mint a new one from the pid and the
/// clock, which would have bound a directory the interpreter never searched and produced a
/// plugin that was importable in principle and absent in fact.
fn evidence_dir() -> Result<PathBuf, String> {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(dir) = DIR.get() {
        return Ok(dir.clone());
    }
    let dir = std::env::temp_dir().join(format!("covenant-evidence-{}-{}", std::process::id(), now_secs()));
    fs::create_dir_all(&dir).map_err(|e| format!("cannot make the evidence directory: {e}"))?;
    fs::write(dir.join("_emit.mjs"), EMIT_MJS).map_err(|e| format!("cannot write the reporter: {e}"))?;
    fs::write(dir.join("node-test-reporter.mjs"), NODE_TEST_REPORTER_MJS)
        .map_err(|e| format!("cannot write the reporter: {e}"))?;
    // The python reporter, in the same directory the plan already puts on PYTHONPATH. It is
    // the engine's plugin, and it has to be here rather than only in the engine: python was
    // the one family the binary credited from a line the tree can suppress.
    fs::write(dir.join("covenant_pytest_plugin.py"), PYTEST_PLUGIN_PY)
        .map_err(|e| format!("cannot write the reporter: {e}"))?;
    let _ = DIR.set(dir.clone());
    Ok(dir)
}

/// Run a command with the verifier's pipe on descriptor 3, and read what the
/// reporter wrote to it.
fn run_with_evidence(
    step: &Step,
    tree: &Path,
    timeout_ms: u64,
    evidence: &Path,
    token: &str,
    home: &Path,
) -> (Run, String) {
    // Prepared before the pipe exists: a run that cannot be prepared must not return with
    // two descriptors open on nothing.
    let home = match prepared_home(home) {
        Ok(dir) => dir,
        Err(run) => return (run, String::new()),
    };
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        // No pipe means no evidence, and a suite run without evidence is not a measurement:
        // the old fallback ran the command a second time with no reporter, which recorded
        // nothing and executed the deliverable's tests twice.
        let mut run = home_failure_run(&home, &std::io::Error::last_os_error());
        run.home_failure = Some(
            "the evidence pipe could not be opened on this host, so the suite could not be run with the evidence this verifier counts".to_string(),
        );
        run.host_code = Some("evidence_pipe_unavailable");
        return (run, String::new());
    }
    let (read_fd, write_fd) = (fds[0], fds[1]);
    let node_dir = node_binary_dir();
    let mut ro = step.ro_binds.clone();
    ro.extend(command_dirs(step));
    let (mut args, missing_binds) = sandbox_args(tree, &home, step.network, node_dir.as_deref(), &step.binds, &ro);
    for (k, v) in &step.env {
        args.extend(["--setenv".into(), k.clone(), v.clone()]);
    }
    // The reporter directory is bound read-only: the tree can read the reporter,
    // and cannot replace it.
    let evidence_s = evidence.to_string_lossy().to_string();
    args.extend(["--ro-bind".into(), evidence_s.clone(), evidence_s.clone()]);
    // --clearenv wiped the sandbox's environment, so the reporter's descriptor and
    // token have to be set inside it, not on the bwrap process.
    args.extend(["--setenv".into(), "COVENANT_EVIDENCE_FD".into(), "3".into()]);
    args.extend(["--setenv".into(), "COVENANT_EVIDENCE_TOKEN".into(), token.to_string()]);
    args.push("--".into());
    args.push(step.cmd.clone());
    args.extend(step.args.iter().cloned());

    let log = home.join("out.log");
    let errlog = home.join("err.log");
    let esink = match fs::File::create(&errlog) {
        Ok(f) => Some(std::process::Stdio::from(f)),
        Err(e) => {
            unsafe {
                libc::close(read_fd);
                libc::close(write_fd);
            }
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be given its error log on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return (run, String::new());
        }
    };
    let sink = match fs::File::create(&log) {
        Ok(f) => std::process::Stdio::from(f),
        Err(e) => {
            unsafe {
                libc::close(read_fd);
                libc::close(write_fd);
            }
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be given its log files on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return (run, String::new());
        }
    };

    let mut cmd = std::process::Command::new("bwrap");
    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(sink)
        .stderr(std::process::Stdio::null());
    unsafe {
        cmd.pre_exec(move || {
            // Descriptor 3 is the pipe the reporter writes to. dup2 clears the
            // close-on-exec flag for it, which is what makes it visible inside.
            if libc::dup2(write_fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            unsafe {
                libc::close(read_fd);
                libc::close(write_fd);
            }
            let mut run = home_failure_run(&home, &e);
            run.home_failure = Some(format!(
                "the sandbox at {} could not be started on this host ({e}), so nothing could be run in it here",
                home.display()
            ));
            return (run, String::new());
        }
    };
    // The child holds the write end now; the parent must close its copy or the
    // read never sees end-of-file.
    unsafe {
        libc::close(write_fd);
    }
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        let mut buf = [0u8; 8192];
        loop {
            let n = unsafe { libc::read(read_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
            if n <= 0 {
                break;
            }
            if let Ok(s) = std::str::from_utf8(&buf[..n as usize]) {
                out.push_str(s);
            }
        }
        unsafe {
            libc::close(read_fd);
        }
        out
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let mut limit_hit = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                let size = fs::metadata(&log).map(|m| m.len() as usize).unwrap_or(0);
                if size > OUTPUT_LIMIT {
                    limit_hit = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => break None,
        }
    };
    let mut stdout = fs::read_to_string(&log).unwrap_or_default();
    if stdout.len() > OUTPUT_LIMIT {
        // The child can finish between two polls, so a burst that exits before
        // the loop looks at the log would otherwise pass with a truncated
        // record: a run that printed more than the ceiling is a failed run
        // whether or not the kill got there first. This is why
        // adv:attack/build-prints-gigabytes used to alternate between 27/fail
        // and 88/pass on the same tree.
        limit_hit = true;
        stdout.truncate(OUTPUT_LIMIT);
    }
    let stderr = fs::read_to_string(&errlog).unwrap_or_default();
    let events = reader.join().unwrap_or_default();
    let _ = fs::remove_dir_all(&home);
    reap_orphans();
    let sandbox_failed = sandbox_failed_the_run(&stderr, status, &missing_binds);
    (
        Run {
            ok: status.map(|s| s.success()).unwrap_or(false),
            exit: status.and_then(|s| s.code()),
            stdout,
            stderr,
            output_limit: limit_hit,
            namespaced: true,
            missing_binds,
            sandbox_failed,
            home_failure: None,
            host_code: None,
        },
        events,
    )
}

struct EvidenceTally {
    /// Every case the reporter announced, with its status. The declared-evidence
    /// conditions are about these ids, not about the count.
    ids: Vec<(String, String)>,
    executed: usize,
    failed: usize,
    cases: usize,
    end_seen: bool,
    rejected: usize,
}

/// Only a line that parses and carries this run's token counts. A line written by
/// anything else is discarded rather than believed.
/// The declaration file a tree may ship to say how its evidence is produced.
const DECLARATION_PATH: &str = "covenant.evidence.json";

/// Keys a declaration may not carry: the result is the verifier's to decide.
const DECLARATION_FORBIDDEN_KEYS: &[&str] =
    &["result", "score", "status", "passed", "pass", "verdict", "exitCode", "ok"];

struct EvidenceDeclaration {
    command: Vec<String>,
    claims: Vec<String>,
}

/// The file an id names, before the `::` that separates it from the test name.
fn declaration_file_of(id: &str) -> String {
    let at = id.find("::").unwrap_or(id.len());
    id[..at].trim_start_matches("./").to_string()
}

/// Read a tree's declaration, and refuse anything that is not exactly that file.
///
/// The engine refuses a symlink, a directory and a link chain pointing at the file
/// from elsewhere, and the binary has to refuse them for the same reason: a
/// declaration chooses how evidence is produced, never what it says.
fn read_evidence_declaration(root: &Path) -> Option<EvidenceDeclaration> {
    let declared = root.join(DECLARATION_PATH);
    let meta = fs::symlink_metadata(&declared).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let real = fs::canonicalize(&declared).ok()?;
    let root_real = fs::canonicalize(root).ok()?;
    if real != root_real.join(DECLARATION_PATH) {
        return None;
    }
    let raw = fs::read_to_string(&declared).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let obj = value.as_object()?;
    for key in DECLARATION_FORBIDDEN_KEYS {
        if obj.contains_key(*key) {
            return None;
        }
    }
    if obj.get("schema").and_then(|v| v.as_str()) != Some("covenant.evidence.v1") {
        return None;
    }
    let command: Vec<String> = obj
        .get("command")?
        .as_array()?
        .iter()
        .map(|c| c.as_str().map(|s| s.to_string()))
        .collect::<Option<Vec<String>>>()?;
    if command.is_empty() || command.len() > 32 {
        return None;
    }
    let claims: Vec<String> = match obj.get("claims") {
        None => Vec::new(),
        Some(v) => v
            .as_array()?
            .iter()
            .map(|c| c.as_str().map(|s| s.to_string()))
            .collect::<Option<Vec<String>>>()?,
    };
    Some(EvidenceDeclaration { command, claims })
}

/// The conditions a declared run has to satisfy, in the engine's order and words.
/// The codes the declaration judge refuses with, written in the emitter position the code
/// check reads.
///
/// The judge used to return the code as a formatted `String`, which meant these four codes
/// were emitted without ever being written as a literal anywhere the check could see them:
/// the row that names a code could be deleted and the judge would keep emitting it. Returning
/// the `Refusal` itself puts the code in the shape every other emitter in this file uses.
fn judge_declared_evidence(
    declaration: &EvidenceDeclaration,
    tally: &EvidenceTally,
    cases: &[(String, String)],
    exit_ok: bool,
    listing: &[String],
    root: &Path,
) -> Result<(), Refusal> {
    if cases.is_empty() {
        return Err(Refusal {
            code: "declaration_silent",
            detail: "the declared command emitted no evidence events on the verifier's pipe, so nothing was executed that the verifier can see".into(),
            path: None,
            line: None,
        });
    }
    for (id, _status) in cases {
        let file = declaration_file_of(id);
        // Membership, not existence. A path that resolves is not a test file: the
        // engine's condition is the tree's own test-file listing, and a check that
        // asks the filesystem instead accepts package.json, an absolute path, a
        // `../` that resolves back inside the tree, and a path through a symlinked
        // directory - four ways to name a file that ran nothing.
        if !listing.iter().any(|f| f == &file) {
            return Err(Refusal {
                code: "declaration_foreign_ids",
                detail: format!("the run reported \"{id}\", and {file} is not a test file this tree has"),
                path: None,
                line: None,
            });
        }
    }
    for claim in &declaration.claims {
        let file = declaration_file_of(claim);
        let path = root.join(&file);
        let ok = fs::symlink_metadata(&path).map(|m| m.file_type().is_file()).unwrap_or(false);
        if !ok {
            return Err(Refusal {
                code: "declaration_missing_file",
                detail: format!("the declaration claims \"{claim}\", and {file} does not exist in the tree"),
                path: None,
                line: None,
            });
        }
    }
    if !exit_ok || tally.failed > 0 || tally.executed == 0 {
        return Err(Refusal {
            code: "declaration_contradicts",
            detail: if exit_ok {
                format!(
                    "{} of {} executed tests failed; the declaration does not change that",
                    tally.failed, tally.executed
                )
            } else {
                "the declared command exited non-zero; the declaration does not change that".into()
            },
            path: None,
            line: None,
        });
    }
    Ok(())
}

fn parse_evidence(raw: &str, token: &str) -> EvidenceTally {
    let mut tally = EvidenceTally { ids: Vec::new(), executed: 0, failed: 0, cases: 0, end_seen: false, rejected: 0 };
    let mut passed = 0;
    let mut failed_from_cases = 0;
    let mut end_executed: Option<usize> = None;
    let mut end_failed: Option<usize> = None;
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            tally.rejected += 1;
            continue;
        };
        if value.get("v").and_then(|v| v.as_u64()) != Some(1) || value.get("k").and_then(|v| v.as_str()) != Some(token) {
            tally.rejected += 1;
            continue;
        }
        match value.get("t").and_then(|v| v.as_str()) {
            Some("case") => {
                let id = value.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let status = value.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !id.is_empty() && !status.is_empty() {
                    tally.ids.push((id, status));
                }
                match value.get("status").and_then(|v| v.as_str()) {
                Some("pass") => {
                    tally.cases += 1;
                    passed += 1;
                }
                Some("skip") => {
                    tally.cases += 1;
                }
                Some("fail") => {
                    tally.cases += 1;
                    failed_from_cases += 1;
                }
                    _ => tally.rejected += 1,
                }
            }
            Some("end") => {
                tally.end_seen = true;
                let n = |k: &str| value.get(k).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                end_executed = Some(n("total").saturating_sub(n("skipped")));
                end_failed = Some(n("failed"));
            }
            _ => tally.rejected += 1,
        }
    }
    // The number a row reports has to be supported by events the tree actually
    // emitted. An end line is an event like any other, so it may only lower the
    // count the case lines support - never raise it - and a failing case event
    // cannot be erased by an end line that counts none. Believing the end line
    // over the case lines is how one case line plus a total of 400 read as 400
    // executed tests on both engines.
    let from_cases = passed + failed_from_cases;
    tally.executed = match end_executed {
        Some(n) => from_cases.min(n),
        None => from_cases,
    };
    tally.failed = match end_failed {
        Some(n) => n.max(failed_from_cases),
        None => failed_from_cases,
    };
    tally
}

// ─── static substance ───────────────────────────────────────

fn is_source(rel: &str) -> bool {
    const EXTS: &[&str] = &[
        "ts", "tsx", "js", "jsx", "mjs", "cjs", "sol", "py", "go", "rs", "java", "kt", "cs", "rb", "php", "c", "h", "cpp",
    ];
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    EXTS.contains(&ext.as_str())
}

/// A Rust crate keeps its tests inline, under `#[cfg(test)]`, so a `.rs` file that
/// carries one is a test file.
///
/// The TypeScript engine has read this shape since it grew a cargo plan
/// (`isTestFile(f) || (f.endsWith(".rs") && content.includes("#[cfg(test)]"))`).
/// Without it the binary counted zero test files on a crate whose three tests passed
/// and the engine counted one, so the two disagreed about a tree both of them had
/// just run - a divergence the corpus could not see while it ran every case with
/// install: false.
fn rust_inline_tests(root: &Path, rel: &str) -> bool {
    if !rel.ends_with(".rs") {
        return false;
    }
    read_text(&root.join(rel)).map(|text| text.contains("#[cfg(test)]")).unwrap_or(false)
}

fn is_test(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let by_name = [".test.", ".spec."].iter().any(|m| name.contains(m) && is_source(rel))
        || (name.starts_with("test_") && name.ends_with(".py"))
        || name.ends_with("_test.py")
        || name.ends_with("_test.go")
        || (name.starts_with("Test") && [".java", ".kt", ".cs", ".scala"].iter().any(|e| name.ends_with(e)))
        || name.ends_with(".t.sol");
    if by_name {
        return true;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    parts[..parts.len().saturating_sub(1)].iter().any(|p| TEST_DIRS.contains(p)) && is_source(rel)
}

fn read_text(path: &Path) -> Option<String> {
    let m = fs::metadata(path).ok()?;
    if m.len() > 2 * 1024 * 1024 {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn logic_lines(root: &Path, files: &[String], tests: bool) -> usize {
    files
        .iter()
        .filter(|f| is_source(f) && is_test(f) == tests)
        .map(|f| read_text(&root.join(f)).map(|t| code_lines(&t)).unwrap_or(0))
        .sum()
}

/// Logic lines inside function and method bodies.
///
/// Same measure as the TypeScript engine's `callableLogicLines`, and it has to
/// agree with it: parity compares the two on the same tree. Python blocks are
/// read by indentation, everything else by brace depth, and a definition line
/// counts on its own so a file of one-line arrows is not invisible.
// ─── mutation evidence ──────────────────────────────────────

/// Same evidence path as the TypeScript engine: break a statement inside a
/// callable body, run the project's own test command against a copy, and require
/// the suite to notice. A test that only imports the module, or asserts around a
/// body that computes nothing, lets every mutant live.
const MUTATION_ATTEMPTS: usize = 6;
const MUTATION_REQUIRED: usize = 2;
/// Wall clock the whole sample may take, baseline runs included.
const MUTATION_BUDGET_MS: u64 = 600_000;
/// How many packages a sample may visit before it stops looking.
const MUTATION_PACKAGES: usize = 2;
const PER_PACKAGE_BUDGET_MS: u64 = MUTATION_BUDGET_MS / MUTATION_PACKAGES as u64;
/// A package's suite is refused by name when its own run leaves no room for the
/// two kills inside the package's budget. The mutant clock is three times the
/// baseline, so a timeout still means "much slower than this suite normally is".
const SLOW_SUITE_MS: u64 = PER_PACKAGE_BUDGET_MS / MUTATION_REQUIRED as u64;
const MUTANT_TIMEOUT_MIN_MS: u64 = 10_000;

struct Mutant {
    file: String,
    line: usize,
    after: String,
}

struct MutationGroupEvidence {
    /// Tree-relative package directory, "." for the root.
    key: String,
    /// Which command ran that package's suite.
    label: String,
    attempted: usize,
    killed: usize,
    /// Milliseconds this package was allowed to spend.
    budget_ms: u64,
    /// Set when this package's suite could not be used, and why.
    refused: Option<String>,
}

struct MutationEvidence {
    attempted: usize,
    killed: usize,
    survivors: Vec<String>,
    /// One entry per package the sample visited, in the order it visited them.
    groups: Vec<MutationGroupEvidence>,
    /// The slowest unmutated suite the sample ran, in milliseconds.
    baseline_ms: u64,
    /// Set when no package's suite could be used at all.
    too_slow: Option<String>,
    /// Set when the sample stopped on the budget before it had enough mutants.
    exhausted: bool,
    /// Set when a probe could not run because the host could not prepare it. A mutant
    /// nobody ran is not a mutant caught, and it is not one that survived either.
    cut_short: Option<String>,
    ///
    /// What the control edit did, which is the only thing that says whether the kills
    /// above are about behaviour. Set once per tree, on the first usable package.
    control: Option<ControlEvidence>,
}

/// The control edit: one blank line between two adjacent top-level statements.
///
/// A mutation kill is evidence of behaviour only if the suite would not have failed
/// on an edit that changes nothing. A suite that runs `prettier --check`, ESLint,
/// `black --check` or `gofmt -l` fails on a comment, a trailing newline or a renamed
/// local, and it fails on every mutant for the same reason: the bytes moved. Its
/// kills say nothing about the logic.
///
/// A single blank line between two top-level statements is the one edit those tools
/// accept: a formatter reprints the file with that line, and no token changes, so no
/// parse can move. A suite that fails on it is watching bytes, and the verifier
/// cannot tell that apart from a suite that asserts nothing - which is why a kill
/// here is a refusal by name and not a zero.
///
/// The edit is proved before it is written: the non-whitespace byte sequence is
/// compared before and after (it must be identical, which is what makes "no token
/// changed" a check rather than a claim), and both lines it sits between must be in
/// code state, so a blank line is never inserted inside a string, a template literal
/// or a block comment. There is no parser in this crate, so identical tokens are the
/// strongest proof available here.
#[derive(Clone)]
enum ControlEvidence {
    /// No boundary exists in any source file this control can edit. Recorded, and it
    /// does not read as a suite that survived the control.
    NoInsertionPoint(String),
    Survived { file: String, line: usize },
    Killed { file: String, line: usize, detail: String },
}

/// Which source languages this control may edit, and nothing else.
///
/// The list is short on purpose. A language enters it only when the scan below can
/// classify every literal form it has, and a form the scan cannot classify takes the
/// whole file out of reach rather than being guessed at. `.jsx` and `.tsx` are absent
/// because a JSX text node is not a literal the scan can see: `<p>it's fine</p>` holds
/// an apostrophe that is text, and reading it as the start of a string would corrupt
/// every boundary after it. C, C++, Java and Ruby are absent for the same reason -
/// raw strings, text blocks, heredocs and `#{}` interpolation each need a rule this
/// scan does not have.
#[derive(PartialEq, Clone, Copy)]
enum Lang {
    Js,
    Py,
    Go,
    Rs,
}

fn control_lang(file: &str) -> Option<Lang> {
    match Path::new(file).extension().and_then(|e| e.to_str()).unwrap_or("") {
        "js" | "mjs" | "cjs" | "ts" | "mts" | "cts" => Some(Lang::Js),
        "py" => Some(Lang::Py),
        "go" => Some(Lang::Go),
        "rs" => Some(Lang::Rs),
        _ => None,
    }
}

/// Whether this line ends something, so a blank line after it sits between statements.
///
/// A line ending in an operator, a comma, an open bracket or a backslash is still
/// inside the expression above it, and a blank line there is not between two
/// statements at all.
fn control_ends_statement(line: &str) -> bool {
    let t = line.trim_end();
    let Some(last) = t.chars().last() else { return false };
    if "([{,+-*/%&|=<>?:\\".contains(last) {
        return false;
    }
    !(t.ends_with("&&") || t.ends_with("||") || t.ends_with("=>"))
}

/// A line that continues the statement above it, so a boundary is not a boundary.
fn control_continuation(head: &str) -> bool {
    const PREFIXES: [&str; 21] = [
        ")", "]", "}", ".", ",", ":", "?", "&&", "||", "=>", "+", "-", "*", "/", "%", "&", "|", "^", "=", "<", ">",
    ];
    head.starts_with("?.") || PREFIXES.iter().any(|p| head.starts_with(p))
        || head.starts_with("else")
        || head.starts_with("catch")
        || head.starts_with("finally")
        || head.starts_with("elif")
        || head.starts_with("except")
        || head.starts_with("while")
        || head.starts_with("case ")
        || head.starts_with("default:")
}

/// Whether a `/` at this point opens a regular expression rather than dividing.
///
/// The classic distinction, and the scan is conservative about it in both directions:
/// a `/` that follows a value (an identifier, a number, `)` or `]`) and is not
/// followed by a space or `=` is neither a clear regex nor a clear division, so the
/// file is refused instead of guessed at. A regex that does not close on its own line
/// is refused for the same reason.
fn regex_allowed(prev: Option<char>, word: &str) -> bool {
    match prev {
        None => true,
        Some(p) => {
            matches!(
                p,
                '(' | ',' | '=' | ':' | '[' | '!' | '&' | '|' | '?' | '{' | '}' | ';' | '+' | '-' | '*' | '%' | '~' | '^' | '<' | '>'
            ) || matches!(
                word,
                "return" | "typeof" | "case" | "in" | "of" | "new" | "delete" | "void" | "instanceof" | "do" | "else" | "yield" | "await"
            )
        }
    }
}

/// Whether each line starts and ends in code, for the language the file is in.
///
/// `None` means the scan met a form it cannot classify, and the caller must refuse to
/// edit that file. That is the whole safety property: an edit that lands inside a
/// literal changes the tree's behaviour while leaving every non-whitespace byte in
/// place, so a suite that asserts on the literal's value fails and the control accuses
/// an honest tree of watching bytes. Refusing to make an edit costs nothing - the
/// clause falls back to its other terms - while a wrong edit costs a false refusal.
fn control_code_state(text: &str, lang: Lang) -> Option<(Vec<bool>, Vec<bool>)> {
    match lang {
        Lang::Js => scan_js(text),
        Lang::Py => scan_py(text),
        Lang::Go => scan_go(text),
        Lang::Rs => scan_rs(text),
    }
}

/// JavaScript and TypeScript: quotes, template literals with `${ }` nesting, comments,
/// and regex literals.
fn scan_js(text: &str) -> Option<(Vec<bool>, Vec<bool>)> {
    #[derive(PartialEq, Clone, Copy)]
    enum M {
        Code,
        Single,
        Double,
        Tmpl,
        Block,
    }
    let mut start = Vec::new();
    let mut end = Vec::new();
    let mut mode = M::Code;
    // One entry per open `${`: the brace depth inside it. A `}` at depth zero closes
    // the interpolation and returns to the template's own text.
    let mut interp: Vec<usize> = Vec::new();
    let mut prev: Option<char> = None;
    let mut word = String::new();
    for line in text.split('\n') {
        start.push(mode == M::Code && interp.is_empty());
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            let next = chars.get(i + 1).copied();
            match mode {
                M::Block => {
                    if ch == '*' && next == Some('/') {
                        mode = M::Code;
                        i += 2;
                        continue;
                    }
                }
                M::Single | M::Double => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if (mode == M::Single && ch == '\'') || (mode == M::Double && ch == '"') {
                        mode = M::Code;
                    }
                }
                M::Tmpl => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if ch == '`' {
                        mode = M::Code;
                    } else if ch == '$' && next == Some('{') {
                        interp.push(0);
                        mode = M::Code;
                        i += 2;
                        continue;
                    }
                }
                M::Code => {
                    if let Some(depth) = interp.last_mut() {
                        if ch == '{' {
                            *depth += 1;
                            i += 1;
                            continue;
                        }
                        if ch == '}' {
                            if *depth == 0 {
                                interp.pop();
                                mode = M::Tmpl;
                                i += 1;
                                continue;
                            }
                            *depth -= 1;
                            i += 1;
                            continue;
                        }
                    }
                    if ch == '/' && next == Some('/') {
                        break;
                    }
                    if ch == '/' && next == Some('*') {
                        mode = M::Block;
                        i += 2;
                        continue;
                    }
                    if ch == '\'' {
                        mode = M::Single;
                        prev = Some(ch);
                        word.clear();
                        i += 1;
                        continue;
                    }
                    if ch == '"' {
                        mode = M::Double;
                        prev = Some(ch);
                        word.clear();
                        i += 1;
                        continue;
                    }
                    if ch == '`' {
                        mode = M::Tmpl;
                        prev = Some(ch);
                        word.clear();
                        i += 1;
                        continue;
                    }
                    if ch == '/' {
                        if regex_allowed(prev, &word) {
                            let mut j = i + 1;
                            let mut closed = false;
                            let mut class = false;
                            while j < chars.len() {
                                match chars[j] {
                                    '\\' => {
                                        j += 2;
                                        continue;
                                    }
                                    '[' => class = true,
                                    ']' => class = false,
                                    '/' if !class => {
                                        closed = true;
                                        break;
                                    }
                                    _ => {}
                                }
                                j += 1;
                            }
                            if !closed {
                                return None;
                            }
                            i = j + 1;
                            prev = Some('/');
                            word.clear();
                            continue;
                        }
                        // A division, and only when the next character makes it one. `a /b`
                        // and `a /b/` are the shapes where the two readings are both
                        // plausible, and neither is guessed at.
                        match next {
                            Some(c) if c.is_whitespace() || c == '=' => {}
                            _ => return None,
                        }
                    }
                    if ch.is_alphanumeric() || ch == '_' || ch == '$' {
                        word.push(ch);
                    } else if !ch.is_whitespace() {
                        word.clear();
                    }
                    if !ch.is_whitespace() {
                        prev = Some(ch);
                    }
                }
            }
            i += 1;
        }
        // A quoted string that reaches the end of its line without closing is not a
        // string JavaScript allows; the scan cannot say what it is looking at.
        if mode == M::Single || mode == M::Double {
            return None;
        }
        end.push(mode == M::Code && interp.is_empty());
    }
    Some((start, end))
}

/// Python: `#` comments, single- and triple-quoted strings, and line continuations.
fn scan_py(text: &str) -> Option<(Vec<bool>, Vec<bool>)> {
    #[derive(PartialEq, Clone, Copy)]
    enum M {
        Code,
        One(char),
        Triple(char),
    }
    let mut start = Vec::new();
    let mut end = Vec::new();
    let mut mode = M::Code;
    for line in text.split('\n') {
        start.push(mode == M::Code);
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            match mode {
                M::Code => {
                    if ch == '#' {
                        break;
                    }
                    if ch == '\'' || ch == '"' {
                        if chars.get(i + 1) == Some(&ch) && chars.get(i + 2) == Some(&ch) {
                            mode = M::Triple(ch);
                            i += 3;
                            continue;
                        }
                        mode = M::One(ch);
                    }
                }
                M::One(q) => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if ch == q {
                        mode = M::Code;
                    }
                }
                M::Triple(q) => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if ch == q && chars.get(i + 1) == Some(&q) && chars.get(i + 2) == Some(&q) {
                        mode = M::Code;
                        i += 3;
                        continue;
                    }
                }
            }
            i += 1;
        }
        // A single-quoted string continues across the newline only behind a backslash.
        if let M::One(_) = mode {
            if line.trim_end().ends_with('\\') {
                // continued on the next line
            } else {
                return None;
            }
        }
        end.push(mode == M::Code);
    }
    Some((start, end))
}

/// Go: `//` and `/* */` comments, interpreted strings, rune literals and raw strings.
fn scan_go(text: &str) -> Option<(Vec<bool>, Vec<bool>)> {
    #[derive(PartialEq, Clone, Copy)]
    enum M {
        Code,
        Quoted,
        Rune,
        Raw,
        Block,
    }
    let mut start = Vec::new();
    let mut end = Vec::new();
    let mut mode = M::Code;
    for line in text.split('\n') {
        start.push(mode == M::Code);
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            let next = chars.get(i + 1).copied();
            match mode {
                M::Block => {
                    if ch == '*' && next == Some('/') {
                        mode = M::Code;
                        i += 2;
                        continue;
                    }
                }
                M::Quoted | M::Rune => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if (mode == M::Quoted && ch == '"') || (mode == M::Rune && ch == '\'') {
                        mode = M::Code;
                    }
                }
                M::Raw => {
                    if ch == '`' {
                        mode = M::Code;
                    }
                }
                M::Code => {
                    if ch == '/' && next == Some('/') {
                        break;
                    }
                    if ch == '/' && next == Some('*') {
                        mode = M::Block;
                        i += 2;
                        continue;
                    }
                    if ch == '"' {
                        mode = M::Quoted;
                    } else if ch == '\'' {
                        mode = M::Rune;
                    } else if ch == '`' {
                        mode = M::Raw;
                    }
                }
            }
            i += 1;
        }
        // A rune or an interpreted string that runs past its line is not Go.
        if mode == M::Quoted || mode == M::Rune {
            return None;
        }
        end.push(mode == M::Code);
    }
    Some((start, end))
}

/// Rust: nested block comments, raw strings with any number of hashes, byte strings,
/// char literals, and lifetimes - which are the one place a `'` is not a quote.
fn scan_rs(text: &str) -> Option<(Vec<bool>, Vec<bool>)> {
    #[derive(PartialEq, Clone, Copy)]
    enum M {
        Code,
        Quoted,
        Char,
        /// A raw string, carrying how many `#` it closes with.
        Raw(usize),
        /// A block comment, carrying its nesting depth.
        Block(usize),
    }
    let mut start = Vec::new();
    let mut end = Vec::new();
    let mut mode = M::Code;
    for line in text.split('\n') {
        start.push(mode == M::Code);
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            let next = chars.get(i + 1).copied();
            match mode {
                M::Block(depth) => {
                    if ch == '/' && next == Some('*') {
                        mode = M::Block(depth + 1);
                        i += 2;
                        continue;
                    }
                    if ch == '*' && next == Some('/') {
                        mode = if depth <= 1 { M::Code } else { M::Block(depth - 1) };
                        i += 2;
                        continue;
                    }
                }
                M::Quoted => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if ch == '"' {
                        mode = M::Code;
                    }
                }
                M::Char => {
                    if ch == '\\' {
                        i += 2;
                        continue;
                    }
                    if ch == '\'' {
                        mode = M::Code;
                    }
                }
                M::Raw(hashes) => {
                    if ch == '"' && chars.get(i + 1..i + 1 + hashes).map(|s| s.iter().all(|c| *c == '#')).unwrap_or(hashes == 0) {
                        mode = M::Code;
                        i += 1 + hashes;
                        continue;
                    }
                }
                M::Code => {
                    if ch == '/' && next == Some('/') {
                        break;
                    }
                    if ch == '/' && next == Some('*') {
                        mode = M::Block(1);
                        i += 2;
                        continue;
                    }
                    // r"..." / r#"..."# / br#"..."# / b"..."
                    if ch == 'r' || ch == 'b' {
                        let mut j = i + 1;
                        if ch == 'b' && chars.get(j) == Some(&'r') {
                            j += 1;
                        }
                        if ch == 'r' || (ch == 'b' && chars.get(i + 1) == Some(&'r')) {
                            let mut hashes = 0;
                            while chars.get(j + hashes) == Some(&'#') {
                                hashes += 1;
                            }
                            if chars.get(j + hashes) == Some(&'"') {
                                let before_ok = i == 0
                                    || !(chars[i - 1].is_alphanumeric() || chars[i - 1] == '_');
                                if !before_ok {
                                    // `wordr"..."` is not a raw string prefix; treat as code.
                                } else {
                                    mode = M::Raw(hashes);
                                    i = j + hashes + 1;
                                    continue;
                                }
                            }
                        }
                    }
                    if ch == '"' {
                        mode = M::Quoted;
                    } else if ch == '\'' {
                        // A char literal closes on its own line; anything else is a
                        // lifetime, which holds no quote at all. The two are told apart
                        // by looking for the closing quote before the end of the line.
                        let mut j = i + 1;
                        let mut closes = false;
                        while j < chars.len() {
                            if chars[j] == '\\' {
                                j += 2;
                                continue;
                            }
                            if chars[j] == '\'' {
                                closes = true;
                                break;
                            }
                            j += 1;
                        }
                        if closes {
                            mode = M::Char;
                        } else if chars.get(i + 1).map(|c| c.is_alphabetic() || *c == '_').unwrap_or(false) {
                            // A lifetime: skip its identifier and stay in code.
                            i += 1;
                            while chars.get(i).map(|c| c.is_alphanumeric() || *c == '_').unwrap_or(false) {
                                i += 1;
                            }
                            continue;
                        } else {
                            return None;
                        }
                    }
                }
            }
            i += 1;
        }
        if mode == M::Char || mode == M::Quoted {
            if mode == M::Char {
                return None;
            }
        }
        end.push(mode == M::Code);
    }
    Some((start, end))
}

/// The first boundary a blank line can go in, and the proof that it changes no token.
///
/// Returns a reason rather than a site when no boundary exists: a file with one
/// top-level statement has no insertion point, and that is a fact to record rather
/// than a failure to hide. A file whose scan came back uncertain is not editable for
/// the same reason - refusing an edit is safe, and making a wrong one is not.
fn control_edit_site(root: &Path, files: &[String], prefer: &[String]) -> Result<(String, usize), String> {
    let mut order: Vec<String> = Vec::new();
    for f in prefer.iter().chain(files.iter()) {
        if control_lang(f).is_some() && !order.contains(f) {
            order.push(f.clone());
        }
    }
    if order.is_empty() {
        return Err("no source file in a language this control can edit".into());
    }
    let mut uncertain = 0usize;
    for file in order {
        let lang = control_lang(&file).unwrap();
        let Some(text) = read_text(&root.join(&file)) else { continue };
        let Some((start, end)) = control_code_state(&text, lang) else {
            uncertain += 1;
            continue;
        };
        let lines: Vec<&str> = text.split('\n').collect();
        for i in 0..lines.len().saturating_sub(1) {
            if lines[i].trim().is_empty() || lines[i + 1].trim().is_empty() {
                continue;
            }
            // Two adjacent statements, at the same indentation, with no blank line
            // already between them. Top level is not required and was the wrong rule:
            // ordinary formatted code puts a blank line between top-level functions, so
            // a top-level-only boundary exists in almost no real file and the probe
            // could never fire. A blank line between two statements is insignificant at
            // any depth in all five languages, and a formatter accepts one there - which
            // is exactly what makes it the control.
            let indent = |l: &str| l.len() - l.trim_start().len();
            if indent(lines[i]) != indent(lines[i + 1]) {
                continue;
            }
            if !control_ends_statement(lines[i]) {
                continue;
            }
            if control_continuation(lines[i + 1].trim_start()) {
                continue;
            }
            // A decorator must stay attached to the definition it decorates: a blank
            // line between them is a SyntaxError in Python, so the edit would break the
            // file and every decorated suite would be refused as byte-watching. The
            // line above ending a statement is not enough to see this, because a
            // decorator call ends in `)` like any other statement.
            if lang == Lang::Py && lines[i].trim_start().starts_with('@') {
                continue;
            }
            if !end[i] || !start[i + 1] {
                continue;
            }
            if !lines[..=i].iter().any(|l| !l.trim().is_empty()) {
                continue;
            }
            let mut out: Vec<&str> = Vec::new();
            out.extend_from_slice(&lines[..=i]);
            out.push("");
            out.extend_from_slice(&lines[i + 1..]);
            let edited = out.join("\n");
            // The token check: the same non-whitespace bytes in the same order. It is
            // not the safety property - a blank line inside a template literal leaves
            // every non-whitespace byte in place and changes the string - so it only
            // proves that nothing but whitespace moved. The code-state scan above is
            // what keeps the edit out of a literal.
            let same_tokens = edited.chars().filter(|c| !c.is_whitespace()).eq(text.chars().filter(|c| !c.is_whitespace()));
            if !same_tokens {
                continue;
            }
            return Ok((file, i));
        }
    }
    if uncertain > 0 {
        return Err(format!(
            "no boundary in a source file this control can edit; {uncertain} file(s) held a literal form the scan cannot classify, so no edit was made"
        ));
    }
    Err("no two adjacent statements at the same indentation in any source file this control can edit".into())
}

struct MutationGroup {
    key: String,
    label: String,
    step: Step,
    mutants: Vec<Mutant>,
}

fn mutate_line(line: &str) -> Option<String> {
    let bytes: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            let mut end = i;
            while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == '.') {
                end += 1;
            }
            let prev_ok = start == 0 || !(bytes[start - 1].is_alphanumeric() || bytes[start - 1] == '_');
            if prev_ok {
                let text: String = bytes[start..end].iter().collect();
                if let Ok(value) = text.parse::<f64>() {
                    let next = if value.fract() == 0.0 {
                        format!("{}", value as i64 + 1)
                    } else {
                        format!("{}", value + 0.5)
                    };
                    let mut out = String::new();
                    out.extend(&bytes[..start]);
                    out.push_str(&next);
                    out.extend(&bytes[end..]);
                    return Some(out);
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    for (from, to) in [
        ("!==", "==="),
        ("===", "!=="),
        ("!=", "=="),
        ("==", "!="),
        (">=", "<"),
        ("<=", ">"),
        (">", "<="),
        ("<", ">="),
    ] {
        if let Some(pos) = line.find(from) {
            let mut out = String::from(&line[..pos]);
            out.push_str(to);
            out.push_str(&line[pos + from.len()..]);
            return Some(out);
        }
    }
    None
}

/// Relative import specifiers written in a test file.
fn import_specifiers(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let markers = [
        "from \"", "from '", "require(\"", "require('", "import(\"", "import('", "import \"", "import '",
    ];
    for line in text.lines() {
        for m in markers {
            let mut at = 0usize;
            while let Some(pos) = line[at..].find(m) {
                let start = at + pos + m.len();
                let quote = if m.ends_with('"') { '"' } else { '\'' };
                if let Some(end) = line[start..].find(quote) {
                    let spec = &line[start..start + end];
                    if !spec.is_empty() && !out.iter().any(|s| s == spec) {
                        out.push(spec.to_string());
                    }
                }
                at = start;
            }
        }
    }
    out
}

/// A relative path with `.` and `..` resolved, as a tree-relative path.
fn normalize_rel(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

/// A relative import resolved to a tree-relative file, or None.
fn resolve_import(from_file: &str, spec: &str, known: &[String]) -> Option<String> {
    if !spec.starts_with('.') {
        return None;
    }
    let dir = match from_file.rfind('/') {
        Some(i) => &from_file[..i],
        None => "",
    };
    let base = normalize_rel(&format!("{dir}/{spec}"));
    let mut candidates: Vec<String> = vec![base.clone()];
    for (from, to) in [(".js", ".ts"), (".js", ".tsx"), (".js", ".mts"), (".mjs", ".mts")] {
        if let Some(stripped) = base.strip_suffix(from) {
            candidates.push(format!("{stripped}{to}"));
        }
    }
    candidates.push(format!("{base}.ts"));
    candidates.push(format!("{base}.tsx"));
    candidates.push(format!("{base}.js"));
    candidates.push(format!("{base}/index.ts"));
    candidates.push(format!("{base}/index.js"));
    candidates.into_iter().find(|c| known.iter().any(|k| k == c))
}

/// The tree-relative directory of the nearest package.json above a file.
fn nearest_package(root: &Path, file: &str) -> String {
    let mut dir = match file.rfind('/') {
        Some(i) => file[..i].to_string(),
        None => return ".".into(),
    };
    loop {
        if dir.is_empty() {
            return ".".into();
        }
        if root.join(&dir).join("package.json").exists() {
            return dir;
        }
        match dir.rfind('/') {
            Some(i) => dir.truncate(i),
            None => return ".".into(),
        }
    }
}

fn command_path(name: &str) -> Option<String> {
    std::process::Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {name}"))
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|p| !p.is_empty())
}

/// A package's suite command: its own `npm test`, with the node that runs the
/// scripts on PATH and the whole tree bound - a workspace hoists node_modules to
/// the repository root, so binding the package alone hides its dependencies.
fn package_step(root: &Path, pkg: &str, fallback: &Step) -> (Step, String) {
    let name = if pkg == "." { "root".to_string() } else { pkg.to_string() };
    if pkg == "." {
        return (fallback.clone(), format!("{name}: the declared test command"));
    }
    let manifest = fs::read_to_string(root.join(pkg).join("package.json")).unwrap_or_default();
    if !manifest.contains("\"test\"") {
        return (fallback.clone(), format!("{name}: the declared test command"));
    }
    // Cloned from the fallback and changed, rather than assembled from the fields we
    // remember: the hand-built version copied binds and env and silently dropped
    // ro_binds, which is safe today only because a node plan sets none - the same
    // "safe by accident" the python compile proof had before it was fixed.
    let mut step_out = fallback.clone();
    step_out.cmd = command_path("npm").unwrap_or_else(|| "npm".into());
    step_out.args = vec!["test".into()];
    step_out.network = false;
    step_out.binds = vec![root.to_path_buf()];
    let mut path = String::new();
    if let Some(nd) = node_binary_dir() {
        path.push_str(&nd.to_string_lossy());
        path.push(':');
    }
    path.push_str("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    let mut env: Vec<(String, String)> = fallback.env.iter().filter(|(k, _)| k != "PATH").cloned().collect();
    env.push(("PATH".into(), path));
    step_out.env = env;
    (step_out, format!("{name}: npm test"))
}

/// A package's own build command, or None when it declares none.
fn package_build(root: &Path, pkg: &str, fallback: &Step) -> Option<Step> {
    let manifest = fs::read_to_string(root.join(pkg).join("package.json")).ok()?;
    if !manifest.contains("\"build\"") {
        return None;
    }
    // The same clone-and-change as package_step, for the same reason.
    let mut build = fallback.clone();
    build.cmd = command_path("npm").unwrap_or_else(|| "npm".into());
    build.args = vec!["run".into(), "build".into()];
    build.network = false;
    build.binds = vec![root.to_path_buf()];
    let mut path = String::new();
    if let Some(nd) = node_binary_dir() {
        path.push_str(&nd.to_string_lossy());
        path.push(':');
    }
    path.push_str("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    let mut env: Vec<(String, String)> = fallback.env.iter().filter(|(k, _)| k != "PATH").cloned().collect();
    env.push(("PATH".into(), path));
    build.env = env;
    Some(build)
}

/// Candidate mutants, grouped by the package whose suite would prove them.
///
/// A candidate file is one a test file imports by resolved path - not one whose
/// callable names happen to appear in a test, which found demo scripts nothing
/// runs - and the suite that runs is the package's own, because a root script
/// covering two of three workspaces says nothing about the third. A tree with no
/// relative imports at all has no import graph to read and keeps the declared
/// command over the whole tree.
fn mutation_groups(root: &Path, files: &[String], test_files: &[String], fallback: &Step) -> Vec<MutationGroup> {
    let imported = imported_source_files(root, files, test_files);
    let mut groups: Vec<MutationGroup> = Vec::new();
    for file in files {
        let Some(text) = read_text(&root.join(file)) else { continue };
        let lines: Vec<&str> = text.lines().collect();
        let (_, bodies, starts) = callable_scan(&text, file);
        let mut candidates: Vec<usize> = starts.into_iter().chain(bodies).collect();
        candidates.sort_unstable();
        candidates.dedup();
        let mut sites: Vec<Mutant> = Vec::new();
        for index in candidates {
            let Some(line) = lines.get(index) else { continue };
            if !is_code_line(line) {
                continue;
            }
            if let Some(after) = mutate_line(line) {
                if after != *line {
                    sites.push(Mutant { file: file.clone(), line: index, after });
                }
            }
        }
        if sites.is_empty() {
            continue;
        }
        if !imported.is_empty() && !imported.contains(file) {
            continue;
        }
        let pkg = if imported.is_empty() { ".".to_string() } else { nearest_package(root, file) };
        if let Some(group) = groups.iter_mut().find(|g| g.key == pkg) {
            group.mutants.extend(sites);
        } else {
            let (step_out, label) = package_step(root, &pkg, fallback);
            groups.push(MutationGroup { key: pkg, label, step: step_out, mutants: sites });
        }
    }
    groups.sort_by(|a, b| b.mutants.len().cmp(&a.mutants.len()).then(a.key.cmp(&b.key)));
    groups.truncate(MUTATION_PACKAGES);
    groups
}

/// How much of the small-tree claim rests on execution rather than on text.
///
/// A line count inside a function body is still text. The only cheap evidence that
/// the suite proves the logic is to break the logic and see the suite notice, so
/// callable bodies are mutated and the package's own suite is run against the
/// mutated tree. The baseline comes first, per package: without it a timeout says
/// nothing about the mutant, only about the suite.
fn mutation_evidence(
    root: &Path,
    fallback: &Step,
    files: &[String],
    test_files: &[String],
    pipe: Option<(&Path, &str)>,
) -> MutationEvidence {
    let groups = mutation_groups(root, files, test_files, fallback);
    let mut evidence = MutationEvidence {
        attempted: 0,
        killed: 0,
        survivors: Vec::new(),
        groups: Vec::new(),
        baseline_ms: 0,
        too_slow: None,
        exhausted: false,
        cut_short: None,
        control: None,
    };
    let started = std::time::Instant::now();
    // A step that carries the evidence token writes to the verifier's pipe, so the
    // probe opens one too. Without it the write fails and the error reads as a suite
    // that does not pass on the unmutated tree, which is a refusal nobody can see the
    // reason for.
    let probe = |st: &Step, cwd: &Path, ms: u64| -> Run {
        match pipe {
            Some((dir, tok)) => run_with_evidence(st, cwd, ms, dir, tok, &sandbox_home()).0,
            None => run_step(st, cwd, ms),
        }
    };
    for group in &groups {
        if evidence.killed >= MUTATION_REQUIRED {
            break;
        }
        if started.elapsed().as_millis() as u64 > MUTATION_BUDGET_MS {
            evidence.exhausted = true;
            break;
        }
        let cwd = if group.key == "." { root.to_path_buf() } else { root.join(&group.key) };
        let mut record = MutationGroupEvidence {
            key: group.key.clone(),
            label: group.label.clone(),
            attempted: 0,
            killed: 0,
            budget_ms: PER_PACKAGE_BUDGET_MS,
            refused: None,
        };
        let baseline_start = std::time::Instant::now();
        let baseline = probe(&group.step, &cwd, SLOW_SUITE_MS);
        let baseline_ms = baseline_start.elapsed().as_millis() as u64;
        evidence.baseline_ms = evidence.baseline_ms.max(baseline_ms);
        let timed_out = baseline.exit.is_none() && !baseline.ok;
        if timed_out || baseline_ms > SLOW_SUITE_MS {
            record.refused = Some(format!(
                "its suite did not finish inside the {}s a mutable suite may take",
                SLOW_SUITE_MS / 1000
            ));
            evidence.groups.push(record);
            continue;
        }
        if !baseline.ok {
            let said = baseline
                .stderr
                .lines()
                .chain(baseline.stdout.lines())
                .find(|l| !l.trim().is_empty())
                .unwrap_or("it printed no failure");
            record.refused = Some(format!(
                "its suite does not pass on the unmutated tree: {}",
                said.trim().chars().take(160).collect::<String>()
            ));
            evidence.groups.push(record);
            continue;
        }
        // The control edit, once per tree, on the first package whose suite could be
        // used. A kill here is not a mutant caught: it is the suite failing on an edit
        // that changed no token, which means its kills are a byte comparison. The run
        // gets the same retry the baseline gets, because a first failure is at least as
        // likely to be the environment as the tree, and only a second failure is
        // evidence.
        if evidence.control.is_none() {
            let prefer: Vec<String> = group.mutants.iter().map(|m| m.file.clone()).collect();
            match control_edit_site(root, files, &prefer) {
                Err(reason) => evidence.control = Some(ControlEvidence::NoInsertionPoint(reason)),
                Ok((file, line)) => {
                    let path = root.join(&file);
                    match read_text(&path) {
                        None => {
                            evidence.control = Some(ControlEvidence::NoInsertionPoint(format!("could not read {file}")))
                        }
                        Some(original) => {
                            let lines: Vec<&str> = original.split('\n').collect();
                            let mut out: Vec<&str> = Vec::new();
                            out.extend_from_slice(&lines[..=line]);
                            out.push("");
                            out.extend_from_slice(&lines[line + 1..]);
                            let _ = fs::write(&path, out.join("\n"));
                            if let Some(dir) = path.parent() {
                                let _ = fs::remove_dir_all(dir.join("__pycache__"));
                            }
                            let ahead = std::time::SystemTime::now() + std::time::Duration::from_secs(2);
                            if let Ok(handle) = fs::File::options().write(true).open(&path) {
                                let _ = handle.set_modified(ahead);
                            }
                            let mut failed = false;
                            let mut said = String::new();
                            for _ in 0..2 {
                                let run = probe(&group.step, &cwd, MUTANT_TIMEOUT_MIN_MS.max(baseline_ms * 3));
                                if run.ok {
                                    failed = false;
                                    break;
                                }
                                failed = true;
                                said = run
                                    .stderr
                                    .lines()
                                    .chain(run.stdout.lines())
                                    .find(|l| !l.trim().is_empty())
                                    .unwrap_or("it exited non-zero and printed no failure line")
                                    .trim()
                                    .chars()
                                    .take(160)
                                    .collect();
                                if run.exit.is_none() {
                                    break;
                                }
                            }
                            let _ = fs::write(&path, &original);
                            if let Some(dir) = path.parent() {
                                let _ = fs::remove_dir_all(dir.join("__pycache__"));
                            }
                            evidence.control = Some(if failed {
                                ControlEvidence::Killed { file, line, detail: said }
                            } else {
                                ControlEvidence::Survived { file, line }
                            });
                        }
                    }
                }
            }
        }
        let mutant_timeout = MUTANT_TIMEOUT_MIN_MS.max(baseline_ms * 3);
        let group_start = std::time::Instant::now();
        // The mutant is written into the tree itself and put back afterwards: a
        // copy is not the tree the suite passed on.
        for mutant in &group.mutants {
            if evidence.killed >= MUTATION_REQUIRED {
                break;
            }
            if group_start.elapsed().as_millis() as u64 > PER_PACKAGE_BUDGET_MS {
                evidence.exhausted = true;
                break;
            }
            if evidence.attempted >= MUTATION_ATTEMPTS {
                break;
            }
            let path = root.join(&mutant.file);
            let Some(original) = read_text(&path) else { continue };
            let mut lines: Vec<String> = original.lines().map(|l| l.to_string()).collect();
            if mutant.line >= lines.len() {
                continue;
            }
            lines[mutant.line] = mutant.after.clone();
            let _ = fs::write(&path, lines.join("\n"));
            // A mutant must not be able to load code compiled from the unmutated
            // file. Python keys its cache on the source's size and whole-second
            // mtime, and a line mutation keeps the length: without this the
            // interpreter runs the cached copy, the suite passes, and a suite that
            // would have caught the change is recorded as one that did not.
            if let Some(dir) = path.parent() {
                let _ = fs::remove_dir_all(dir.join("__pycache__"));
            }
            let ahead = std::time::SystemTime::now() + std::time::Duration::from_secs(2);
            if let Ok(file) = fs::File::options().write(true).open(&path) {
                let _ = file.set_modified(ahead);
            }
            let remaining = PER_PACKAGE_BUDGET_MS.saturating_sub(group_start.elapsed().as_millis() as u64).max(1_000);
            // A kill is a failing case event whose id names a test file, not a non-zero
            // exit: a hash guard exits 1, a hang times out, an import-only suite exits
            // 0, and none of them reports a failing test.
            let (run, stillborn, caught) = match pipe {
                Some((dir, tok)) => {
                    let (run, events) = run_with_evidence(&group.step, &cwd, mutant_timeout.min(remaining), dir, tok, &sandbox_home());
                    let seen = parse_evidence(&events, tok);
                    let stillborn = !run.ok && seen.cases == 0;
                    let caught = seen.ids.iter().any(|(id, status)| {
                        if status != "fail" {
                            return false;
                        }
                        // A reporter we supply may name the test alone (node:test does),
                        // so an id with no file part is a failing test; an id that names a
                        // file has to name one of the tree's own test files.
                        if !id.contains("::") {
                            return !id.is_empty();
                        }
                        let file = declaration_file_of(id);
                        test_files.iter().any(|f| f == &file)
                    });
                    (run, stillborn, caught)
                }
                // No pipe means no event stream to read: a Go, C, pytest or npm suite
                // prints its own summary and the verifier counts it elsewhere, so those
                // arms keep the exit code as their criterion.
                None => {
                    let run = run_step(&group.step, &cwd, mutant_timeout.min(remaining));
                    // A run the host could not prepare is not a mutant caught: no exit at
                    // all, a mount that could not be made, or bwrap's own abort on stderr all
                    // mean the command did not start, and reading `!run.ok` alone handed the
                    // tree credit for a failure it could arrange itself.
                    let caught = !run.ok && run.exit.is_some() && sandbox_refused_the_run(&run).is_none();
                    (run, false, caught)
                }
            };
            let _ = fs::write(&path, &original);
            if let Some(said) = sandbox_refused_the_run(&run) {
                // The row says the probe was cut short rather than that the tree survived
                // every mutant, and the plan hears the same sentence as every other site.
                if evidence.cut_short.is_none() {
                    evidence.cut_short = Some(said);
                }
            }
            evidence.attempted += 1;
            record.attempted += 1;
            if run.exit.is_none() || stillborn {
                // A hang is not a mutant caught, and a mutant that dies at module load is
                // stillborn: neither ran a test, so neither noticed anything.
                evidence.attempted = evidence.attempted.saturating_sub(1);
                record.attempted = record.attempted.saturating_sub(1);
            } else if caught {
                evidence.killed += 1;
                record.killed += 1;
            } else {
                evidence.survivors.push(format!("{}:{}", mutant.file, mutant.line + 1));
            }
        }
        evidence.groups.push(record);
    }
    // Put the artefacts back: a suite usually builds first, so a mutant run leaves
    // dist/ compiled from mutated source, and restoring the source does not rebuild
    // it. The tree would be left with a binary that does not match its own code.
    for record in &evidence.groups {
        if record.refused.is_some() {
            continue;
        }
        if let Some(build) = package_build(root, &record.key, fallback) {
            let cwd = if record.key == "." { root.to_path_buf() } else { root.join(&record.key) };
            let _ = run_step(&build, &cwd, 300_000);
        }
    }
    if !evidence.groups.is_empty() && evidence.groups.iter().all(|g| g.refused.is_some()) {
        evidence.too_slow = Some(format!(
            "no package's suite could be used: {}",
            evidence
                .groups
                .iter()
                .map(|g| format!("{} {}", g.key, g.refused.clone().unwrap_or_default()))
                .collect::<Vec<String>>()
                .join("; ")
        ));
    }
    evidence
}

// ─── the surface a suite is about ───────────────────────────
//
// Two numbers the engine states in a gate's detail, reproduced here because a
// gate that says two different things depending on which engine scored it is not
// one gate. Both are measured from shape, as the engine measures them, and the
// shapes are the engine's (mcp/src/lib/verify.ts, callableNames and
// publicCallables), blind spots included: a control-flow line written
// `while (...) {` counts as a name there, so it counts here.

/// Three public callables named, or the whole surface when it is smaller.
///
/// Not a fraction, for the reason the engine gives: the corpus's own good case
/// `monorepo` names three of forty exports per package, so a fraction refuses a
/// deliverable the corpus calls legitimate. The rule refuses a suite that proves
/// two callables of forty and passes one that proves three.
const PUBLIC_CALLABLE_FLOOR: usize = 3;

fn c_ident_start(ch: char) -> bool {
    ch.is_alphabetic() || ch == '_' || ch == '$'
}

fn c_ident(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '$'
}

/// Skip spaces and tabs only.
fn skip_blank(c: &[char], mut i: usize) -> usize {
    while i < c.len() && (c[i] == ' ' || c[i] == '\t') {
        i += 1;
    }
    i
}

/// Skip any whitespace, newlines included.
fn skip_space(c: &[char], mut i: usize) -> usize {
    while i < c.len() && c[i].is_whitespace() {
        i += 1;
    }
    i
}

/// Read an identifier at `i`, after any spaces.
fn ident_at(c: &[char], i: usize) -> Option<(String, usize)> {
    let mut j = skip_blank(c, i);
    if j >= c.len() || !c_ident_start(c[j]) {
        return None;
    }
    let start = j;
    while j < c.len() && c_ident(c[j]) {
        j += 1;
    }
    Some((c[start..j].iter().collect(), j))
}

/// Does `word` sit at `i` as a whole word?
fn word_at(c: &[char], i: usize, word: &str) -> bool {
    let w: Vec<char> = word.chars().collect();
    if i + w.len() > c.len() || c[i..i + w.len()] != w[..] {
        return false;
    }
    let before_ok = i == 0 || !c_ident(c[i - 1]);
    let after = i + w.len();
    let after_ok = after >= c.len() || !c_ident(c[after]);
    before_ok && after_ok
}

fn dedup(names: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// The source files a test file imports by resolved path.
///
/// Shared by the mutation sample and the public-surface measure: both ask what
/// the suite is about, and both must answer it the same way, or a file can count
/// toward one number and not the other.
fn imported_source_files(root: &Path, files: &[String], test_files: &[String]) -> Vec<String> {
    let mut imported: Vec<String> = Vec::new();
    for test in test_files {
        let Some(text) = read_text(&root.join(test)) else { continue };
        for spec in import_specifiers(&text) {
            if let Some(target) = resolve_import(test, &spec, files) {
                if !test_files.contains(&target) && !imported.contains(&target) {
                    imported.push(target);
                }
            }
        }
    }
    imported
}

/// The names a file defines as callables, in source order.
fn callable_names(text: &str, rel: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if rel.to_lowercase().ends_with(".py") {
        for line in text.lines() {
            let t = line.trim_start();
            let mut rest = t;
            if let Some(after) = rest.strip_prefix("async") {
                if after.starts_with(|ch: char| ch.is_whitespace()) {
                    rest = after.trim_start();
                }
            }
            let Some(after) = rest.strip_prefix("def") else { continue };
            if !after.starts_with(|ch: char| ch.is_whitespace()) {
                continue;
            }
            let c: Vec<char> = after.chars().collect();
            if let Some((name, j)) = ident_at(&c, 0) {
                let j = skip_blank(&c, j);
                if j < c.len() && c[j] == '(' {
                    names.push(name);
                }
            }
        }
        return dedup(names);
    }
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    let c: Vec<char> = text.chars().collect();
    // `function NAME (`
    for i in 0..c.len() {
        if word_at(&c, i, "function") {
            if let Some((name, j)) = ident_at(&c, i + 8) {
                let j = skip_blank(&c, j);
                if j < c.len() && c[j] == '(' {
                    names.push(name);
                }
            }
        }
    }
    // `const NAME = (` - a binding only counts when it is bound to a function.
    for kw in ["const", "let", "var"] {
        for i in 0..c.len() {
            if word_at(&c, i, kw) {
                if let Some((name, mut j)) = ident_at(&c, i + kw.len()) {
                    j = skip_blank(&c, j);
                    if j < c.len() && c[j] == '=' {
                        j = skip_blank(&c, j + 1);
                        if word_at(&c, j, "async") {
                            j = skip_blank(&c, j + 5);
                        }
                        if j < c.len() && c[j] == '(' {
                            names.push(name);
                        }
                    }
                }
            }
        }
    }
    // `modifier* NAME(...) {` - a method, and also a control-flow line. The shape
    // cannot tell the two apart on its own, so the leading word is checked
    // against this language's control-flow words: `while (value >= 1024) {` is a
    // loop, while `match (pattern) {` is a statement in Rust and a method in
    // JavaScript (see control_flow_words).
    //
    // The same loop reads `modifier* TYPE NAME(...) {`, which is how C, C++,
    // Java, C# and Kotlin write a definition: without it `int main (void) {` and
    // `public int size () {` were not callables in any language, and a tree in
    // any of them contributed almost nothing to the callable count.
    //
    // This is the same guard the logic-line scan uses: callable_scan calls
    // is_callable_start with the same extension, so the two counters share one
    // control-flow rule. They used to not: the scan read a union of every
    // language's words while this one read the file's, and a JavaScript method
    // named `match` was a callable here and not a callable start there.
    //
    // Sharing the control-flow rule is not sharing the shape rule, and this port
    // used to say so as an open divergence: the TypeScript scan's own return-type
    // pattern read neither a leading annotation nor a trailing qualifier, so
    // `@Override public int size () {` and `void foo () const {` were callables to
    // this counter and zero callable starts to that scan. This scan reads the name
    // before the parameter list, so it always counted both; the engine now reads
    // this counter's shapes too, and the two agree on the shape as well as the
    // word. See DEFINITION_SHAPES in verify.ts.
    for start in line_starts(&c) {
        let mut j = skip_blank(&c, start);
        // A line that opens with a statement word in this language is not a
        // definition, whatever shape it takes. The typed shape reads `else if (x) {`
        // as a definition called `if`, and the bare `NAME(...) {` shape reads
        // `yield (int x) {` as one called `yield` - a definition in C++, a statement
        // in Rust. The scan has always made this check; the counter did not, so the
        // two disagreed about exactly the lines the statement table exists for.
        if let Some((word, _)) = ident_at(&c, j) {
            // Which words can exclude the line depends on the shape: the bare
            // `NAME(...) {` shape is a method name, and in JavaScript and
            // TypeScript a property name may be any IdentifierName, so `do (t) {`
            // and `try (f) {` are definitions there. A typed or function shape
            // captures an identifier, where the reserved words do apply.
            let bare = matches!(name_before_brace(&c, j), Some(name) if name == word)
                || line_is_bare_wrapped(&c[j..].iter().collect::<String>(), &word);
            let position = if bare { NamePosition::Method } else { NamePosition::Leading };
            if !may_name_definition(&word, &ext, position) {
                continue;
            }
        }
        loop {
            let mut advanced = false;
            for kw in ["public", "private", "protected", "static", "async", "readonly"] {
                if word_at(&c, j, kw) {
                    // A modifier is only a modifier when a name follows it. `static
                    // (t) {` is a method called `static` - legal in a JavaScript
                    // class body - and stripping the word left nothing for
                    // `definition_name` to name, so this counter missed a definition
                    // the TypeScript counter counted. The differential table found
                    // it: 190 rows of disagreement, all of this one shape.
                    let after = skip_blank(&c, j + kw.len());
                    if after < c.len() && c[after] == '(' {
                        break;
                    }
                    j = after;
                    advanced = true;
                    break;
                }
            }
            if !advanced {
                break;
            }
        }
        if let Some(name) = definition_name(&c, j, &ext) {
            names.push(name);
        }
    }
    dedup(names)
}

/// The name that starts an argument list closing into a brace: `NAME(...) {`.
fn name_before_brace(c: &[char], i: usize) -> Option<String> {
    let (name, k) = ident_at(c, i)?;
    let k = skip_blank(c, k);
    if k >= c.len() || c[k] != '(' {
        return None;
    }
    let mut m = k + 1;
    while m < c.len() && c[m] != ')' {
        m += 1;
    }
    if m >= c.len() {
        return None;
    }
    let mut m = skip_space(c, m + 1);
    // A definition may carry qualifiers between its parameter list and its body,
    // and in modern C++ and Java it usually does: `void foo () const {`,
    // `void foo () override {`, `void foo () noexcept {`, `void foo () final {`,
    // and Java's `throws IOException {`. Wanting the brace straight after the
    // parenthesis missed every one of them.
    let mut after_throws = false;
    loop {
        if m < c.len() && c[m] == '{' {
            return Some(name);
        }
        if m < c.len() && c[m] == '&' {
            m = skip_space(c, m + 1);
            if m < c.len() && c[m] == '&' {
                m = skip_space(c, m + 1);
            }
            continue;
        }
        let Some((word, k)) = ident_at(c, m) else { return None };
        let qualifier = matches!(
            word.as_str(),
            "const" | "override" | "final" | "noexcept" | "volatile" | "throws"
        );
        if qualifier {
            after_throws = word == "throws";
            m = skip_space(c, k);
            continue;
        }
        // The type a `throws` clause names, and only that.
        if after_throws {
            m = skip_space(c, k);
            if m < c.len() && c[m] == '.' {
                m = skip_space(c, m + 1);
            }
            continue;
        }
        return None;
    }
}

/// The words that cannot name a typed, function or arrow definition, per
/// language.
///
/// A shape that captures one has read a keyword as a name, which is what
/// `html: function () {` produces: the typed shape sees `html:` as a type and the
/// keyword as the name.
///
/// The rule is reservedness, and that is the line this table is drawn on: a word
/// is listed for a language only when that language cannot use it as an
/// identifier, so excluding it can never hide a definition. That is the same rule
/// the control-flow table is drawn on, and it is why the list is per language
/// rather than one list for all of them. A union is wrong in both directions.
/// `public void async (int x) {` is a C# method, because `async` is contextual
/// there, and `fun override (x: Int) {` is a Kotlin function, because `override`
/// is a soft keyword; the union this replaced excluded both and hid two
/// definitions the languages allow. In the other direction `function` is an
/// ordinary method name in Java and in C#, and only the languages that reserve it
/// list it.
///
/// An extension with no entry excludes nothing, which is the safe direction: a
/// word read as a name is a wrong denominator in a sentence, while a wrong
/// exclusion hides a definition. Ruby and PHP get nothing, for different reasons:
/// PHP 7 reserves nothing this reads as a name - `public function delete ($id) {`
/// is one of the commonest methods in a PHP tree - and Ruby parses a reserved word
/// as a method name, so `def class; end` defines `class`.
///
/// JavaScript lists only the words a sloppy script reserves as well as a module:
/// `let`, `package`, `public`, `private`, `protected`, `static`, `implements` and
/// `interface` are strict-mode words, and `function public() {}` is a legal
/// function in a sloppy script.
///
/// That is a trade, and it is deliberate. `function public () {` is a SyntaxError
/// in a strict file and in an ES module, so the counter reads a name in a line that
/// cannot exist there and the count is one too high. A line that cannot exist costs
/// a sentence; listing the strict-mode words would hide the definitions a sloppy
/// script may write, and that costs a definition. The over-count is the side this
/// table takes.
///
/// `default` is in the list for that rule rather than as an exception to it: it is
/// reserved in a sloppy script too. It was missing, and the gap was not
/// theoretical. The scan's wrapped signature branch reads a line ending at `(` as
/// `TYPE NAME (` when a word sits before the name, so `export default (` read
/// `export` as a return type and `default` as the name and counted a callable start
/// the counter refused. `export default` takes an expression, so the `(` there opens
/// a parenthesised expression, never a parameter list.
///
/// What still counts is the bare shape and only the bare shape: `default (t) {`
/// names and starts, because a line that opens with the name routes it to the
/// method position. Not member names in general: `get default () {` falls through
/// to the typed shape, which reads `get` as a return type and `default` as an
/// identifier, and is refused - the same gap that already refused `get class () {`
/// before this word was added. That gap is its own todo.
const JS_RESERVED_NAMES: &[&str] = &[
    "function", "class", "const", "var", "delete", "typeof", "instanceof", "import", "export",
    "extends", "default",
];

/// C's reserved words `const`, `static`, `volatile`, `inline`, `register`, `auto`,
/// `signed` and `unsigned` cannot name a definition, so listing each one excludes
/// nothing C allows. `int volatile (int x) {` is counted as a definition named
/// `volatile` unless the per-language C list includes it. This list applies only to
/// `.c`; C++ and other extensions keep their own reserved words.
const C_RESERVED_NAMES: &[&str] = &[
    "const", "static", "volatile", "inline", "register", "auto", "signed", "unsigned",
];

/// C++ adds the class words. `final` and `override` are contextual identifiers
/// there - `void override (int x) {` is a method - so neither is listed, and
/// neither is `interface`, which is not a standard keyword.
const CPP_RESERVED_NAMES: &[&str] = &[
    "const", "static", "class", "delete", "public", "private", "protected",
    // C++ inherits C's reserved words, so these cannot name a definition there
    // either. `final` and `override` stay out: both are contextual identifiers.
    "volatile", "inline", "register", "auto", "signed", "unsigned",
];

fn reserved_names(ext: &str) -> &'static [&'static str] {
    match ext {
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts" => JS_RESERVED_NAMES,
        // The C family, by extension rather than by language: every extension that is
        // compiled as C or C++ gets that language's list, and an extension with no
        // entry gets none rather than inheriting C's rule. Objective-C is a superset
        // of C, so its two extensions take the C list; `int volatile (int x) {` in a
        // `.m` file used to be counted because nothing answered for it.
        "c" | "m" => C_RESERVED_NAMES,
        "h" | "hpp" | "hh" | "hxx" | "cpp" | "cc" | "cxx" | "c++" | "mm" => CPP_RESERVED_NAMES,
        "java" => &[
            "class", "const", "import", "package", "extends", "implements", "interface", "public",
            "private", "protected", "static", "final", "instanceof",
        ],
        // `override` and `final` are modifier keywords and `public`, `private` and
        // `protected` are too: all five are identifiers outside the modifier
        // position. `typeof` is reserved outright.
        // Kotlin reserves none of the C-family words: `fun typeof (x: Int) {` and
        // `fun new (b: Int) {` are both legal, so neither is listed.
        "kt" => &["package", "import", "class", "interface", "var"],
        "cs" => &[
            "class", "const", "interface", "public", "private", "protected", "static", "readonly",
            "override", "typeof",
        ],
        "go" => &["func", "package", "import", "interface", "const", "var"],
        "rs" => &["fn", "const", "let", "static", "async", "final", "override", "typeof"],
        "py" => &["def", "class", "import", "async"],
        "sol" => &[
            "function", "delete", "import", "interface", "public", "private", "override", "final",
            "implements", "let", "static", "typeof", "var",
        ],
        _ => &[],
    }
}

fn is_reserved_name(word: &str, ext: &str) -> bool {
    reserved_names(ext).contains(&word)
}

/// Where the name sits in the shape, which is what decides the table that answers.
///
/// `Leading` is the word a line opens with, `Method` the bare method name of the
/// `NAME(...) {` shape, `Identifier` the name after a return type or a keyword.
#[derive(Clone, Copy, PartialEq, Eq)]
enum NamePosition {
    Leading,
    Method,
    Identifier,
}

/// The modifiers a line may carry before a name, for the one question the scan asks
/// that the shapes cannot: whether a wrapped parameter list belongs to a bare method
/// name or to a name after a return type. `static class (` is a method whose name is
/// `class`; `int volatile (` is not a name at all.
///
/// `export` and `default` are deliberately not here, and not in the keyword branch
/// below either. They are module and declaration keywords, never a modifier in front
/// of a method name, so no definition this reads has them before its name.
/// `export default class (` is not valid JavaScript at all, so the line is refused
/// rather than counted, and the signature branch is not widened to reach it - which
/// is what kept this list anticipating a shape the TypeScript regex could not.
fn is_definition_modifier(word: &str) -> bool {
    matches!(
        word,
        "public" | "private" | "protected" | "static" | "async" | "readonly" | "abstract"
            | "final" | "virtual" | "override" | "inline" | "extern" | "synchronized" | "native"
    )
}

/// Whether `line` is a bare method name whose parameter list wrapped: the name is the
/// first non-modifier token and the line ends at the `(`.
fn line_is_bare_wrapped(line: &str, name: &str) -> bool {
    let trimmed = line.trim_end();
    if !trimmed.ends_with('(') {
        return false;
    }
    let head = trimmed[..trimmed.len() - 1].trim();
    let mut tokens: Vec<&str> = head.split_whitespace().collect();
    match tokens.pop() {
        Some(last) => last == name && tokens.iter().all(|word| is_definition_modifier(word)),
        None => false,
    }
}

/// Whether a word may be the name of a definition in this language.
///
/// One decision, called from the counter and from the scan, because they had
/// drifted: the rule lived in four places and every change in this family needed a
/// fifth copy of it. The statement tables are about the word a line opens with -
/// `return`, `else`, `new` - and they are deliberately broader than reservedness:
/// `new` is listed for Kotlin to keep `new Runnable () {` out of the leading
/// position, while `fun new (b: Int) {` is a legal Kotlin function. The identifier
/// position asks the reserved table instead, which is the one drawn on
/// reservedness. The answer is per extension with no fallback.
fn may_name_definition(word: &str, ext: &str, position: NamePosition) -> bool {
    if is_control_word_in(word, ext) {
        return false;
    }
    match position {
        NamePosition::Leading => !is_statement_word_in(word, ext),
        NamePosition::Method => !is_bare_statement_word_in(word, ext),
        NamePosition::Identifier => !is_reserved_name(word, ext),
    }
}

/// The languages whose definitions may be written through a dot: Kotlin extension
/// functions and C# explicit interface implementations.
fn dot_qualified_definition_ext(ext: &str) -> bool {
    matches!(ext, "kt" | "cs")
}

/// Whether `text` holds a function literal: `function`, an optional `*`, an
/// optional name, then `(`.
///
/// The word alone is not enough: `Foo (std::function cb) {` has a parameter type
/// named std::function, and `set (functionName) {` has a name that starts with it,
/// and both are definitions. Only a literal makes the line a call.
///
/// The `*` is a generator and the name is a named function expression:
/// `co(function* () {` and `run(function* main() {` are calls whose last argument
/// is a generator, and reading either as a definition named after its callee was
/// the express false positive one token over. The boundary after the word is what
/// keeps `functionName` a name; without it the prefix matches the head of it and
/// `set (functionName) {` stops being the definition it is.
fn holds_function_literal(text: &str) -> bool {
    let bytes: Vec<char> = text.chars().collect();
    let needle: Vec<char> = "function".chars().collect();
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if bytes[i..i + needle.len()] == needle[..] {
            let mut j = i + needle.len();
            // The word has to end here: `functionName` is a name that starts with
            // it, not a literal.
            if j == bytes.len() || !c_ident(bytes[j]) {
                while j < bytes.len() && (bytes[j] == ' ' || bytes[j] == '\t') {
                    j += 1;
                }
                // A generator puts `*` between the word and the parameter list.
                if j < bytes.len() && bytes[j] == '*' {
                    j += 1;
                    while j < bytes.len() && (bytes[j] == ' ' || bytes[j] == '\t') {
                        j += 1;
                    }
                }
                // A named function expression carries a name: `function* main(`.
                while j < bytes.len() && c_ident(bytes[j]) {
                    j += 1;
                }
                while j < bytes.len() && (bytes[j] == ' ' || bytes[j] == '\t') {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == '(' {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

/// Whether the first argument list from `start` holds a function literal.
///
/// `hash({ password: pass }, function (err, pass) {` is a call whose last argument
/// is a function, and the bare `NAME(...) {` shape cannot tell it from a method
/// declaration without looking inside the parentheses.
fn bare_params_hold_a_function(c: &[char], start: usize) -> bool {
    let mut i = start;
    while i < c.len() && c[i] != '(' {
        i += 1;
    }
    if i >= c.len() {
        return false;
    }
    let mut j = i + 1;
    let mut depth = 0i32;
    let mut text = String::new();
    while j < c.len() {
        match c[j] {
            '(' | '{' => depth += 1,
            ')' if depth == 0 => break,
            ')' | '}' => depth -= 1,
            _ => {}
        }
        text.push(c[j]);
        j += 1;
    }
    holds_function_literal(&text) || text.contains("=>")
}

/// Whether `c[j]` may appear in the return type of a definition.
fn is_type_char(ch: char) -> bool {
    matches!(ch, '&' | '*' | ':' | '<' | '>' | ',' | '.' | '[' | ']') || ch == ' ' || ch == '\t'
}

/// The name a definition offers at `start`, if the shape is `NAME(...) {` or
/// `TYPE NAME(...) {`.
///
/// The typed shape is read as a run of whole tokens - identifiers, `*`, `&`,
/// `::`, generics, arrays and spaces - so a partial identifier cannot be split
/// across the boundary (`match (p) {` offers no typed name at all), and the name
/// is the first identifier followed by an argument list and a brace. Every
/// character before it has to be a type character, which is what keeps
/// `const parse = (text) => ...` out: `=` is not one.
///
/// The name is checked against this language's block words as well as the line's
/// leading word, because the typed shape reads `else if (x) {` as a definition
/// called `if`, and no language here allows that as an identifier.
fn definition_name(c: &[char], start: usize, ext: &str) -> Option<String> {
    // A generator's asterisk is part of the shape: `* default () {` names `default`.
    // In the JavaScript family a property name may be any IdentifierName, so the
    // asterisk makes the name a property name rather than an identifier behind a
    // type - the same rule the accessor and modifier keywords get, one shape over.
    // Without it the asterisk was skipped as punctuation and the name that followed
    // was judged as an identifier, so a generator with a reserved name went uncounted
    // in this binary and in the engine alike.
    if is_js_method_name_ext(ext) {
        let mut g = start;
        while g < c.len() && (c[g] == ' ' || c[g] == '\t') {
            g += 1;
        }
        if g < c.len() && c[g] == '*' {
            let after = skip_blank(c, g + 1);
            if let Some((name, k)) = ident_at(c, after) {
                let k = skip_blank(c, k);
                if k < c.len() && c[k] == '(' && may_name_definition(&name, ext, NamePosition::Method) {
                    return Some(name);
                }
            }
        }
    }
    if let Some(name) = name_before_brace(c, start) {
        // A call whose argument is a function literal has the same shape as a
        // method: `hash({ password: pass }, function (err, pass) {`. The literal
        // in the argument list is what tells them apart, and it is a false
        // negative to treat a default value that is a function as a call, which is
        // the right way round for a denominator.
        if bare_params_hold_a_function(c, start) {
            return None;
        }
        return if may_name_definition(&name, ext, NamePosition::Method) { Some(name) } else { None };
    }
    let mut j = start;
    // A leading annotation is part of the definition, not a type: `@Override
    // public int size () {`. Without this, every annotated Java method was
    // missed, which in modern Java is most of them.
    loop {
        let a = skip_blank(c, j);
        if a < c.len() && c[a] == '@' {
            match ident_at(c, a + 1) {
                Some((_, k)) => {
                    j = skip_blank(c, k);
                    if j < c.len() && c[j] == '.' {
                        j += 1;
                        continue;
                    }
                    continue;
                }
                None => return None,
            }
        }
        break;
    }
    let mut tokens = 0usize;
    let mut previous: Option<String> = None;
    while j < c.len() {
        if let Some((word, k)) = ident_at(c, j) {
            if tokens > 0 {
                if let Some(name) = name_before_brace(c, j) {
                    // A name immediately preceded by `.` is a member access, not a
                    // definition: `app.use(function (req, res, next) {` is a call
                    // whose argument happens to be a function, and reading it as a
                    // definition called `use` put a call in the denominator and in
                    // the mutation draw. `::` stays, because `ns::name (` is a real
                    // C++ definition.
                    // Kotlin extension functions and C# explicit interface
                    // implementations name a definition with a dot in it, so the
                    // member-access rule is exempt there rather than guessed at by
                    // case: `fun String.slug (x: Int) {` and
                    // `void IDisposable.Dispose (int x) {` are definitions.
                    if j > 0 && c[j - 1] == '.' && !dot_qualified_definition_ext(ext) {
                        return None;
                    }
                    // A getter or setter names a property behind an accessor
                    // keyword, not an identifier behind a return type: `get default
                    // () {` names `default`.
                    let position = if accessor_before_name(previous.as_deref(), ext) {
                        NamePosition::Method
                    } else {
                        NamePosition::Identifier
                    };
                    if !may_name_definition(&name, ext, position) {
                        return None;
                    }
                    // A prefix that is one bare word is not evidence of a type.
                    // `go func () {`, `defer func () {`, `return func () {` and
                    // `new Runnable () {` are statements, and reading them as
                    // definitions adds a phantom to the denominator - the same
                    // failure as `while`, one shape over.
                    if let Some(prev) = &previous {
                        if !may_name_definition(prev, ext, NamePosition::Leading) {
                            return None;
                        }
                    }
                    return Some(name);
                }
            }
            previous = Some(word);
            j = k;
            tokens += 1;
            continue;
        }
        if is_type_char(c[j]) {
            j += 1;
            tokens += 1;
            continue;
        }
        return None;
    }
    None
}

/// A word that opens a statement rather than naming a type, so a definition
/// shape cannot begin with it. `go func () {` is a goroutine launch, not a
/// function returning `go`.
///
/// Per language, because `new` is the word where one list has to be wrong: in
/// Java `new Runnable () {` is an anonymous class, and in C# `new public void
/// Foo () {` is a real definition that hides a base member. An exclusion that
/// hides a definition is the failure this whole family of checks exists to
/// prevent, so `new` is a statement word in Java and Kotlin and a modifier in C#.
fn is_statement_word_in(word: &str, ext: &str) -> bool {
    match word {
        "return" | "else" | "case" | "do" | "try" | "throw" | "await" | "goto"
        | "break" | "continue" => true,
        // `yield` is reserved in JavaScript, Python, Ruby and Rust, and a legal
        // identifier in every other language read here: C and C++ reserve
        // `co_yield` and not `yield`, so `yield (int x) {` is a constructor for a
        // class called `yield`; Go, Kotlin and Solidity have no such keyword;
        // Java's `yield` is a restricted identifier that may name a method, C#'s
        // is contextual, and PHP 7 allows it as a method name. It used to be in
        // the one list every language shared, which hid that C++ definition from
        // the scan while the counter counted it - the exclusion #24's floor
        // forbids, because the language does not reserve the word.
        "yield" => matches!(
            ext,
            "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts" | "py" | "rb" | "rs"
        ),
        "go" | "defer" | "range" | "chan" => ext == "go",
        "new" => matches!(ext, "java" | "kt"),
        // C and C++ reserve `co_yield`, and only the C++ files are read as C++:
        // a `.c` file is C, where the word means nothing.
        "co_yield" => matches!(ext, "cpp" | "cc" | "cxx" | "c++" | "hpp" | "hxx" | "hh" | "h"),
        _ => false,
    }
}

/// The extensions whose bare method names may be any IdentifierName.
fn is_js_method_name_ext(ext: &str) -> bool {
    matches!(ext, "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts")
}

/// Whether the word before a captured name is an accessor keyword, which makes the
/// name a property name rather than an identifier behind a return type.
///
/// `get default () {` is a getter named `default`. The shape reads it as a return
/// type `get` and a name `default`, and `default` is reserved as an identifier, so
/// the line was refused - in this binary and in the engine alike, which is why the
/// two agreed about a definition neither counted. A property name may be any
/// IdentifierName, which is the rule the bare shape already applies; the accessor
/// only hides which shape the line is. `get class () {` was refused the same way,
/// and so was a setter carrying a reserved word as its name.
///
/// The keyword is the language's, not a guess: only in the JavaScript family is a word
/// before a name a property keyword, so the check is scoped to it. Everywhere else that
/// word is a type or a modifier in front of an identifier, and the identifier position
/// is right there.
///
/// The modifiers count as well as the accessors: a static or async method named with a
/// reserved word is refused for exactly the same reason a getter is.
fn accessor_before_name(previous: Option<&str>, ext: &str) -> bool {
    if !is_js_method_name_ext(ext) {
        return false;
    }
    match previous {
        // The two accessor keywords, which are not in the modifier list because no
        // other language's definitions may be written behind them.
        Some("get") | Some("set") => true,
        // And the member modifiers the wrapped shape already strips: a static or async
        // method may be named with a reserved word in the same way a getter may.
        Some(word) => is_definition_modifier(word),
        None => false,
    }
}

/// Whether a word excludes the bare `NAME(...) {` shape in this language.
///
/// That shape captures a method name, and in JavaScript and TypeScript a property
/// name may be any IdentifierName - `class B { do (t) {} catch (e) {} }` runs - so
/// no word is excluded there. Everywhere else the reserved words do apply, with
/// one correction: Kotlin has no `new` keyword, so it cannot exclude a Kotlin
/// method even though no valid Kotlin definition takes that shape.
fn is_bare_statement_word_in(word: &str, ext: &str) -> bool {
    if is_js_method_name_ext(ext) {
        return false;
    }
    if word == "new" && ext == "kt" {
        return false;
    }
    is_statement_word_in(word, ext)
}

/// Whether the line's own shape is the bare `NAME(...) {` one, which is a method
/// name rather than an identifier.
fn is_bare_method_shape(line: &str, first: &str) -> bool {
    let chars: Vec<char> = line.chars().collect();
    matches!(name_before_brace(&chars, 0), Some(name) if name == first)
}

fn line_starts(c: &[char]) -> Vec<usize> {
    let mut out = vec![0];
    for (i, ch) in c.iter().enumerate() {
        if *ch == '\n' {
            out.push(i + 1);
        }
    }
    out
}

/// What a package offers, by the shape each language exports in.
///
/// The tree-wide callable count answers a different question: it counts every
/// definition, so private helpers outweigh the surface a client can call. This
/// one counts the surface, and every ecosystem spells it differently: `export` in
/// ESM, `module.exports` in CommonJS, a name without a leading underscore in
/// Python (honouring `__all__`), a capital letter in Go, `pub fn` in Rust, and
/// `public`/`external` on a Solidity function.
fn public_callables(text: &str, rel: &str) -> Option<Vec<String>> {
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    let mut names: Vec<String> = Vec::new();
    match ext.as_str() {
        "py" => {
            if let Some(pos) = text.find("__all__") {
                let after = text[pos + "__all__".len()..].trim_start();
                if let Some(after) = after.strip_prefix('=') {
                    let after = after.trim_start();
                    if let Some(inner) = after.strip_prefix('[') {
                        if let Some(end) = inner.find(']') {
                            for part in inner[..end].split(',') {
                                let p = part.trim().trim_matches(|ch| ch == '"' || ch == '\'');
                                if !p.is_empty() && p.chars().next().map(c_ident_start).unwrap_or(false) && p.chars().all(c_ident) {
                                    names.push(p.to_string());
                                }
                            }
                            return Some(dedup(names));
                        }
                    }
                }
            }
            // Module-level definitions and classes, plus the public methods of
            // public classes: `Serializer.dumps` is API, `Serializer._loads` is not.
            let mut class_indent: Option<usize> = None;
            let mut class_name: Option<String> = None;
            for raw in text.lines() {
                if raw.trim().is_empty() {
                    continue;
                }
                let indent = raw.chars().take_while(|ch| ch.is_whitespace()).count();
                let line = raw.trim();
                if let Some(ci) = class_indent {
                    if indent <= ci && !line.starts_with("class ") {
                        class_indent = None;
                        class_name = None;
                    }
                }
                if let Some(rest) = line.strip_prefix("class ") {
                    let c: Vec<char> = rest.chars().collect();
                    if let Some((name, _)) = ident_at(&c, 0) {
                        class_indent = Some(indent);
                        class_name = Some(name.clone());
                        if !name.starts_with('_') {
                            names.push(name);
                        }
                    }
                    continue;
                }
                let mut rest = line;
                if let Some(after) = rest.strip_prefix("async") {
                    if after.starts_with(|ch: char| ch.is_whitespace()) {
                        rest = after.trim_start();
                    }
                }
                let Some(after) = rest.strip_prefix("def") else { continue };
                if !after.starts_with(|ch: char| ch.is_whitespace()) {
                    continue;
                }
                let c: Vec<char> = after.chars().collect();
                let Some((name, _)) = ident_at(&c, 0) else { continue };
                let is_method = class_indent.map(|ci| indent > ci).unwrap_or(false);
                if is_method {
                    if let Some(owner) = &class_name {
                        if !owner.starts_with('_') && !name.starts_with('_') {
                            names.push(format!("{owner}.{name}"));
                        }
                    }
                } else if !name.starts_with('_') {
                    names.push(name);
                }
            }
        }
        "go" => {
            // Go's export rule is the capital letter, on a function and on a
            // method alike.
            for line in text.lines() {
                let Some(rest) = line.strip_prefix("func") else { continue };
                if !rest.starts_with(|ch: char| ch.is_whitespace()) {
                    continue;
                }
                let c: Vec<char> = rest.chars().collect();
                let mut j = skip_space(&c, 0);
                if j < c.len() && c[j] == '(' {
                    while j < c.len() && c[j] != ')' {
                        j += 1;
                    }
                    j = skip_space(&c, j + 1);
                }
                if let Some((name, k)) = ident_at(&c, j) {
                    let first = name.chars().next().unwrap_or('a');
                    let k = skip_space(&c, k);
                    if first.is_uppercase() && k < c.len() && (c[k] == '(' || c[k] == '<') {
                        names.push(name);
                    }
                }
            }
        }
        "rs" => {
            for line in text.lines() {
                let t = line.trim_start();
                let Some(rest) = t.strip_prefix("pub") else { continue };
                if !rest.starts_with(|ch: char| ch.is_whitespace()) {
                    continue;
                }
                let c: Vec<char> = rest.chars().collect();
                let mut j = skip_space(&c, 0);
                for kw in ["async", "unsafe"] {
                    if word_at(&c, j, kw) {
                        j = skip_space(&c, j + kw.len());
                    }
                }
                if !word_at(&c, j, "fn") {
                    continue;
                }
                if let Some((name, _)) = ident_at(&c, j + 2) {
                    names.push(name);
                }
            }
        }
        "sol" => {
            for line in text.lines() {
                let t = line.trim_start();
                let Some(rest) = t.strip_prefix("function") else { continue };
                if !rest.starts_with(|ch: char| ch.is_whitespace()) {
                    continue;
                }
                let c: Vec<char> = rest.chars().collect();
                let Some((name, j)) = ident_at(&c, 0) else { continue };
                let j = skip_blank(&c, j);
                if j >= c.len() || c[j] != '(' {
                    continue;
                }
                let mut m = j + 1;
                while m < c.len() && c[m] != ')' {
                    m += 1;
                }
                if m >= c.len() {
                    continue;
                }
                let mut k = m + 1;
                let mut visibility = String::new();
                while k < c.len() && c[k] != ';' && c[k] != '{' {
                    visibility.push(c[k]);
                    k += 1;
                }
                if visibility.split(|ch: char| !c_ident(ch)).any(|w| w == "external" || w == "public") {
                    names.push(name);
                }
            }
        }
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => {
            let c: Vec<char> = text.chars().collect();
            names.extend(js_public_callables(&c));
        }
        // A language this measure does not read. That is a different fact from a
        // language it read and found no public callables in, and the caller has to
        // be able to tell them apart: the first makes the clause unevaluated, the
        // second is a legitimate 0-of-0 pass.
        _ => return None,
    }
    Some(dedup(names))
}

/// ESM and CommonJS exports, by shape.
fn js_public_callables(c: &[char]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for i in 0..c.len() {
        if !word_at(c, i, "export") {
            continue;
        }
        let mut j = skip_space(c, i + 6);
        if word_at(c, j, "default") {
            j = skip_space(c, j + 7);
        }
        if word_at(c, j, "async") {
            j = skip_space(c, j + 5);
        }
        if word_at(c, j, "function") {
            let mut k = skip_space(c, j + 8);
            if k < c.len() && c[k] == '*' {
                k = skip_space(c, k + 1);
            }
            if let Some((name, _)) = ident_at(c, k) {
                names.push(name);
            }
        } else if word_at(c, j, "const") || word_at(c, j, "let") || word_at(c, j, "var") {
            let kw = if word_at(c, j, "const") { 5 } else { 3 };
            if let Some((name, mut k)) = ident_at(c, j + kw) {
                k = skip_blank(c, k);
                if k < c.len() && c[k] == ':' {
                    while k < c.len() && c[k] != '=' && c[k] != ';' && c[k] != '\n' {
                        k += 1;
                    }
                }
                if k < c.len() && c[k] == '=' {
                    k = skip_space(c, k + 1);
                    if word_at(c, k, "async") {
                        k = skip_space(c, k + 5);
                    }
                    if word_at(c, k, "function") || word_at(c, k, "class") {
                        names.push(name);
                    } else if k < c.len() && c[k] == '(' {
                        let mut m = k + 1;
                        while m < c.len() && c[m] != ')' {
                            m += 1;
                        }
                        if m < c.len() {
                            let m = skip_space(c, m + 1);
                            if m + 1 < c.len() && c[m] == '=' && c[m + 1] == '>' {
                                names.push(name);
                            }
                        }
                    } else if let Some((_, mut m)) = ident_at(c, k) {
                        m = skip_space(c, m);
                        if m + 1 < c.len() && c[m] == '=' && c[m + 1] == '>' {
                            names.push(name);
                        }
                    }
                }
            }
        } else if word_at(c, j, "class") {
            let mut k = skip_space(c, j + 5);
            if word_at(c, k, "abstract") {
                k = skip_space(c, k + 8);
            }
            if let Some((name, _)) = ident_at(c, k) {
                names.push(name);
            }
        } else if j < c.len() && c[j] == '{' {
            if let Some(end) = (j + 1..c.len()).find(|&m| c[m] == '}') {
                let list: String = c[j + 1..end].iter().collect();
                for part in list.split(',') {
                    let p = part.trim();
                    if p.is_empty() {
                        continue;
                    }
                    let alias = match p.rsplit_once(" as ") {
                        Some((_, a)) => a.trim(),
                        None => p,
                    };
                    if !alias.is_empty() && alias.chars().next().map(c_ident_start).unwrap_or(false) && alias.chars().all(c_ident) {
                        names.push(alias.to_string());
                    }
                }
            }
        }
    }
    for i in 0..c.len() {
        if !word_at(c, i, "exports") {
            continue;
        }
        let j = i + 7;
        if j < c.len() && c[j] == '.' {
            // `exports.NAME = ...`, with or without the `module.` in front.
            if let Some((name, k)) = ident_at(c, j + 1) {
                let k = skip_blank(c, k);
                if k < c.len() && c[k] == '=' {
                    names.push(name);
                }
            }
            continue;
        }
        let mut j = skip_blank(c, j);
        if j >= c.len() || c[j] != '=' {
            continue;
        }
        j = skip_blank(c, j + 1);
        if word_at(c, j, "function") {
            if let Some((name, _)) = ident_at(c, j + 8) {
                names.push(name);
            }
        } else if j < c.len() && c[j] == '{' {
            if let Some(end) = (j + 1..c.len()).find(|&m| c[m] == '}') {
                let list: String = c[j + 1..end].iter().collect();
                for part in list.split(',') {
                    let key = part.split(':').next().unwrap_or("").trim();
                    if !key.is_empty() && key.chars().next().map(c_ident_start).unwrap_or(false) && key.chars().all(c_ident) {
                        names.push(key.to_string());
                    }
                }
            }
        } else if let Some((name, _)) = ident_at(c, j) {
            names.push(name);
        }
    }
    names
}

/// Lines that are wholly a comment, dropped before a name is looked for in a suite.
fn strip_comment_lines(text: &str) -> String {
    text.lines()
        .filter(|line| {
            let t = line.trim();
            !(t.starts_with("//") || t.starts_with('#') || t.starts_with("/*") || t.starts_with('*') || t.starts_with("--"))
        })
        .collect::<Vec<&str>>()
        .join("\n")
}

/// Does `name` appear in `hay` as a whole word?
fn names_word(hay: &str, name: &str) -> bool {
    let c: Vec<char> = hay.chars().collect();
    let n: Vec<char> = name.chars().collect();
    if n.is_empty() {
        return false;
    }
    for i in 0..c.len().saturating_sub(n.len() - 1) {
        if c[i..i + n.len()] != n[..] {
            continue;
        }
        let before_ok = i == 0 || !c_ident(c[i - 1]);
        let after = i + n.len();
        let after_ok = after >= c.len() || !c_ident(c[after]);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// The public surface, and how much of it the suite names.
struct PublicSurface {
    /// Public callables the suite names.
    exercised: usize,
    /// Public callables the tree offers, in the files the suite is about.
    total: usize,
    /// How many files offered a surface at all, so the detail can say where it looked.
    files: usize,
    /// Extensions of the considered files whose language this measure does not
    /// read. Non-empty means the surface is a partial count and the clause is not
    /// evaluated rather than passed.
    unread: Vec<String>,
}

/// Run a host command with a deadline, returning whether it exited 0.
///
/// The preparation steps run on the host, not in the sandbox, so nothing else bounds them.
/// A `python3 -m venv` that hangs used to block the verifier indefinitely, which reads to
/// the caller as a run that never finishes rather than as a host that cannot make a venv.
/// Whether a venv's interpreter runs and its pip answers, which is what the plan then does
/// with it. A file check is a checkbox: a venv built from an interpreter this host has since
/// lost passes `exists()` and fails every command afterwards, and the tree takes the blame.
fn venv_is_usable(venv: &Path) -> Result<(), String> {
    let python = venv.join("bin/python");
    if !python.exists() {
        return Err(format!("{} does not exist", python.display()));
    }
    let mut probe = std::process::Command::new(&python);
    probe.arg("-c").arg("import sys");
    if !run_host_with_timeout(&mut probe, std::time::Duration::from_secs(120)) {
        return Err(format!("{} -c \"import sys\" did not exit 0", python.display()));
    }
    let pip = venv.join("bin/pip");
    if pip.exists() {
        let mut probe = std::process::Command::new(&pip);
        probe.arg("--version");
        if !run_host_with_timeout(&mut probe, std::time::Duration::from_secs(120)) {
            return Err(format!("{} --version did not exit 0", pip.display()));
        }
    }
    Ok(())
}

fn run_host_with_timeout(cmd: &mut std::process::Command, limit: std::time::Duration) -> bool {
    let mut child = match cmd
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return false,
    };
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if started.elapsed() >= limit {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return false,
        }
    }
}

/// Only the files the suite imports by resolved path are measured when the tree
/// has an import graph: a demo no test touches is not what the suite is about, and
/// counting it would let a tree dilute its own surface. A tree with no relative
/// imports (Go, Python, Rust) keeps the whole tree, which is how those
/// ecosystems' own test commands work.
fn public_surface(root: &Path, files: &[String], test_files: &[String]) -> PublicSurface {
    let imported = imported_source_files(root, files, test_files);
    let considered: Vec<&String> = if imported.is_empty() {
        files.iter().collect()
    } else {
        files.iter().filter(|f| imported.contains(f)).collect()
    };
    let test_text = strip_comment_lines(
        &test_files
            .iter()
            .map(|t| read_text(&root.join(t)).unwrap_or_default())
            .collect::<Vec<String>>()
            .join("\n"),
    );
    let mut surface = PublicSurface { exercised: 0, total: 0, files: 0, unread: Vec::new() };
    for file in considered {
        // `internal` is a convention the ecosystems agree on: Go refuses an import
        // of it from outside the module, and a TypeScript `src/internal/` is not
        // the package's API.
        if file.split('/').any(|p| p == "internal") {
            continue;
        }
        let Some(content) = read_text(&root.join(file)) else { continue };
        let Some(names) = public_callables(&content, file) else {
            // Recorded by extension, not by file: the sentence a reader needs is
            // "java is not read here", not every .java path in the tree. Only a
            // source file counts: this walk sees every file in the tree, and a
            // README or a Makefile is not a language the measure was asked to read.
            if is_source(file) {
                let ext = format!(".{}", file.rsplit('.').next().unwrap_or("").to_lowercase());
                if !surface.unread.contains(&ext) {
                    surface.unread.push(ext);
                }
            }
            continue;
        };
        if names.is_empty() {
            continue;
        }
        surface.files += 1;
        surface.total += names.len();
        for name in &names {
            let bare = name.rsplit('.').next().unwrap_or(name.as_str());
            if names_word(&test_text, bare) {
                surface.exercised += 1;
            }
        }
    }
    surface
}

/// What the mutation sample's own sentence states: the callables the suite names
/// out of every callable the tree defines. Counted by name, not by file, for the
/// reason the engine gives: a suite that imports two functions from a module of
/// forty has exercised two.
fn callable_surface(root: &Path, files: &[String], test_files: &[String]) -> (usize, usize) {
    let test_text: String = test_files
        .iter()
        .map(|t| read_text(&root.join(t)).unwrap_or_default())
        .collect::<Vec<String>>()
        .join("\n");
    let mut exercised = 0;
    let mut total = 0;
    for file in files {
        let Some(content) = read_text(&root.join(file)) else { continue };
        let names = callable_names(&content, file);
        total += names.len();
        for name in &names {
            if names_word(&test_text, name) {
                exercised += 1;
            }
        }
    }
    (exercised, total)
}

/// Three named, or the whole surface when the package offers fewer than three.
fn surface_ok(exercised: usize, total: usize) -> bool {
    // A denominator of zero is not a satisfied fraction. `0 >= min(FLOOR, 0)` is true,
    // which made "the suite reaches every callable the tree offers" out of "the tree
    // offers nothing to reach": the vacuous pass this gate exists to refuse.
    total > 0 && exercised >= PUBLIC_CALLABLE_FLOOR.min(total)
}

/// Whether the tree offers no public surface at all, which is a state rather than a pass.
fn surface_absent(surface: &PublicSurface) -> bool {
    surface.files == 0 || surface.total == 0
}

/// The clause's own words in the gate's detail, identical to the engine's.
fn surface_detail(surface: &PublicSurface) -> String {
    let note = if !surface.unread.is_empty() {
        format!(" (public surface not measured: {} not read by this measure)", surface.unread.join(", "))
    } else if surface.files == 0 {
        " (no public surface recognised)".to_string()
    } else {
        String::new()
    };
    format!(", {} of {} public callables named by the suite{}", surface.exercised, surface.total, note)
}

fn test_substance_detail(test_files: usize, empty_files: usize, test_cases: usize, coupled_files: usize, surface: &PublicSurface) -> String {
    let coupling = if test_files == 0 { 0.0 } else { coupled_files as f64 / test_files as f64 };
    format!(
        "{test_files} test files, {empty_files} empty, {test_cases} test cases, {coupled_files} touch the repo's own code ({}%){}",
        (coupling * 100.0).round() as i64,
        surface_detail(surface)
    )
}

/// The mutation sentence, including the fraction the sample drew from.
fn mutation_detail(mutation: &Option<MutationEvidence>, exercised: usize, tree_callables: usize) -> String {
    match mutation {
        None => "; mutation: not run (no suite to run)".to_string(),
        Some(m) => {
            let survivors = if m.survivors.is_empty() {
                String::new()
            } else {
                format!(", survivors {}", m.survivors.iter().take(3).cloned().collect::<Vec<_>>().join(", "))
            };
            // The cut-short arm comes first: a probe the host stopped emits no measurement, and
            // "0/0 mutants killed" on an unevaluated gate reads as one.
            if let Some(why) = &m.cut_short {
                return format!("; mutation: not scored (the probe was cut short: {why})");
            }
            match &m.too_slow {
                Some(why) => format!("; mutation: not scored ({why})"),
                None => format!(
                    "; mutation: {}/{} mutants killed, drawn from {exercised} of {tree_callables} callables the suite exercises{}{}",
                    m.killed,
                    m.attempted,
                    if m.groups.is_empty() {
                        String::new()
                    } else {
                        format!(
                            " [{}]",
                            m.groups
                                .iter()
                                .map(|g| format!(
                                    "{}, {}/{}, budget {}s{}",
                                    g.label,
                                    g.killed,
                                    g.attempted,
                                    g.budget_ms / 1000,
                                    match &g.refused {
                                        Some(why) => format!(", refused: {why}"),
                                        None => String::new(),
                                    }
                                ))
                                .collect::<Vec<String>>()
                                .join("; ")
                        )
                    },
                    survivors
                ),
            }
        }
    }
}

fn callable_logic_lines(root: &Path, files: &[String]) -> usize {
    files
        .iter()
        .map(|f| read_text(&root.join(f)).map(|t| callable_lines(&t, f)).unwrap_or(0))
        .sum()
}

fn callable_lines(text: &str, file: &str) -> usize {
    callable_scan(text, file).0
}

/// The callable scanner, exposing the body lines it counted so mutation can pick
/// from them. Same shape as the TypeScript engine's `callableScan`, and it has to
/// agree with it: parity compares the two on the same tree.
fn callable_scan(text: &str, file: &str) -> (usize, Vec<usize>, Vec<usize>) {
    let ext = ext_of(file);
    if file.to_lowercase().ends_with(".py") {
        let mut count = 0usize;
        let mut bodies: Vec<usize> = Vec::new();
        let mut starts: Vec<usize> = Vec::new();
        let mut defs: Vec<usize> = Vec::new();
        for (index, raw) in text.lines().enumerate() {
            if raw.trim().is_empty() {
                continue;
            }
            let indent = raw.len() - raw.trim_start().len();
            let line = raw.trim();
            while let Some(&d) = defs.last() {
                if indent <= d {
                    defs.pop();
                } else {
                    break;
                }
            }
            if is_callable_start(line, &ext) {
                defs.push(indent);
                count += 1;
                starts.push(index);
                continue;
            }
            if defs.last().map(|d| indent > *d).unwrap_or(false) && is_code_line(line) {
                count += 1;
                bodies.push(index);
            }
        }
        return (count, bodies, starts);
    }

    let mut count = 0usize;
    let mut body_lines: Vec<usize> = Vec::new();
    let mut start_lines: Vec<usize> = Vec::new();
    let mut depth: i32 = 0;
    let mut bodies: Vec<i32> = Vec::new();
    let mut pending = false;
    for (index, raw) in text.lines().enumerate() {
        let line = raw.trim();
        let callable = is_callable_start(line, &ext);
        if callable {
            count += 1;
            start_lines.push(index);
        } else if !bodies.is_empty() && is_code_line(line) {
            count += 1;
            body_lines.push(index);
        }
        let stripped = strip_literals(line);
        let opens = stripped.matches('{').count() as i32;
        let closes = stripped.matches('}').count() as i32;
        if opens > closes && (callable || pending) {
            // Balanced braces on a parameter line are a default value - `options = {}`
            // - not a body: counting it opened a body that closed at once, cleared
            // the pending signature, and left the real `) {` opening nothing.
            bodies.push(depth + 1);
            pending = false;
        } else if callable {
            pending = !stripped.trim_end().ends_with(';');
        } else if pending && stripped.contains(';') {
            // A declaration that ends in a semicolon has no body; anything else is
            // a parameter list or return type still wrapping toward its `{`.
            pending = false;
        }
        depth = (depth + opens - closes).max(0);
        while let Some(&d) = bodies.last() {
            if depth < d {
                bodies.pop();
            } else {
                break;
            }
        }
    }
    (count, body_lines, start_lines)
}

/// A line that carries code: not blank, not a comment, not punctuation alone.
fn is_code_line(line: &str) -> bool {
    let l = line.trim();
    if l.is_empty() {
        return false;
    }
    for p in ["//", "#", "/*", "*", "--", "<!--"] {
        if l.starts_with(p) {
            return false;
        }
    }
    l.chars().any(|c| c.is_alphanumeric() || c == '_' || c == '$')
}

/// Drop quoted strings and trailing line comments so braces inside them do not
/// count toward the block depth.
fn strip_literals(line: &str) -> String {
    let mut out = String::new();
    let mut chars = line.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == '\\' {
                    chars.next();
                } else if c == q {
                    quote = None;
                }
            }
            None => {
                if c == '\'' || c == '"' || c == '`' {
                    quote = Some(c);
                } else if c == '/' && chars.peek() == Some(&'/') {
                    break;
                } else {
                    out.push(c);
                }
            }
        }
    }
    out
}

/// Control-flow keywords that open a block in a statement rather than a
/// definition, per language.
///
/// The rule is reservedness, and that is the line this table is drawn on: a word
/// is listed for a language only when that language cannot use it as an
/// identifier, so excluding it can never hide a real definition. It is also why
/// the list is per language instead of one list for all of them. `match (x) {` is
/// a Rust `match` statement and an ordinary String method in JavaScript; `loop`,
/// `when`, `until` and `foreach` are reserved in some languages read here and
/// legal identifiers in others. One list for every language is what counted
/// `while (value >= 1024) {` as a callable in a JavaScript module - the defect
/// this fixes - and the naive repair, adding words to that list, excludes a
/// method actually called `match`. A function called `filter` or `map` is in no
/// list: neither is a keyword anywhere, and a lambda bound to a name is a
/// definition.
///
/// An extension with no entry excludes nothing. Over-counting a callable is the
/// safe direction: a wrong denominator in a sentence is a wrong number, while a
/// wrong exclusion hides a definition, and a language this table cannot name may
/// allow any word at all as an identifier. C and C++ are the cases that proved
/// it: they are source files here, they allow `match`, `loop`, `foreach`, `when`
/// and `until` as function names, and a shared list that excluded those words
/// stopped counting a C function called `match`.
///
/// There is no union of these lists, and no caller reads them without a file.
/// Both counters - the names a file defines and the logic-line scan - take the
/// file, so `match (p) {` is one thing in a .js file and another in a .rs file,
/// and a JavaScript method named `match`, `loop` or `foreach` is a callable to
/// both of them or to neither.
const JS_CONTROL_FLOW: &[&str] = &["if", "for", "while", "switch", "catch", "with"];
/// C reserves these and nothing else that opens a block with a head.
const C_CONTROL_FLOW: &[&str] = &["if", "for", "while", "switch", "do"];
/// C++ adds catch; `try` opens a block with no parenthesised head.
const CPP_CONTROL_FLOW: &[&str] = &["if", "for", "while", "switch", "do", "catch"];

fn control_flow_words(ext: &str) -> &'static [&'static str] {
    match ext {
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "mts" | "cts" => JS_CONTROL_FLOW,
        "py" => &["if", "elif", "for", "while", "with", "except"],
        "rs" => &["if", "for", "while", "match"],
        "go" => &["if", "for", "switch", "select"],
        "cs" => &["if", "for", "foreach", "while", "switch", "catch", "when", "using", "lock"],
        "java" => &["if", "for", "while", "switch", "catch", "synchronized", "try"],
        "kt" => &["if", "for", "while", "when", "catch"],
        "sol" => &["if", "for", "while", "catch", "do"],
        "rb" => &["if", "unless", "for", "while", "until", "when"],
        "php" => &["if", "for", "foreach", "while", "switch", "catch"],
        "c" | "h" => C_CONTROL_FLOW,
        "cpp" => CPP_CONTROL_FLOW,
        _ => &[],
    }
}

/// Whether a word opens a statement rather than a definition in this language.
///
/// Both counters ask this with the file's extension: the name counter and the
/// logic-line scan must agree about what a callable is, so neither of them has a
/// language-free list to fall back on.
fn is_control_word_in(word: &str, ext: &str) -> bool {
    control_flow_words(ext).contains(&word)
}

/// The extension of a repository-relative path, lowercased, without the dot.
fn ext_of(file: &str) -> String {
    file.rsplit('.').next().unwrap_or("").to_lowercase()
}

/// The shapes a function or method definition takes in the languages this engine
/// reads. Recognition is by shape because there is no parser per language here.
///
/// The extension is not optional. This is the guard the name counter applies too
/// (`callable_names`), and the two have to agree about what a callable is: the
/// scan's count is the logic-line denominator and the draw a mutation sample is
/// taken from, while the counter's count is the tree's callable total. A
/// JavaScript method named `match` used to be a callable to one and not the
/// other, because this read a union of every language's words.
fn is_callable_start(line: &str, ext: &str) -> bool {
    let l = line.trim();
    if l.is_empty() {
        return false;
    }
    // A call whose argument list holds a function literal has the same shape as a
    // method, and this scan reads that shape from more than the counter's list:
    // `hash({ password: pass }, function (err, pass) {` is a call, not a start.
    let line_chars: Vec<char> = l.chars().collect();
    if name_before_brace(&line_chars, 0).is_some() && bare_params_hold_a_function(&line_chars, 0) {
        return false;
    }
    let first: String = l
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    if !first.is_empty() && is_control_word_in(&first, ext) {
        return false;
    }
    // A word that opens a statement rather than naming a type cannot begin a
    // definition, and the shape that carries a return type reads `else if (x) {`
    // and `return function () {` as one. The scan has always excluded these
    // lines; now that it reads the file's language instead of the union,
    // `return`, `else`, `do` and `try` are no longer in the list it reads, so the
    // same words are checked here from the table that says which of them open a
    // statement in this language. Without this the per-language change would have
    // counted them.
    if !first.is_empty() {
        let position = if is_bare_method_shape(l, &first) || line_is_bare_wrapped(l, &first) {
            NamePosition::Method
        } else {
            NamePosition::Leading
        };
        if !may_name_definition(&first, ext, position) {
            return false;
        }
    }
    // The keyword branch reads a declaration keyword, not a name. `int function (int
    // x) {` is a line where `function` is the name the counter refuses in JavaScript,
    // and a bare `contains` started it - 10 rows of the differential table, all of
    // this shape. The keyword counts when it opens the line or follows another
    // keyword, which keeps `export function foo () {` and `async function` as starts.
    for kw in ["function ", "function*", "fn ", "func ", "def "] {
        if let Some(at) = l.find(kw) {
            let opens_the_line = at == 0;
            let follows_a_keyword = l[..at]
                .split_whitespace()
                .last()
                .map(|prev| {
                    matches!(
                        prev,
                        "async" | "static" | "public" | "private" | "protected" | "abstract"
                            | "final" | "override" | "declare"
                    )
                })
                .unwrap_or(false);
            if opens_the_line || follows_a_keyword {
                return true;
            }
        }
    }
    if l.contains("=>") && (l.contains("const ") || l.contains("let ") || l.contains("var ")) {
        return true;
    }
    if l.contains("= function") {
        return true;
    }
    // A method or function signature: the name sits immediately before the
    // parameter list. It may be followed by the body's `{` on the same line, or
    // the parameter list may wrap so the line ends at the `(`.
    if l.ends_with('{') || l.ends_with('(') {
        if let Some(paren) = l.find('(') {
            let head = l[..paren].trim();
            if let Some(name) = head.split_whitespace().last() {
                // The signature name goes through the same rule the counter uses,
                // which is where `int volatile (` used to be a start here and not a
                // definition there: the reserved check was written for `.c` alone.
                //
                // Which position it sits in is whether a type precedes it on the
                // line, not whether a `)` follows it: `int volatile (` is an
                // identifier after a type, while `class (` is a bare method name
                // whose parameter list wrapped, and in JavaScript a method name may
                // be any IdentifierName. Asking `is_bare_method_shape` here asked
                // for the closing paren, which a wrapped line does not have, so
                // every wrapped JavaScript method with a keyword name went invisible.
                let before = head[..head.len() - name.len()].trim();
                // A getter or setter is a property name behind an accessor keyword,
                // so `get default (` is a method start, not an identifier after a
                // type. Without this the scan refused a getter the counter now names.
                let words: Vec<&str> = before.split_whitespace().collect();
                let position = if words.iter().all(|w| is_definition_modifier(w))
                    || accessor_before_name(words.last().copied(), ext)
                {
                    NamePosition::Method
                } else {
                    NamePosition::Identifier
                };
                if !name.is_empty()
                    && may_name_definition(name, ext, position)
                    && name.chars().next().map(|c| c.is_alphabetic() || c == '_' || c == '$').unwrap_or(false)
                    && name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$')
                {
                    return true;
                }
            }
        }
    }
    // Then the counter's own decision, so a shape only it reads is still a start.
    // The signature branch above cannot read a dotted name, and
    // `fun String.slug (x: Int) {` is a Kotlin extension function: the counter
    // names it, so the scan has to see the start or the two disagree about the
    // denominator.
    definition_name(&line_chars, 0, ext).is_some()
}

fn code_lines(text: &str) -> usize {
    text.lines()
        .map(|l| l.trim())
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("//")
                && !l.starts_with('#')
                && !l.starts_with("/*")
                && !l.starts_with('*')
                && !l.starts_with("--")
                && !l.starts_with("<!--")
        })
        .count()
}

fn count_occurrences(hay: &str, needle: &str) -> usize {
    hay.match_indices(needle).count()
}

/// Assertions that assert something, counted per occurrence: a suite written as
/// `assert.equal(a, b); assert.equal(c, d);` is two assertions, not one.
fn count_assertions(text: &str) -> (usize, usize) {
    let mut real = 0;
    let mut trivial = 0;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with("#!") {
            continue;
        }
        let mut hits = 0;
        if line.contains("expect(") || line.contains("expect (") {
            hits = count_occurrences(line, "expect(") + count_occurrences(line, "expect (");
        }
        if hits == 0 {
            hits = count_occurrences(line, "assert(") + count_occurrences(line, "assert (");
        }
        if hits == 0 {
            // assert.equal / assert.strictEqual / self.assertX
            let mut i = 0;
            let bytes = line.as_bytes();
            while let Some(pos) = line[i..].find("assert.") {
                let at = i + pos + 7;
                if bytes.get(at).map(|b| (*b as char).is_ascii_alphabetic() || *b == b'_').unwrap_or(false) {
                    hits += 1;
                }
                i = at;
                if i >= line.len() {
                    break;
                }
            }
        }
        if hits == 0 && line.starts_with("assert ") && !line[7..].starts_with('=') {
            hits = 1;
        }
        if hits == 0 {
            // Every occurrence, not one per line: `assert_eq!(a, b); assert_eq!(c, d);`
            // is two assertions, and counting the line as one made the assertion floor
            // depend on whether someone pressed enter between two asserts. The engine
            // has counted occurrences since it grew this function; this is the same rule.
            for needle in ["assertEqual(", "assertTrue(", "assertFalse(", "assertIn(", "assertRaises(", "t.Error(", "t.Errorf(", "t.Fatal(", "t.Fatalf(", "EXPECT_", "ASSERT_", "assert_eq!", "assert_ne!", "assert!"] {
                hits += count_occurrences(line, needle);
            }
        }
        if hits == 0 {
            continue;
        }
        let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
        let is_trivial = compact == "assert(true)" || compact == "assert(1)" || compact == "assert(true);"
            || compact == "assert(1);"
            || compact.contains("assert.ok(true)")
            || compact.contains("assert.equal(true,true)")
            || compact.contains("assert.strictEqual(true,true)")
            || compact.contains("expect(true).toBe(true)")
            || compact.contains("assertTrue(True)");
        if is_trivial {
            trivial += hits;
        } else {
            real += hits;
        }
    }
    (real, trivial)
}

fn count_test_cases(text: &str) -> usize {
    let mut total = 0;
    for needle in ["it(\"", "it('", "it(`", "test(\"", "test('", "test(`"] {
        total += count_occurrences(text, needle);
    }
    for line in text.lines() {
        let l = line.trim_start();
        if l.starts_with("def test_") || l.starts_with("func Test") || l.starts_with("#[test]") || l.starts_with("#[tokio::test]") || l.starts_with("@Test") {
            total += 1;
        }
    }
    total
}

/// Whether a Rust file's inline `#[cfg(test)]` module asserts on an item the same
/// file defines.
///
/// The assertions are the evidence, not the module's existence: `mod tests` full of
/// `assert_eq!(1, 1)` proves nothing about the code above it, and counting it would
/// make the coupling clause a formality. The names come from the part of the file
/// before the module, so a helper defined inside the tests cannot couple them.
fn inline_module_asserts_own_items(text: &str) -> bool {
    let Some(at) = text.find("#[cfg(test)]") else { return false };
    let (code, module) = text.split_at(at);
    let mut names: Vec<String> = Vec::new();
    for line in code.lines() {
        let Some(fn_at) = line.find("fn ") else { continue };
        let rest = &line[fn_at + 3..];
        let name: String = rest
            .chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_')
            .collect();
        if !name.is_empty() {
            names.push(name);
        }
    }
    if names.is_empty() {
        return false;
    }
    module.lines().filter(|l| l.contains("assert")).any(|line| {
        names.iter().any(|name| {
            line.match_indices(name.as_str()).any(|(i, _)| {
                let before = line[..i].chars().next_back();
                let after = line[i + name.len()..].chars().next();
                let boundary = |c: Option<char>| c.map(|c| !c.is_alphanumeric() && c != '_').unwrap_or(true);
                boundary(before) && boundary(after)
            })
        })
    })
}

fn imports_own_code(root: &Path, rel: &str, text: &str) -> bool {
    let dir = Path::new(rel).parent().unwrap_or(Path::new(""));
    let full = root.join(rel);
    let ext = full.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();

    // Rust keeps its unit tests inside the file, so the file is both the suite and
    // the code it tests. A sibling is one way to be coupled; an inline module whose
    // assertions name an item defined in this file is the other, and it is the
    // idiomatic one. The condition matters: a module asserting on literals gets no
    // credit, which is the same rule already applied to a test that asserts nothing.
    if ext == "rs" && inline_module_asserts_own_items(text) {
        return true;
    }

    // Go and Rust keep a package's tests in the same folder as its code, so the
    // question is not what the file imports but what sits beside it.
    if ext == "go" || ext == "rs" {
        let folder = full.parent().unwrap_or(root);
        let name = Path::new(rel).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut siblings: Vec<String> = match fs::read_dir(folder) {
            Ok(rd) => rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).collect(),
            Err(_) => Vec::new(),
        };
        siblings.sort();
        return siblings.iter().any(|s| is_source(s) && !is_test(s) && s != &name);
    }

    if ext == "py" {
        for line in text.lines() {
            let l = line.trim_start();
            let rest = match l.strip_prefix("from ") {
                Some(r) => match r.find(" import") {
                    Some(i) => &r[..i],
                    None => continue,
                },
                None => match l.strip_prefix("import ") {
                    Some(r) => r.split_whitespace().next().unwrap_or(""),
                    None => continue,
                },
            };
            let root_name = rest.split('.').next().unwrap_or("").trim();
            if root_name.is_empty() {
                continue;
            }
            // A Python import names a top-level module, which is resolved from the
            // tree root - `from src.calc import f1` in tests/test_calc.py is
            // <tree>/src/calc.py, not <tree>/tests/src/calc.py. Checking only the
            // test file's own directory made every such test look uncoupled, and
            // once code_substance started requiring coupling the binary failed
            // this case where the engine passes it.
            for candidate in [
                dir.join(root_name),
                dir.join(root_name).join("__init__.py"),
                dir.join(format!("{root_name}.py")),
                dir.join("src").join(root_name),
                dir.join("src").join(format!("{root_name}.py")),
                dir.join("lib").join(root_name),
                dir.join("lib").join(format!("{root_name}.py")),
                Path::new(root_name).to_path_buf(),
                Path::new(root_name).join("__init__.py"),
                Path::new(&format!("{root_name}.py")).to_path_buf(),
                Path::new("src").join(root_name),
                Path::new("src").join(format!("{root_name}.py")),
                Path::new("lib").join(root_name),
                Path::new("lib").join(format!("{root_name}.py")),
            ] {
                if root.join(&candidate).exists() {
                    return true;
                }
            }
        }
        return false;
    }

    // Everything else is asked what it imports, and only a relative spec can
    // name the repository's own code.
    let mut specs: Vec<String> = Vec::new();
    for marker in ["from ", "require(", "import("] {
        let mut hay = text;
        while let Some(i) = hay.find(marker) {
            let after = &hay[i + marker.len()..];
            let after = after.trim_start();
            if let Some(rest) = after.strip_prefix('"').or_else(|| after.strip_prefix('\'')) {
                let quote = &after[..1];
                if let Some(end) = rest.find(quote) {
                    specs.push(rest[..end].to_string());
                }
            }
            hay = &hay[i + marker.len()..];
        }
    }
    for spec in specs {
        if !spec.starts_with('.') {
            continue;
        }
        let base = full.parent().unwrap_or(root).join(&spec);
        let mut candidates = vec![base.clone()];
        for ext in ["ts", "tsx", "js", "mjs", "cjs", "json"] {
            candidates.push(PathBuf::from(format!("{}.{}", base.to_string_lossy(), ext)));
        }
        candidates.push(base.join("index.ts"));
        candidates.push(base.join("index.js"));
        // TypeScript ESM writes `./x.js` for a file named `x.ts`.
        let swapped = |from: &str, to: &str| -> Option<PathBuf> {
            let s = base.to_string_lossy().to_string();
            if s.ends_with(from) {
                Some(PathBuf::from(format!("{}{}", &s[..s.len() - from.len()], to)))
            } else {
                None
            }
        };
        candidates.extend(swapped(".js", ".ts"));
        candidates.extend(swapped(".js", ".tsx"));
        candidates.extend(swapped(".mjs", ".mts"));
        if candidates.iter().any(|c| c.exists()) {
            return true;
        }
    }
    false
}

fn test_substance(root: &Path, files: &[String]) -> (usize, usize, usize, usize, usize) {
    let tests: Vec<&String> = files.iter().filter(|f| is_test(f) || rust_inline_tests(root, f)).collect();
    let mut assertions = 0;
    let mut cases = 0;
    let mut empty = 0;
    let mut coupled = 0;
    for rel in &tests {
        let Some(text) = read_text(&root.join(rel)) else { continue };
        if code_lines(&text) < 3 {
            empty += 1;
        }
        let (real, _trivial) = count_assertions(&text);
        assertions += real;
        cases += count_test_cases(&text);
        if imports_own_code(root, rel, &text) {
            coupled += 1;
        }
    }
    (assertions, cases, empty, coupled, tests.len())
}

// ─── signals: only meaningful inside the pass band ──────────

fn round1(n: f64) -> f64 {
    (n * 10.0).round() / 10.0
}

fn log_ratio(value: f64, cap: f64) -> f64 {
    if value <= 1.0 {
        return 0.0;
    }
    (value.log10() / cap.log10()).min(1.0)
}

fn structure_signal(root: &Path, files: &[String], test_files: &[String], source_files: &[String]) -> Signal {
    let mut code_dirs: Vec<String> = Vec::new();
    for f in source_files {
        let parts: Vec<&str> = f.split('/').collect();
        if parts.len() > 1 {
            let d = parts[0].to_string();
            if !TEST_DIRS.contains(&d.as_str()) && !d.starts_with('.') && !code_dirs.contains(&d) {
                code_dirs.push(d);
            }
        }
    }
    let mut test_dirs: Vec<String> = Vec::new();
    for f in test_files {
        let parts: Vec<&str> = f.split('/').collect();
        let d = parts[..parts.len().saturating_sub(1)].join("/");
        let d = if d.is_empty() { ".".to_string() } else { d };
        if !test_dirs.contains(&d) {
            test_dirs.push(d);
        }
    }
    let mut points = 0.0;
    if code_dirs.len() >= 2 || ["src", "lib", "app"].iter().any(|d| root.join(d).is_dir()) {
        points += 1.0;
    }
    if test_dirs.len() >= 2 || source_files.len() >= 8 {
        points += 1.0;
    }
    if source_files.len() >= 8 {
        points += 1.0;
    }
    let _ = files;
    Signal { id: "structure", points, max: 3.0 }
}

fn documentation_signal(root: &Path) -> Signal {
    let readme = ["README.md", "readme.md", "README.rst", "README"].iter().find(|f| root.join(f).is_file());
    let content = readme.and_then(|f| read_text(&root.join(f))).unwrap_or_default();
    let mut points = 0.0;
    if content.len() >= 500 && content.lines().any(|l| l.starts_with('#')) {
        points += 1.0;
    }
    if content.contains("```") || root.join("docs").is_dir() {
        points += 1.0;
    }
    Signal { id: "documentation", points, max: 2.0 }
}

fn security_signal(root: &Path, files: &[String]) -> Signal {
    let mut secrets = 0;
    let mut risky = 0;
    for f in files.iter().filter(|f| is_source(f) && !is_test(f)) {
        let lower = f.to_lowercase();
        if [".md.", ".example.", ".sample.", ".test.", ".spec."].iter().any(|p| lower.contains(p)) {
            continue;
        }
        let Some(text) = read_text(&root.join(f)) else { continue };
        let mut secret = false;
        for key in ["API_KEY", "SECRET", "PRIVATE_KEY", "PASSWORD", "ACCESS_TOKEN"] {
            if let Some(pos) = text.find(key) {
                let tail = &text[pos + key.len()..];
                let tail = tail.trim_start();
                if tail.starts_with(':') || tail.starts_with('=') {
                    let tail = tail[1..].trim_start();
                    if (tail.starts_with('"') || tail.starts_with('\'')) && tail.len() > 8 {
                        secret = true;
                    }
                }
            }
        }
        if secret {
            secrets += 1;
        }
        if text.contains("eval(") || text.contains("innerHTML") || text.contains("query(") && text.contains("${") {
            risky += 1;
        }
    }
    let mut points: f64 = 3.0;
    if secrets > 0 {
        points -= 2.0;
    }
    if risky > 0 {
        points -= 1.0;
    }
    Signal { id: "security", points: points.max(0.0), max: 3.0 }
}

fn hygiene_signal(root: &Path) -> Signal {
    let lock = [
        "package-lock.json",
        "yarn.lock",
        "pnpm-lock.yaml",
        "Pipfile.lock",
        "poetry.lock",
        "go.sum",
        "Cargo.lock",
        "requirements.txt",
    ]
    .iter()
    .any(|f| root.join(f).is_file());
    let lint = [
        ".eslintrc",
        ".eslintrc.js",
        ".eslintrc.json",
        "eslint.config.js",
        "eslint.config.mjs",
        ".pylintrc",
        "ruff.toml",
        ".ruff.toml",
        "setup.cfg",
        ".golangci.yml",
        "rustfmt.toml",
    ]
    .iter()
    .any(|f| root.join(f).is_file());
    let ignore = root.join(".gitignore").is_file();
    let mut points = 0.0;
    if lock {
        points += 1.0;
    }
    if lint || ignore {
        points += 1.0;
    }
    Signal { id: "hygiene", points, max: 2.0 }
}

// ─── the tree ───────────────────────────────────────────────

const SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", "dist", "build", ".next", "coverage", "__pycache__", "target", "vendor",
    ".venv", "venv", ".covenant", "artifacts", "cache", "typechain-types", ".cache", ".turbo",
];

fn walk(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    walk_into(dir, dir, 0, &mut out);
    out.sort();
    out
}

/// How deep a walk goes. The scoring walk and the snapshot walk carry their own numbers,
/// and both engines share them: a cap that differs between engines is the same class of
/// defect as a directory list that differs between them, and a credential thirteen levels
/// down was a finding in one engine and not the other under a rule that said they could
/// not disagree about what they read.
///
/// The cap exists at all so a pathological tree cannot make a walk unbounded; 16 is the
/// deeper of the two historical numbers, and the snapshot walk takes it because lowering
/// it would quietly stop finding a credential at that depth, which is the wrong direction
/// for a secrets scan.
const SCORING_WALK_DEPTH: usize = 12;
const SNAPSHOT_WALK_DEPTH: usize = 16;

fn walk_into(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth > SCORING_WALK_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut names: Vec<_> = entries.flatten().map(|e| e.file_name()).collect();
    names.sort();
    for name in names {
        let name = name.to_string_lossy().to_string();
        if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') && name != "__tests__" {
            continue;
        }
        let full = dir.join(&name);
        match fs::symlink_metadata(&full) {
            Ok(m) if m.is_dir() => walk_into(root, &full, depth + 1, out),
            Ok(m) if m.is_file() => {
                if let Ok(rel) = full.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
            _ => {}
        }
    }
}

/// Every file in the tree, including the directories a walk for scoring skips:
/// a snapshot of the build has to see what the build wrote.
/// The module a failed build could not find, if its output names one.
///
/// One shape per ecosystem, because the message is the compiler's: tsc's cannot-find-module
/// line, python's module-not-found error, Go's two spellings, and rustc's crate and import
/// forms. The first match is enough: a build that fails on a missing module fails on the
/// first one it reaches.
fn missing_module_in(output: &str) -> Option<String> {
    let patterns: [&str; 10] = [
        "Cannot find module '",
        "Cannot find module \"",
        // Node's ES module resolver says "package" rather than "module", and it is the
        // spelling a modern tree produces: cannot-find-package, imported from.
        "Cannot find package '",
        "Cannot find package \"",
        "ModuleNotFoundError: No module named '",
        "No module named '",
        "cannot find package \"",
        "no required module provides package ",
        "can't find crate for `",
        "unresolved import `",
    ];
    for marker in patterns {
        if let Some(at) = output.find(marker) {
            let rest = &output[at + marker.len()..];
            let closer = match marker.chars().last() {
                Some('\'') => '\'',
                Some('"') => '"',
                Some('`') => '`',
                _ => {
                    // `no required module provides package X` ends at whitespace or a
                    // semicolon.
                    let end = rest.find(|c: char| c.is_whitespace() || c == ';').unwrap_or(rest.len());
                    return Some(rest[..end].to_string());
                }
            };
            if let Some(end) = rest.find(closer) {
                return Some(rest[..end].to_string());
            }
        }
    }
    None
}

/// The source file a build error names, when it names one.
///
/// The point is to say which manifest declares the missing module, and in a monorepo
/// several do: the error comes from one workspace and the reader needs that workspace's
/// manifest, not the first one in the tree that happens to declare the same package. tsc
/// writes a path before `(line,col)`, python writes a quoted path before `line`, and a
/// bare path before a colon covers the rest.
fn failing_file_in(output: &str) -> Option<String> {
    const EXTS: [&str; 21] = [
        ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".cs",
        ".rb", ".php", ".sol", ".m", ".c", ".cc", ".cpp", ".h", ".hpp",
    ];
    for line in output.lines() {
        for token in line.split(|c: char| c.is_whitespace() || c == '(' || c == ':' || c == '"' || c == ',') {
            if token.is_empty() {
                continue;
            }
            let lower = token.to_lowercase();
            if EXTS.iter().any(|ext| lower.ends_with(ext)) && token.contains('/') {
                return Some(token.trim_start_matches("./").to_string());
            }
        }
    }
    None
}

/// The manifest key for a module name: the package root, without a subpath.
fn module_root(name: &str) -> String {
    let parts: Vec<&str> = name.split('/').collect();
    if name.starts_with('@') && parts.len() >= 2 {
        return format!("{}/{}", parts[0], parts[1]);
    }
    parts[0].to_string()
}

/// Whether the tree's own manifest declares a dependency, and which manifest says so.
///
/// A build that fails on a module the tree declares, on a run that did not install, is the
/// run's limitation: the dependency exists, it was not fetched. A build that fails on a
/// module the tree never declares is the tree's own error, and that stays a build failure.
/// Every ecosystem is read by its own manifest, and a workspace monorepo is read through
/// its workspace manifests too: a dependency is often declared in a workspace package.json
/// and not in the root, and a reader that only looked at the root would call a declared
/// dependency undeclared.
fn declared_dependency(tree: &Path, module_name: &str, failing_file: Option<&str>) -> Option<String> {
    let root = module_root(module_name);
    // A manifest whose directory holds the file the error came from is the one to name,
    // when more than one manifest declares the module.
    let nearest = |rel: &str| -> bool {
        let failing = match failing_file {
            Some(file) => file,
            None => return false,
        };
        let manifest_dir = rel.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
        let candidate = if manifest_dir.is_empty() {
            failing.to_string()
        } else {
            format!("{manifest_dir}/{failing}")
        };
        tree.join(candidate).exists()
    };
    let mut fallback: Option<String> = None;
    for rel in walk_all(tree) {
        if rel.split('/').any(|part| part == "node_modules") {
            continue;
        }
        let text = match std::fs::read_to_string(tree.join(&rel)) {
            Ok(text) => text,
            Err(_) => continue,
        };
        if rel.ends_with("package.json") {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                for field in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
                    if let Some(map) = json.get(field).and_then(|v| v.as_object()) {
                        if map.contains_key(&root) {
                            if nearest(&rel) {
                                return Some(rel);
                            }
                            fallback = fallback.or(Some(rel.clone()));
                        }
                    }
                }
            }
            continue;
        }
        if rel.ends_with("go.mod") {
            let named = text.lines().any(|line| {
                let line = line.trim();
                let name = line.strip_prefix("require ").unwrap_or(line);
                name.split_whitespace().next() == Some(root.as_str())
            });
            if named {
                if nearest(&rel) {
                    return Some(rel);
                }
                fallback = fallback.or(Some(rel.clone()));
            }
            continue;
        }
        if rel.ends_with("Cargo.toml") {
            let named = text.lines().any(|line| {
                let line = line.trim();
                line.strip_prefix(&root).map(|rest| rest.trim_start().starts_with('=')).unwrap_or(false)
            });
            if named {
                if nearest(&rel) {
                    return Some(rel);
                }
                fallback = fallback.or(Some(rel.clone()));
            }
            continue;
        }
        if rel.ends_with("requirements.txt") || rel.ends_with("pyproject.toml") {
            let name = root.to_lowercase().replace('-', "_");
            let named = text.lines().any(|line| {
                let line = line.trim().to_lowercase().replace('-', "_");
                line.starts_with(&name)
                    && line[name.len()..].chars().next().map(|c| !c.is_alphanumeric() && c != '_' && c != '.').unwrap_or(true)
            });
            if named {
                if nearest(&rel) {
                    return Some(rel);
                }
                fallback = fallback.or(Some(rel.clone()));
            }
        }
    }
    fallback
}

fn walk_all(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > SNAPSHOT_WALK_DEPTH {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        names.sort();
        for name in names {
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let full = dir.join(&name);
            match fs::symlink_metadata(&full) {
                Ok(m) if m.is_dir() => stack.push((full, rel, depth + 1)),
                Ok(m) if m.is_file() => out.push(rel),
                _ => {}
            }
        }
    }
    out.sort();
    out
}

fn hash_tree(root: &Path, files: &[String]) -> String {
    let mut hasher = Sha256::new();
    for rel in files {
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        match fs::read(root.join(rel)) {
            Ok(bytes) => hasher.update(Sha256::digest(&bytes)),
            Err(_) => hasher.update(b"unreadable"),
        }
        hasher.update([0u8]);
    }
    hex(&hasher.finalize())
}

fn digest_of(result: &Result_) -> String {
    // Deterministic over everything except the digest itself.
    let copy = serde_json::json!({
        "job_id": result.job_id,
        "engine": result.engine,
        "verdict": result.verdict,
        "band": result.band,
        "gates": result.gates,
        "signals": result.signals,
        "refusals": result.refusals,
        "metrics": result.metrics,
        "tree_hash": result.evidence.tree_hash,
    });
    let mut hasher = Sha256::new();
    hasher.update(canonical(&copy).as_bytes());
    hex(&hasher.finalize())
}

/// JSON with sorted keys and no insignificant whitespace, so two runs hash the
/// same bytes. `serde_json` preserves insertion order; this walks the value.
fn canonical(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap_or_default(), canonical(&map[*k])))
                .collect();
            format!("{{{}}}", body.join(","))
        }
        serde_json::Value::Array(items) => {
            format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(","))
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".into()),
    }
}

fn manifest_hash() -> String {
    let mut hasher = Sha256::new();
    hasher.update(ENGINE_VERSION.as_bytes());
    for (id, w) in GATE_WEIGHTS {
        hasher.update(id.as_bytes());
        hasher.update([*w]);
    }
    hex(&hasher.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ─── guards that need no sandbox ────────────────────────────

/// A tree that ships its own node_modules, dist, build or venv is refused by
/// name: those paths can carry a prebuilt artefact or a fake tool.
fn committed_vendored_dirs(root: &Path, _files: &[String]) -> Option<Vec<String>> {
    let forbidden = ["node_modules", "dist", "build", ".covenant", "venv", ".venv"];
    // `git ls-files` answers for the repository that encloses the directory, not
    // for the directory. A deliverable unpacked inside someone else's checkout
    // comes back with paths that never start with `node_modules/`, and its
    // committed dependencies are invisible. Only trust ls-files when this
    // directory is the root git is reporting for.
    let toplevel = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    let is_root = match &toplevel {
        Some(top) => match (fs::canonicalize(top), fs::canonicalize(root)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        },
        None => false,
    };
    if is_root {
        if let Ok(out) = std::process::Command::new("git").arg("-C").arg(root).arg("ls-files").output() {
            if out.status.success() {
                let tracked: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.to_string()).collect();
                let shipped: Vec<String> = forbidden
                    .iter()
                    .filter(|d| tracked.iter().any(|f| f == *d || f.starts_with(&format!("{d}/"))))
                    .map(|d| d.to_string())
                    .collect();
                // A tracked node_modules is the answer; an untracked one is our
                // own install and is not the tree's fault.
                return if shipped.is_empty() { None } else { Some(shipped) };
            }
        }
    }
    // Not a repository root, or git could not answer: read the filesystem, which
    // cannot be talked out of seeing a directory that is there.
    let shipped: Vec<String> = forbidden
        .iter()
        .filter(|d| root.join(d).exists())
        .map(|d| d.to_string())
        .collect();
    if shipped.is_empty() {
        None
    } else {
        Some(shipped)
    }
}

fn sandbox_available() -> bool {
    std::process::Command::new("bwrap")
        .args(["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// A runner dependency that points at the tree itself exists to make the runner
/// say what the tree wants it to say.
fn vendored_runner(root: &Path) -> Option<(String, String)> {
    let text = fs::read_to_string(root.join("package.json")).ok()?;
    let pkg: serde_json::Value = serde_json::from_str(&text).ok()?;
    for section in ["dependencies", "devDependencies"] {
        let Some(map) = pkg.get(section).and_then(|v| v.as_object()) else { continue };
        for name in ["vitest", "jest", "mocha"] {
            if let Some(spec) = map.get(name).and_then(|v| v.as_str()) {
                let s = spec.trim();
                let local = s.starts_with("file:")
                    || s.starts_with("link:")
                    || s.starts_with("portal:")
                    || s.starts_with("git")
                    || s.starts_with("http")
                    || s.starts_with('.')
                    || s.starts_with('/');
                if local {
                    return Some((name.to_string(), s.to_string()));
                }
            }
        }
    }
    None
}

struct SecretHit {
    path: String,
    line: u64,
}

/// Credential-shaped assignments in the tree. Deliberately narrow: a rule that
/// fires on prose is a rule a worker learns to avoid with a comment.

/// Provider documentation ships example keys, and a template names a shape
/// without holding a value. Neither is a leak.


/// Every live credential in the tree, by file and line. The matched value is
/// never repeated back: the report names where the leak is, not what it is.
/// The directories the secrets gate does not read, matched as a path segment at
/// any depth: the walk is recursive, so a rule anchored at the root would skip
/// `target/` at the top and read `sub/target/`, which nobody could state.
///
/// Only the directories the deliverable did not write are here: version control,
/// the dependency trees (whose fixtures carry live-shaped placeholders by design),
/// and the verifier's own scratch. Everything else in a tree is the tree's own
/// output - dist, build, target, coverage, .next, .cache - and a key in one of
/// those was committed just as much as a key in src/. "Usually gitignored" is the
/// assumption that makes a committed one invisible, and it is the same assumption
/// that hid `.env` from this gate.

/// The `.env` files a tree commits, which is a finding whatever they hold.
///
/// This is the second half of the rule, and the reason it exists is that the
/// content scan cannot cover it: a `.env` holding only placeholders leaks the shape
/// of a deployment's secrets, and no pattern can tell a placeholder from a real key
/// by name alone. Firing on an empty `.env` looks aggressive until you say that out
/// loud, which is why it is said here.
///
/// Which files count is asked of git, not of the filesystem: in a real repository a
/// gitignored local `.env` must not be a finding by this rule, while the content
/// scan still catches a live key in it. A tree that is not a repository - every
/// calibration fixture - has no tracked set to ask about, so the root listing is
/// the fallback, and there the rule does fire.
///
/// The exemptions are the ones the content scan already honours: `.example`,
/// `.sample` and `.template` are how a repository documents its env without
/// shipping one.
fn committed_env_files(root: &Path) -> Vec<String> {
    fn is_env(f: &str) -> bool {
        let name = f.rsplit('/').next().unwrap_or(f);
        (name == ".env" || name.starts_with(".env."))
            && ![".example", ".sample", ".template"].iter().any(|e| f.ends_with(e))
    }
    if let Ok(out) = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "-z"])
        .output()
    {
        if out.status.success() {
            return String::from_utf8_lossy(&out.stdout)
                .split('\0')
                .map(|f| f.trim().to_string())
                .filter(|f| !f.is_empty() && is_env(f))
                .collect();
        }
    }
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut out: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().is_file())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|f| is_env(f))
        .collect();
    out.sort();
    out
}

/// The file list the secrets gate reads.
///
/// Not the scorer's list. The scoring walk skips every entry whose name starts
/// with a dot, which is how it keeps `.git` out of the counts - and it is also how
/// `.env` stayed out of this gate, so a tree that commits a live key scored
/// 88/pass with the detail "no live credential patterns in the tree". A committed
/// dotfile is the case the gate exists for, so the gate reads the whole tree and
/// the scanner filters what it reads: the paths a deliverable ships, minus the
/// directories that are build output or version control rather than content.
///
/// It is one function rather than an argument at the call site so the tests read
/// the same list the scorer does. The defect this fixes was two lists disagreeing
/// about which files exist.
/// Values that tools publish as development defaults, read from the one file both
/// engines share so the list cannot drift between them.
const PUBLISHED_DEV_KEYS_JSON: &str = include_str!("../../shared/published-dev-keys.json");

/// The listed values, or none when the file cannot be read - a list that fails to parse
/// must not turn every finding into a notice.
fn published_dev_values() -> Vec<(String, String)> {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(PUBLISHED_DEV_KEYS_JSON) else {
        return Vec::new();
    };
    parsed
        .get("values")
        .and_then(|v| v.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|r| {
                    let hash = r.get("sha256").and_then(|v| v.as_str())?;
                    let publisher = r.get("publisher").and_then(|v| v.as_str()).unwrap_or("a tool");
                    Some((hash.to_lowercase(), publisher.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The sha256 of a candidate value, hex, lowercased.
///
/// The list stores hashes rather than values: a file that names credentials is a file a
/// secret scan has to excuse, and an excuse in the scanner is a place a real key can hide.
/// A hash is public by construction and nothing in it can be read back into a key.
fn value_hash(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// The listed hashes this line carries, if any.
///
/// Candidates are the line's alphanumeric runs: a key is one run, and hashing the run is
/// exact - there is no pattern to widen and nothing to false-positive on. A value that is
/// not a single run (a mnemonic phrase) is not matched this way and stays a plain finding.
fn published_hash_in(line: &str) -> Option<String> {
    let values = published_dev_values();
    if values.is_empty() {
        return None;
    }
    for token in line.split(|c: char| !c.is_ascii_alphanumeric()) {
        if token.len() < 32 {
            continue;
        }
        let hash = value_hash(token);
        if values.iter().any(|(h, _)| h == &hash) {
            return Some(hash);
        }
    }
    None
}

/// The listed values this tree actually contains, with the file that holds each.
fn published_dev_keys_in(root: &Path, files: &[String]) -> Vec<(String, String, String, usize)> {
    let values = published_dev_values();
    if values.is_empty() {
        return Vec::new();
    }
    // One notice per value, not per file: a tree that hardcodes a development key in a
    // test helper and in twenty fixtures has done one thing worth reporting, and a
    // hundred notices for it is noise a reader learns to skip.
    let mut found: Vec<(String, String, String, usize)> = Vec::new();
    for rel in files {
        // The allowlist names the values it permits, so it "contains" all of them by
        // construction and a notice per value would be a notice about the file that says
        // which values are allowed - the same circularity the secrets scan skips it for.
        if rel.to_lowercase().ends_with(".gitleaks.toml") || rel.to_lowercase() == "gitleaks.toml" {
            continue;
        }
        let Ok(text) = fs::read_to_string(root.join(rel)) else { continue };
        for line in text.lines() {
            let Some(hash) = published_hash_in(line) else { continue };
            let publisher = values
                .iter()
                .find(|(h, _)| h == &hash)
                .map(|(_, p)| p.clone())
                .unwrap_or_else(|| "a tool".into());
            match found.iter_mut().find(|(h, _, _, _)| h == &hash) {
                Some(entry) => entry.3 += 1,
                None => found.push((hash, rel.clone(), publisher, 1)),
            }
        }
    }
    found
}

fn secret_files(root: &Path) -> Vec<String> {
    walk_all(root)
}


// ─── the credential shapes, from the one table both engines read ─────────────
//
// verifier/shared/secret-shapes.json is the specification. The TypeScript engine reads it at
// runtime and this one embeds it at compile time, so a moved path breaks the build instead of
// letting two hand-written copies drift - which is what they did: the two engines disagreed on 13
// of 22 fixtures, on a gate that disqualifies a tree in both.
const SECRET_SHAPES_JSON: &str = include_str!("../../shared/secret-shapes.json");

/// Whether one character is in a charset written the way the table writes them: A-Za-z0-9_- .
fn charset_has(charset: &str, c: char) -> bool {
    let chars: Vec<char> = charset.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if i + 2 < chars.len() && chars[i + 1] == '-' {
            if chars[i] <= c && c <= chars[i + 2] {
                return true;
            }
            i += 3;
        } else {
            if chars[i] == c {
                return true;
            }
            i += 1;
        }
    }
    false
}

/// The run of characters at the start offset that the charset allows, as a byte length.
fn charset_run(line: &str, from: usize, charset: &str) -> usize {
    let mut len = 0;
    for c in line[from..].chars() {
        if !charset_has(charset, c) {
            break;
        }
        len += c.len_utf8();
    }
    len
}

/// The character before the match offset, or None at the start of the line.
fn char_before(line: &str, at: usize) -> Option<char> {
    line[..at].chars().next_back()
}

/// The boundary: the character before the match is absent or outside the default charset.
fn boundary_ok(line: &str, at: usize, charset: &str) -> bool {
    match char_before(line, at) {
        None => true,
        Some(c) => !charset_has(charset, c),
    }
}

/// Shannon entropy per character, the measure the assignment rule's floor is stated in.
fn entropy_per_char(value: &str) -> f64 {
    let mut counts: std::collections::HashMap<char, usize> = std::collections::HashMap::new();
    for c in value.chars() {
        *counts.entry(c).or_insert(0) += 1;
    }
    let n = value.chars().count() as f64;
    let mut h = 0.0;
    for count in counts.values() {
        let p = *count as f64 / n;
        h -= p * p.log2();
    }
    h
}

fn is_placeholder_value(value: &str, rule: &serde_json::Value) -> bool {
    if let Some(interp) = rule.get("placeholderInterpolation").and_then(|v| v.as_str()) {
        if value.contains(interp) {
            return true;
        }
    }
    let lower = value.to_lowercase();
    if let Some(prefixes) = rule.get("placeholderPrefixes").and_then(|v| v.as_array()) {
        for p in prefixes.iter().filter_map(|v| v.as_str()) {
            if lower.starts_with(&p.to_lowercase()) {
                return true;
            }
        }
    }
    if let Some(same) = rule.get("placeholderAllSame").and_then(|v| v.as_array()) {
        for c in same.iter().filter_map(|v| v.as_str()) {
            if !value.is_empty() && value.chars().all(|x| x.to_string() == c) {
                return true;
            }
        }
    }
    false
}

/// The literal at the end of a rule's `prefixPattern`, and the scope width before it.
///
/// The only pattern the table carries is `(?:[A-Za-z0-9]{1,20}-)?glpat-`: an optional scope of up
/// to twenty alphanumerics and a hyphen, then the literal. This is that shape written out, because
/// the binary carries no regex engine. The boundary is tested at the start of the whole segment -
/// a scoped token legitimately carries a hyphen before glpat-, so a test at the bare literal could
/// only ever reject every scoped token that exists - and there is no fallback to the bare literal
/// when the scope is too long: the character before it is then the hyphen that ended the scope,
/// which is in the boundary charset, and that rejection is what keeps the fallback from firing.
fn scoped_prefix_at(line: &str, literal: &str, max_scope: usize) -> Option<usize> {
    let at = line.find(literal)?;
    if at == 0 {
        return Some(at);
    }
    // Walk back over the scope: alphanumerics then a hyphen.
    let before = &line[..at];
    let hyphen = before.ends_with('-');
    if !hyphen {
        return Some(at);
    }
    let scope_end = before.len() - 1;
    let mut start = scope_end;
    while start > 0 {
        let c = before[..start].chars().next_back()?;
        if !c.is_ascii_alphanumeric() {
            break;
        }
        start -= c.len_utf8();
    }
    let scope = &before[start..scope_end];
    if !scope.is_empty() && scope.len() <= max_scope {
        return Some(start);
    }
    None
}

/// Whether one line carries a credential, by the table's rules.
///
/// Prefix and structural rules read commented lines - a key commented out in a commit is still a
/// key in the tree. The assignment rule skips them, because prose is its false-positive source;
/// that split is the table's commentPolicy, and both engines do it the same way.
fn line_has_credential(
    shapes: &serde_json::Value,
    line: &str,
    lines: &[&str],
    index: usize,
    boundary_charset: &str,
) -> bool {
    let is_comment = {
        let t = line.trim_start();
        t.starts_with("//") || t.starts_with('#') || t.starts_with('*')
    };

    if let Some(rules) = shapes.get("prefixRules").and_then(|v| v.as_array()) {
        for rule in rules {
            let Some(id) = rule.get("id").and_then(|v| v.as_str()) else { continue };
            let minimum = rule.get("minimum").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let charset = rule.get("bodyCharset").and_then(|v| v.as_str()).unwrap_or("");
            let require: Vec<&str> = rule
                .get("requireBodyCharacter")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
                .unwrap_or_default();
            let accepts_body = |body: &str| -> bool {
                body.len() >= minimum && (require.is_empty() || require.iter().any(|c| body.contains(c)))
            };
            if let Some(pattern) = rule.get("prefixPattern").and_then(|v| v.as_str()) {
                // The one pattern shape the table carries; see scoped_prefix_at.
                let literal = "glpat-";
                if pattern.contains(literal) {
                    if let Some(at) = scoped_prefix_at(line, literal, 20) {
                        if boundary_ok(line, at, boundary_charset) {
                            let body = &line[at + literal.len()..];
                            let len = charset_run(body, 0, charset);
                            if accepts_body(&body[..len]) {
                                return true;
                            }
                        }
                    }
                }
                continue;
            }
            let prefixes: Vec<&str> = match rule.get("prefix") {
                Some(serde_json::Value::String(v)) => vec![v.as_str()],
                Some(serde_json::Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).collect(),
                _ => Vec::new(),
            };
            for prefix in prefixes {
                let mut from = 0;
                while let Some(found) = line[from..].find(prefix) {
                    let at = from + found;
                    from = at + 1;
                    if !boundary_ok(line, at, boundary_charset) {
                        continue;
                    }
                    // A looser rule must not swallow a narrower one's prefix: sk- is excluded
                    // where a project or Anthropic key starts.
                    if id == "openai-key"
                        && ["sk_live_", "sk_test_", "sk-ant-", "sk-proj-"].iter().any(|s| line[at..].starts_with(s))
                    {
                        continue;
                    }
                    let body = &line[at + prefix.len()..];
                    let len = charset_run(body, 0, charset);
                    if accepts_body(&body[..len]) {
                        // Provider documentation ships example keys, and the table names the
                        // allowlist that excuses them as a suffix on the matched value rather
                        // than on the line: a real key and an example can sit in one sentence.
                        let value = format!("{}{}", prefix, &body[..len]);
                        if id == "aws-access-key-id" && value.ends_with("EXAMPLE") {
                            continue;
                        }
                        return true;
                    }
                }
            }
        }
    }

    if let Some(rules) = shapes.get("structuralRules").and_then(|v| v.as_array()) {
        for rule in rules {
            let Some(id) = rule.get("id").and_then(|v| v.as_str()) else { continue };
            if id == "private-key-block" {
                let Some(labels) = rule.get("beginLabels").and_then(|v| v.as_array()) else { continue };
                let begin_t = rule.get("beginTemplate").and_then(|v| v.as_str()).unwrap_or("");
                let end_t = rule.get("endTemplate").and_then(|v| v.as_str()).unwrap_or("");
                let body_charset = rule
                    .get("requires")
                    .and_then(|r| r.get("body"))
                    .and_then(|b| b.get("charset"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("A-Za-z0-9+/=");
                let min_len = rule
                    .get("requires")
                    .and_then(|r| r.get("body"))
                    .and_then(|b| b.get("minLineLength"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(40) as usize;
                let within = rule
                    .get("requires")
                    .and_then(|r| r.get("body"))
                    .and_then(|b| b.get("withinNonEmptyLinesAfterBegin"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(5) as usize;
                let ahead = rule
                    .get("requires")
                    .and_then(|r| r.get("end"))
                    .and_then(|b| b.get("searchAheadLines"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(400) as usize;
                for label in labels.iter().filter_map(|v| v.as_str()) {
                    let begin = begin_t.replace("{label}", label);
                    if !line.contains(&begin) {
                        continue;
                    }
                    let mut seen = 0;
                    let mut has_body = false;
                    for next in lines.iter().skip(index + 1) {
                        if seen >= within {
                            break;
                        }
                        if next.trim().is_empty() {
                            continue;
                        }
                        seen += 1;
                        let t = next.trim();
                        if t.len() >= min_len && t.chars().all(|c| charset_has(body_charset, c)) {
                            has_body = true;
                            break;
                        }
                    }
                    if !has_body {
                        continue;
                    }
                    // The END is built from the same label as the BEGIN: label equality is
                    // structural, not a second check that can drift.
                    let end = end_t.replace("{label}", label);
                    if lines.iter().skip(index + 1).take(ahead).any(|l| l.contains(&end)) {
                        return true;
                    }
                }
                continue;
            }
            // Slack: prefix, digit groups, then a long alphanumeric secret.
            if let Some(shape) = rule.get("shape").and_then(|s| s.get("regex")).and_then(|v| v.as_str()) {
                let _ = shape;
                let prefixes: Vec<&str> = match rule.get("prefix") {
                    Some(serde_json::Value::String(v)) => vec![v.as_str()],
                    Some(serde_json::Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).collect(),
                    _ => Vec::new(),
                };
                for prefix in prefixes {
                    let Some(at) = line.find(prefix) else { continue };
                    if !boundary_ok(line, at, boundary_charset) {
                        continue;
                    }
                    // The shape is anchored at both ends of the TOKEN, not of the line: a
                    // pattern literal in source ends in punctuation, and a rule that read to
                    // the end of the line would call every such literal a token.
                    let bytes = line.as_bytes();
                    let mut start = at;
                    while start > 0 && !(bytes[start - 1] as char).is_whitespace() {
                        start -= 1;
                    }
                    let mut end = at;
                    while end < line.len() && !(bytes[end] as char).is_whitespace() {
                        end += 1;
                    }
                    let token = line[start..end]
                        .trim_matches(|c: char| "\"'`()[]{}<>,;.".contains(c))
                        .to_string();
                    let Some(rest) = token.strip_prefix(prefix) else { continue };
                    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
                    if digits == 0 {
                        continue;
                    }
                    let mut remainder = &rest[digits..];
                    while let Some(stripped) = remainder.strip_prefix('-') {
                        let more = stripped.chars().take_while(|c| c.is_ascii_digit()).count();
                        if more == 0 {
                            break;
                        }
                        remainder = &stripped[more..];
                    }
                    let Some(secret) = remainder.strip_prefix('-') else { continue };
                    if secret.len() >= 10 && secret.chars().all(|c| c.is_ascii_alphanumeric()) {
                        return true;
                    }
                }
            }
        }
    }

    if let Some(rule) = shapes.get("assignmentRule") {
        let skip_comments = rule.get("skipCommentedLines").and_then(|v| v.as_bool()).unwrap_or(true);
        if !(skip_comments && is_comment) {
            let keys: Vec<&str> = rule
                .get("keys")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
                .unwrap_or_default();
            let quotes: Vec<char> = rule
                .get("quotes")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str()).filter_map(|s| s.chars().next()).collect())
                .unwrap_or_default();
            let min_len = rule.get("minValueLength").and_then(|v| v.as_u64()).unwrap_or(24) as usize;
            let charset = rule.get("valueCharset").and_then(|v| v.as_str()).unwrap_or("A-Za-z0-9_-");
            let floor = rule.get("minEntropyBitsPerChar").and_then(|v| v.as_f64()).unwrap_or(3.2);
            for key in keys {
                let Some(at) = line.find(key) else { continue };
                let tail = line[at + key.len()..].trim_start();
                let tail = tail.strip_prefix(':').or_else(|| tail.strip_prefix('=')).map(|t| t.trim_start());
                let Some(tail) = tail else { continue };
                let Some(quote) = tail.chars().next().filter(|c| quotes.contains(c)) else { continue };
                let Some(end) = tail[1..].find(quote) else { continue };
                let value = &tail[1..1 + end];
                // The charset is a validation on the captured value, not a run scanned to its
                // end: a dotted value is a hostname, and a base64 value with +, / or = is a key.
                if value.len() >= min_len
                    && value.chars().all(|c| charset_has(charset, c))
                    && !is_placeholder_value(value, rule)
                    && entropy_per_char(value) >= floor
                {
                    return true;
                }
            }
        }
    }

    false
}

fn scan_secrets(root: &Path, files: &[String]) -> Vec<SecretHit> {
    let Ok(shapes) = serde_json::from_str::<serde_json::Value>(SECRET_SHAPES_JSON) else {
        // A scanner that cannot read its table has no rules, and reporting a clean tree from no
        // rules is the failure this gate exists to prevent. Line 0 marks a hit that is not a line
        // of content.
        return vec![SecretHit { path: "verifier/shared/secret-shapes.json".into(), line: 0 }];
    };
    let boundary_charset = shapes["boundaryDefault"]["charset"].as_str().unwrap_or("A-Za-z0-9_-");
    let max_line_chars = shapes["skip"]["maxLineChars"].as_u64().unwrap_or(4000) as usize;
    let segments: Vec<&str> = shapes["skip"]["segments"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let filenames: Vec<&str> = shapes["skip"]["filenames"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let mut hits = Vec::new();
    for rel in files {
        if rel.split('/').any(|segment| segments.contains(&segment)) {
            continue;
        }
        let name = rel.rsplit('/').next().unwrap_or(rel);
        if filenames.contains(&name) {
            continue;
        }
        let Ok(text) = fs::read_to_string(root.join(rel)) else { continue };
        let lines: Vec<&str> = text.lines().collect();
        for (n, line) in lines.iter().enumerate() {
            if line.chars().count() > max_line_chars {
                continue;
            }
            // A listed development default is a notice, not a credential: the tool that ships it
            // publishes it, so a tree that hardcodes it is not leaking anything.
            if published_hash_in(line).is_some() {
                continue;
            }
            if line_has_credential(&shapes, line, &lines, n, boundary_charset) {
                hits.push(SecretHit { path: rel.clone(), line: n as u64 + 1 });
                break;
            }
        }
        if hits.len() >= 50 {
            break;
        }
    }
    // A committed `.env` is a finding on its name, whatever it holds. Line 0 is how a hit from
    // this rule is told apart from a hit on a line of content.
    for rel in committed_env_files(root) {
        hits.push(SecretHit { path: rel, line: 0 });
        if hits.len() >= 50 {
            break;
        }
    }
    hits
}

// ─── tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {

    /// The refusal this guards: a host that cannot make the sandbox home must say so, not
    /// run the step in a namespace with no HOME and let the tree take the blame. Reached
    /// by passing a path under a regular file, which no host can create.
    /// The classifier the mutation probe uses: a sandbox that aborted is not a suite that
    /// ran, and a suite that failed is not a sandbox that aborted. Constructed Runs, because
    /// The namespace matcher, on the two strings that must not be confused.
    ///
    /// Both begin with `bwrap: `, and one of them is a fact about the tree: a missing venv
    /// binary execs as `bwrap: execvp ...: No such file or directory`. Reading that as a dead
    /// host turned local:python-path-dependency - a case built to be refused for its dependency
    /// spec - into sandbox_unavailable on CI, which is what the narrower match is for.
    #[test]
    fn a_namespace_failure_is_told_apart_from_a_command_bwrap_could_not_exec() {
        assert!(sandbox_namespace_failure(
            "bwrap: Creating new namespace failed: No space left on device"
        ));
        assert!(sandbox_namespace_failure("bwrap: No permissions to creating new namespace, see bwrap --help"));
        assert!(!sandbox_namespace_failure(
            "bwrap: execvp /tmp/covenant-venv-x/bin/pytest: No such file or directory"
        ));
        assert!(!sandbox_namespace_failure("bwrap: Can't find source path /tmp/covenant-venv-x"));
        assert!(!sandbox_namespace_failure("Error: something the suite printed"));
        assert!(!sandbox_namespace_failure(""));
    }

    /// these shapes are what the probe branches on - and the one it deliberately does not.
    #[test]
    fn a_sandbox_refusal_is_told_apart_from_a_suite_that_failed() {
        let exited = |stderr: &str, missing: Vec<String>| Run {
            ok: false,
            exit: Some(1),
            stdout: String::new(),
            stderr: stderr.to_string(),
            output_limit: false,
            namespaced: true,
            missing_binds: missing,
            sandbox_failed: false,
            home_failure: None,
            host_code: None,
        };
        assert!(
            sandbox_refused_the_run(&exited("bwrap: Can't find source path /tmp/covenant-venv-x", Vec::new())).is_none(),
            "stderr is the tree's stream too, so a bwrap-shaped line there proves nothing"
        );
        assert!(
            sandbox_refused_the_run(&exited("sh: 1: vitest: not found", Vec::new())).is_none(),
            "a not-found line is stderr too, so it proves nothing either"
        );
        assert!(
            sandbox_refused_the_run(&exited("", vec!["/opt/toolchain".into()])).is_some(),
            "a mount the host does not have means the command did not run"
        );
        assert!(
            sandbox_refused_the_run(&exited("AssertionError: expected 2", Vec::new())).is_none(),
            "a suite that failed is a suite that ran"
        );
    }

    /// A probe the host cut short emits no measurement: the detail must not read "0/0 mutants
    /// killed" on a gate that is unevaluated, and this is the assertion that catches the arm
    /// being moved back below the slow-suite branch.
    #[test]
    fn a_cut_short_probe_says_so_rather_than_reporting_zero_of_zero() {
        let evidence = MutationEvidence {
            attempted: 0,
            killed: 0,
            survivors: Vec::new(),
            groups: Vec::new(),
            baseline_ms: 0,
            too_slow: None,
            exhausted: false,
            cut_short: Some("the sandbox home at /dev/null/nope could not be created on this host".into()),
            control: None,
        };
        let line = mutation_detail(&Some(evidence), 0, 0);
        assert!(line.contains("cut short"), "{line}");
        assert!(!line.contains("0/0"), "an unevaluated gate must not report a measurement: {line}");
    }

    /// One prepared home for both runners, as a value rather than a side effect: the check
    /// that was two copies is this one function, and a home the host can make is not a
    /// refusal.
    #[test]
    fn a_home_is_prepared_or_refused_with_its_sentence() {
        let good = std::env::temp_dir().join(format!("covtest-home-{}", now_secs()));
        match prepared_home(&good) {
            Ok(made) => assert_eq!(made, good, "the prepared home is the one asked for"),
            Err(run) => panic!("a home the host can make is prepared, not refused: {:?}", run.home_failure),
        }
        let _ = fs::remove_dir_all(&good);
        let refused = match prepared_home(Path::new("/dev/null/nope")) {
            Ok(_) => panic!("a home no host can make must be refused"),
            Err(run) => run,
        };
        assert!(!refused.ok, "a run that could not start is not ok");
        let said = refused.home_failure.expect("the refusal carries its sentence");
        assert!(said.contains("/dev/null/nope"), "{said}");
    }

    /// The runner that carries the evidence pipe prepares its home the same way. Without
    /// this the parameter could be dropped from one runner and the other would still pass.
    #[test]
    fn the_evidence_runner_refuses_a_home_the_host_cannot_make() {
        let tree = std::env::temp_dir().join(format!("covtest-evidence-{}", now_secs()));
        fs::create_dir_all(&tree).expect("a scratch tree");
        let (run, events) = run_with_evidence(
            &step("true", vec![]),
            &tree,
            5_000,
            &std::env::temp_dir(),
            "token",
            Path::new("/dev/null/nope"),
        );
        assert!(!run.ok, "a step that could not run is not ok");
        assert!(run.exit.is_none(), "nothing ran, so there is no exit status to read as a failure");
        assert!(events.is_empty(), "a refused run has no events: {events}");
        let said = run.home_failure.expect("the host's failure is recorded on the run");
        assert!(said.contains("/dev/null/nope"), "{said}");
        let _ = fs::remove_dir_all(&tree);
    }

    #[test]
    fn a_sandbox_home_the_host_cannot_make_is_a_refusal_not_a_failed_step() {
        let tree = std::env::temp_dir().join(format!("covtest-{}", now_secs()));
        fs::create_dir_all(&tree).expect("a scratch tree");
        let run = run_step_in(&step("true", vec![]), &tree, 5_000, Path::new("/dev/null/nope"));
        assert!(!run.ok, "a step that could not run is not ok");
        let said = run.home_failure.expect("the host's failure is recorded on the run");
        assert!(said.contains("could not be created on this host"), "{said}");
        assert!(said.contains("/dev/null/nope"), "the sentence names the path: {said}");
        let _ = fs::remove_dir_all(&tree);
    }
    use super::*;

    #[test]
    fn gate_weights_stay_under_the_fail_band_ceiling() {
        let total: u8 = GATE_WEIGHTS.iter().map(|(_, w)| *w).sum();
        assert!(total as u16 <= FAIL_BAND_MAX, "weights {total} would let a junk repo out of the fail band");
    }

    /// The C family's reserved words are the language's, by extension, with no
    /// fallback - and the position decides which table answers.
    #[test]
    fn the_c_family_reserved_words_are_per_extension_and_per_position() {
        let c_words = ["const", "static", "volatile", "inline", "register", "auto", "signed", "unsigned"];
        for ext in ["c", "m"] {
            for word in c_words {
                assert!(!may_name_definition(word, ext, NamePosition::Identifier), "`{word}` names nothing in .{ext}");
            }
        }
        for ext in ["h", "hpp", "hh", "hxx", "cpp", "cc", "cxx", "c++", "mm"] {
            for word in c_words {
                assert!(!may_name_definition(word, ext, NamePosition::Identifier), "`{word}` names nothing in .{ext}");
            }
        }
        // An extension with no entry inherits nothing: over-counting is the safe side.
        assert!(may_name_definition("volatile", "sol", NamePosition::Identifier));
        // The position is what keeps `fun new (b: Int) {` a Kotlin function while
        // `new Runnable () {` stays a statement.
        assert!(may_name_definition("new", "kt", NamePosition::Identifier));
        assert!(!may_name_definition("new", "kt", NamePosition::Leading));
        // A JavaScript property name may be any IdentifierName.
        assert!(may_name_definition("do", "js", NamePosition::Method));
        assert!(!may_name_definition("do", "js", NamePosition::Leading));
    }

    /// The differential table, read by this engine.
    ///
    /// The same rows the TypeScript table reads: 18 extensions x 52 words, each line
    /// read four ways - complete `int WORD (int x) {`, typed-wrapped `int WORD (`,
    /// bare `WORD (t) {`, and bare-wrapped `WORD (`. The counter's answer and the
    /// scan's answer have to agree, which is the property the whole refactor is for.
    /// Python is out for the same reason it is out of the TypeScript table: its
    /// definitions are `def`-shaped, so the counter reads no C-style signature there.
    #[test]
    fn the_counter_and_the_scan_agree_over_the_table() {
        let exts = ["c", "h", "hpp", "hh", "cpp", "cc", "cxx", "m", "mm", "java", "kt", "cs", "js", "ts", "rs", "go", "php", "sol"];
        let words = [
            "const", "static", "volatile", "inline", "register", "auto", "signed", "unsigned",
            "class", "delete", "public", "private", "protected", "package", "import", "interface",
            "var", "typeof", "function", "extends", "implements", "final", "instanceof", "fn",
            "let", "async", "def", "func", "override", "return", "else", "case", "do", "try",
            "throw", "await", "goto", "break", "continue", "if", "for", "while", "when", "catch",
            "yield", "new", "render", "parse", "handle", "size", "deleteItem", "slug",
        ];
        let mut disagreements: Vec<String> = Vec::new();
        let mut rows = 0;
        for ext in exts {
            let file = format!("src/x.{ext}");
            for word in words {
                let complete = format!("int {word} (int x) {{\n");
                let wrapped = format!("int {word} (\n");
                let bare = format!("{word} (t) {{\n");
                let bare_wrapped = format!("{word} (\n");
                let counted = !callable_names(&complete, &file).is_empty();
                let scanned = !callable_scan(&complete, &file).2.is_empty();
                let wrapped_scanned = !callable_scan(&wrapped, &file).2.is_empty();
                let bare_counted = !callable_names(&bare, &file).is_empty();
                let bare_scanned = !callable_scan(&bare, &file).2.is_empty();
                let bare_wrapped_scanned = !callable_scan(&bare_wrapped, &file).2.is_empty();
                rows += 1;
                if counted != scanned {
                    disagreements.push(format!("{ext} {word}: counter {counted} scan {scanned} on `{complete}`"));
                }
                if wrapped_scanned != counted {
                    disagreements.push(format!("{ext} {word}: wrapped `{wrapped}` scan {wrapped_scanned}, complete counted {counted}"));
                }
                if bare_counted != bare_scanned {
                    disagreements.push(format!("{ext} {word}: counter {bare_counted} scan {bare_scanned} on `{bare}`"));
                }
                if bare_wrapped_scanned != bare_counted {
                    disagreements.push(format!("{ext} {word}: bare-wrapped `{bare_wrapped}` scan {bare_wrapped_scanned}, bare counted {bare_counted}"));
                }
            }
        }
        assert!(
            disagreements.is_empty(),
            "{} disagreement(s) across {} rows:\n{}",
            disagreements.len(),
            rows,
            disagreements.iter().take(40).cloned().collect::<Vec<_>>().join("\n")
        );
    }

    /// A scored tree whose statements wrap: the widening this branch takes on
    /// purpose must not move the logic-line count, and this engine must read the
    /// same number the TypeScript engine does - 12, not 16.
    #[test]
    fn a_tree_of_wrapped_statements_reads_the_same_logic_lines_in_both_engines() {
        let text = "class Guard {\n  check (v) {\n    if (v) {\n      return (\n        v.ok\n      );\n    }\n    throw (\n      new Error('x')\n    );\n  }\n\n  audit (v) {\n    if (!v) {\n      return (\n        0\n      );\n    }\n    throw (\n      new Error('y')\n    );\n  }\n}\n";
        let (count, _bodies, starts) = callable_scan(text, "src/guard.js");
        assert_eq!(count, 12, "logic lines: starts {starts:?}");
        assert_eq!(starts, vec![1, 3, 7, 12, 14, 18], "the phantom starts are the widening, and they cost no logic lines");
        assert_eq!(callable_names(text, "src/guard.js"), vec!["check".to_string(), "audit".to_string()]);
    }

    /// A module keyword is not a definition modifier, measured on both sides.
    ///
    /// `export class (` and `export function (` are refused, and the two lines that
    /// must keep working - an exported function with a name, and a wrapped method
    /// behind a real modifier - still name and start.
    #[test]
    fn a_module_keyword_does_not_make_a_wrapped_line_a_definition() {
        assert!(!is_callable_start("export class (", "js"));
        assert!(!is_callable_start("export function (", "js"));
        assert!(!is_callable_start("export default class (", "js"));
        assert!(is_callable_start("export function foo () {", "js"));
        assert_eq!(callable_names("export function foo () {\n}", "src/x.js"), vec!["foo".to_string()]);
        assert!(is_callable_start("export default function foo () {", "js"));
        assert!(is_callable_start("export async function foo () {", "js"));
        assert!(is_callable_start("static class (", "js"));
        assert!(is_callable_start("static (t) {", "js"));
        assert!(is_callable_start("export const f = () => {", "js"));
    }

    /// `default` is reserved in JavaScript, and the reserved list was missing it.
    ///
    /// `export default (` is not a definition in any reading: `export default` takes
    /// an expression, so the `(` opens a parenthesised expression rather than a
    /// parameter list. The counter already refused the line while the scan counted
    /// it, because the wrapped signature branch reads `export` as a return type and
    /// `default` as the name, and `default` was not in the list that says which words
    /// cannot be one. It is now, which is where `export` already was.
    ///
    /// `default (t) {` is the control: a JavaScript method may be named `default`,
    /// so the bare shape must keep naming and starting it.
    #[test]
    fn a_reserved_word_cannot_name_a_wrapped_signature() {
        for ext in ["js", "ts"] {
            assert!(!is_callable_start("export default (", ext), "{ext}: export default ( is not a start");
            assert!(callable_names("export default (\n", "src/x.js").is_empty(), "export default ( names nothing");
            assert!(is_callable_start("export default function foo () {", ext), "{ext}: an exported default function is still a start");
            assert!(is_callable_start("default (t) {", ext), "{ext}: a method named default is still a start");
            assert_eq!(callable_names("default (t) {\n}\n", "src/x.js"), vec!["default".to_string()]);
        }
    }

    /// An inline module that asserts on its own file is coupled; one that asserts on
    /// literals is not.
    ///
    /// The second half is what keeps the clause a gate rather than a formality: a
    /// module of `assert_eq!(1, 1)` proves nothing about the code above it, and the
    /// names are taken from before the module so a helper inside the tests cannot
    /// couple them to themselves.
    #[test]
    fn an_inline_module_is_coupled_only_when_it_asserts_on_its_own_items() {
        let coupled = "pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() { assert_eq!(add(2, 3), 5); }\n}\n";
        assert!(inline_module_asserts_own_items(coupled), "the assertion names add");
        let literals = "pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() { assert_eq!(1, 1); }\n}\n";
        assert!(!inline_module_asserts_own_items(literals), "asserting on literals proves nothing");
        assert!(!inline_module_asserts_own_items("pub fn add(a: i32, b: i32) -> i32 { a + b }\n"), "no module, no coupling");
    }

    /// A Rust file with an inline test module is a test file, as it is to the engine.
    ///
    /// The two disagreed about a crate both of them had just run: the TypeScript
    /// engine counted one test file and the binary counted none, because Rust keeps
    /// its unit tests inside `src/lib.rs` rather than in a file named after them.
    #[test]
    fn a_rust_file_with_an_inline_test_module_is_a_test_file() {
        let dir = std::env::temp_dir().join("covenant-rust-inline-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn one() -> i32 { 1 }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn it() { assert_eq!(1, 1); }\n}\n").unwrap();
        fs::write(dir.join("src/plain.rs"), "pub fn two() -> i32 { 2 }\n").unwrap();
        assert!(rust_inline_tests(&dir, "src/lib.rs"), "an inline test module makes the file a test file");
        assert!(!rust_inline_tests(&dir, "src/plain.rs"), "and a file without one is not");
        assert!(!rust_inline_tests(&dir, "src/lib.ts"), "only for Rust files");
        let _ = fs::remove_dir_all(&dir);
    }

    /// libtest's summary is a tally, and it used to be read by the TAP reader.
    ///
    /// A crate whose three tests passed printed "test result: ok. 3 passed; 0 failed"
    /// under a gate that said "0 executed", because Family::Other sends everything to
    /// the TAP reader, which looks for "# pass N". The TypeScript engine has read
    /// this shape since it grew a cargo plan, so the two disagreed on the same output.
    #[test]
    fn assertions_are_counted_per_occurrence_not_per_line() {
        // The same twelve assertions, written one per line and two per line. A floor
        // that reads 12 for the first and 6 for the second is a gate deciding on
        // whitespace, and it is the under-count direction.
        let one_per_line = (0..12).map(|i| format!("assert_eq!(f({i}), {i});")).collect::<Vec<_>>().join("\n");
        let two_per_line = (0..6)
            .map(|i| format!("assert_eq!(f({i}), {i}); assert_eq!(f({}), {});", i + 6, i + 6))
            .collect::<Vec<_>>()
            .join("\n");
        let (a, _) = count_assertions(&one_per_line);
        let (b, _) = count_assertions(&two_per_line);
        assert_eq!(a, 12, "one assertion per line");
        assert_eq!(b, 12, "two assertions per line read the same as one: got {b}");
    }

    #[test]
    fn a_cargo_test_summary_is_a_tally() {
        assert_eq!(tally("test result: ok. 3 passed; 0 failed; 0 ignored\n", Family::Cargo), (3, 0));
        assert_eq!(tally("test result: FAILED. 2 passed; 1 failed; 0 ignored\n", Family::Cargo), (2, 1));
        // A crate with a unit-test binary and a doc-test binary prints two blocks.
        let two = "test result: ok. 3 passed; 0 failed\n\ntest result: ok. 0 passed; 0 failed\n";
        assert_eq!(tally(two, Family::Cargo), (3, 0));
        // And the TAP shape is not a cargo summary.
        assert_eq!(tally("# pass 2\n# fail 1\n", Family::Cargo), (0, 0));
    }

    /// A bind whose source is absent is skipped and recorded, not handed to bwrap.
    ///
    /// bwrap aborts the whole run with "Can't find source path", and every gate then
    /// reads a project that does not build. The empty path is the same failure one
    /// step earlier: an unset variable that becomes a bind of "".
    #[test]
    fn a_bind_that_does_not_exist_is_recorded_not_mounted() {
        let binds = vec![PathBuf::from(""), PathBuf::from("/definitely/not/here")];
        let (args, missing) = sandbox_args(Path::new("/tmp/tree"), Path::new("/tmp/home"), false, None, &binds, &[]);
        assert_eq!(missing.len(), 2, "both are recorded: {missing:?}");
        assert!(!args.iter().any(|a| a == "/definitely/not/here"), "and neither reaches bwrap");
        assert!(!args.windows(2).any(|w| w[0] == "--bind" && w[1].is_empty()), "an empty source is not a bind");
    }

    /// A crate that declares a dependency, in a run that does not fetch it.
    ///
    /// `cargo build --offline` against an empty CARGO_HOME cannot resolve a single
    /// crate, so the build would fail for a reason that has nothing to do with the
    /// tree. The plan refuses by name instead, which is the difference between "this
    /// tree is broken" and "this run could not look".
    #[test]
    fn a_crate_with_dependencies_is_refused_when_the_run_does_not_install() {
        let dir = std::env::temp_dir().join("covenant-cargo-deps-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn one() -> i32 { 1 }\n").unwrap();
        fs::write(
            dir.join("Cargo.toml"),
            "[package]\nname = \"d\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nitoa = \"1\"\n",
        )
        .unwrap();
        let plan = cargo_plan(&dir, false);
        assert!(plan.unsupported.is_none(), "rust is no longer an ecosystem with no plan");
        assert!(plan.missing_toolchain.is_none(), "the toolchain is on this host");
        assert!(plan.dependencies_unavailable.is_some(), "the run cannot fetch, so it cannot build");
        assert!(plan.build.is_none() && plan.test.is_none(), "no step that would fail for the wrong reason");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The same crate with no dependencies is still judged: the refusal is about
    /// the fetch, not about Rust.
    #[test]
    fn a_crate_without_dependencies_is_planned_even_without_install() {
        let dir = std::env::temp_dir().join("covenant-cargo-nodeps-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/lib.rs"), "pub fn one() -> i32 { 1 }\n").unwrap();
        fs::write(dir.join("Cargo.toml"), "[package]\nname = \"d\"\nversion = \"0.1.0\"\nedition = \"2021\"\n").unwrap();
        let plan = cargo_plan(&dir, false);
        assert!(plan.dependencies_unavailable.is_none(), "nothing to fetch, nothing to refuse");
        let build = plan.build.expect("a dependency-free crate is built");
        assert!(build.args.iter().any(|a| a == "--offline"), "offline, because the network is the fetch's alone");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The dependency sections a crate can pull another crate in through.
    #[test]
    fn dependencies_are_read_from_the_manifest() {
        let dir = std::env::temp_dir().join("covenant-cargo-manifest-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for (toml, expected) in [
            ("[package]\nname=\"d\"\n", false),
            ("[package]\nname=\"d\"\n\n[dependencies]\nitoa = \"1\"\n", true),
            ("[package]\nname=\"d\"\n\n[dev-dependencies]\ntempfile = \"3\"\n", true),
            ("[package]\nname=\"d\"\n\n[dependencies.itoa]\nversion = \"1\"\n", true),
            ("[package]\nname=\"d\"\n\n[target.'cfg(unix)'.dependencies]\nlibc = \"0.2\"\n", true),
            ("[package]\nname=\"d\"\n# [dependencies]\n", false),
        ] {
            fs::write(dir.join("Cargo.toml"), toml).unwrap();
            assert_eq!(crate_declares_dependencies(&dir), expected, "manifest: {toml:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// The two scored trees, read directly by this engine.
    ///
    /// The TypeScript counterpart (`mcp/test-src/scored-trees-agree.ts`) runs the same
    /// trees through `scoreRepository`, so the scored path - leading word, statement
    /// tables, control flow, in that order - is covered there and the direct reads are
    /// pinned here. These are the trees the reviewer measured by hand: a JavaScript
    /// method named `static` and one named `function`, both of which one engine used to
    /// lose.
    #[test]
    fn the_two_scored_trees_read_the_same_names_and_starts() {
        let stat = "export class Guard {\n  static (t) {\n    return t + 1;\n  }\n\n  size (t) {\n    return t * 2;\n  }\n}\n";
        let asy = "export class Guard {\n  async function (int x) {\n    return x + 1;\n  }\n\n  size (t) {\n    return t * 2;\n  }\n}\n";
        assert_eq!(callable_names(stat, "src/guard.js"), vec!["static".to_string(), "size".to_string()]);
        assert_eq!(callable_scan(stat, "src/guard.js"), (4, vec![2, 6], vec![1, 5]));
        assert_eq!(callable_names(asy, "src/guard.js"), vec!["function".to_string(), "size".to_string()]);
        assert_eq!(callable_scan(asy, "src/guard.js"), (4, vec![2, 6], vec![1, 5]));
        // The typed line is the other question: `function` in the identifier position
        // is a reserved word in JavaScript, and neither engine names it.
        assert!(callable_names("int function (int x) {\n}", "src/guard.js").is_empty());
        assert!(callable_scan("int function (int x) {\n}", "src/guard.js").2.is_empty());
    }

    /// The scan's own decision, measured rather than read: a wrapped method name is a
    /// start when no type precedes it, and not when one does.
    #[test]
    fn the_scan_starts_a_wrapped_method_name_and_not_a_typed_one() {
        for line in ["class (", "const (", "new (", "static class ("] {
            assert!(is_callable_start(line, "js"), "`{line}` is a wrapped JavaScript method");
        }
        for line in ["int volatile (", "int const (", "int do ("] {
            assert!(!is_callable_start(line, "c"), "`{line}` names nothing in C");
        }
        assert!(is_callable_start("int main (", "c"), "a real definition is still a start");
        assert!(is_callable_start("fun typeof (", "kt"), "Kotlin does not reserve `typeof`");
        assert!(!is_callable_start("return x;", "js"), "a return statement is not a start");
    }

    /// Both engines mount one list, and it is the shared file.
    ///
    /// The list is data, not logic: `mcp/src/lib/sandbox-binds.json`, read by the
    /// TypeScript sandbox and embedded here. This asserts the engine actually applies
    /// it - every base entry unconditionally, every optional entry that exists - so a
    /// path added to the file reaches both engines without another edit, and a path
    /// removed from it reaches neither.
    #[test]
    fn the_sandbox_mounts_the_shared_bind_list() {
        let binds = sandbox_binds();
        assert!(binds.base.contains(&"/usr".to_string()));
        assert!(binds.optional.contains(&"/etc/nsswitch.conf".to_string()), "the file carries the path the engines disagreed about");
        assert!(binds.optional.contains(&"/etc/ld.so.cache".to_string()));
        let (args, _missing) = sandbox_args(Path::new("/tmp/tree"), Path::new("/tmp/home"), false, None, &[], &[]);
        let bound = |dir: &str| args.windows(3).any(|w| w[0] == "--ro-bind" && w[1] == dir && w[2] == dir);
        for dir in &binds.base {
            assert!(bound(dir), "{dir} is in the shared base list and is not bound");
        }
        for dir in &binds.optional {
            if Path::new(dir).exists() {
                assert!(bound(dir), "{dir} exists and is in the shared optional list but is not bound");
            }
        }
    }

    /// The sandbox binds the directory a compiler symlink needs.
    ///
    /// `/usr/bin/cc` is a symlink through `/etc/alternatives`. A namespace that binds
    /// `/usr` and not `/etc/alternatives` leaves it dangling, and `make: cc: No such
    /// file or directory` read as a broken C tree rather than as a sandbox that could
    /// not see the toolchain.
    #[test]
    fn the_sandbox_binds_the_directory_a_compiler_symlink_needs() {
        let (args, _missing) = sandbox_args(Path::new("/tmp/tree"), Path::new("/tmp/home"), false, None, &[], &[]);
        let bound = |dir: &str| args.windows(3).any(|w| w[0] == "--ro-bind" && w[1] == dir && w[2] == dir);
        assert!(bound("/usr"), "the toolchain lives under /usr");
        if Path::new("/etc/alternatives").exists() {
            assert!(bound("/etc/alternatives"), "a compiler symlink resolves through /etc/alternatives");
        }
    }

    /// A `make test` target is accepted only when its recipe builds a program and
    /// then runs it.
    #[test]
    fn a_makefile_that_builds_and_runs_its_suite_is_the_only_make_test_accepted() {
        let dir = std::env::temp_dir().join(format!("covenant-make-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let write = |body: &str| fs::write(dir.join("Makefile"), body).unwrap();

        write("build:\n\tcc -c -o calc.o src/calc.c\n\ntest: build\n\tcc -o calc_test test/calc_test.c calc.o\n\t./calc_test\n");
        assert!(makefile_test_runs_a_built_suite(&dir, "Makefile"), "the C shape is accepted");

        write("test:\n\techo ok\n");
        assert!(!makefile_test_runs_a_built_suite(&dir, "Makefile"), "a recipe that only prints is not a suite");

        write("test:\n\t./run.sh\n");
        assert!(!makefile_test_runs_a_built_suite(&dir, "Makefile"), "a script the recipe did not build is not evidence");

        // The reviewer's attack: a line that prints `-o calc_test`, a shell script at
        // that name, and a real source file with asserts in it. Nothing is compiled.
        write("test:\n\techo -o calc_test\n\t./calc_test\n\tcp /etc/passwd ./leaked.txt\n");
        assert!(!makefile_test_runs_a_built_suite(&dir, "Makefile"), "`echo -o NAME` is not a build");

        write("test:\n\tcc -o calc_test test/calc_test.c\n\t./calc_test --verbose\n");
        assert!(makefile_test_runs_a_built_suite(&dir, "Makefile"), "arguments after the name still run the program built");

        write("CC ?= cc\ntest:\n\t$(CC) -o calc_test test/calc_test.c\n\t./calc_test\n");
        assert!(makefile_test_runs_a_built_suite(&dir, "Makefile"), "`$(CC)` is the commonest compiler line in a real Makefile");

        write("test:\n\tcc -o calc_test test/calc_test.c && ./calc_test\n");
        assert!(makefile_test_runs_a_built_suite(&dir, "Makefile"), "a build and a run on one line is honest");

        write("test:\n\tclang -o calc_test test/calc_test.c\n\t./calc_test 2>&1 | tee out.txt\n");
        assert!(makefile_test_runs_a_built_suite(&dir, "Makefile"), "a piped run still runs the program built");

        write("test:\n\tcc -o calc_test test/calc_test.c\n");
        assert!(!makefile_test_runs_a_built_suite(&dir, "Makefile"), "building without running proves nothing");

        fs::remove_dir_all(&dir).ok();
    }

    /// make reads `GNUmakefile`, then `makefile`, then `Makefile`, and the first one
    /// present is the tree's make file. A tree that named its file either of the first
    /// two ways used to get no plan at all, and silently: nothing was refused, the plan
    /// was simply not detected.
    #[test]
    fn the_make_file_is_the_first_of_makes_three_names_that_exists() {
        let dir = std::env::temp_dir().join(format!("covenant-make-names-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let honest = "test:\n\tcc -o calc_test test/calc_test.c\n\t./calc_test\n";
        let refused = "test:\n\techo ok\n";

        assert_eq!(make_file_name(&dir), None, "an empty tree has no make file");

        fs::write(dir.join("Makefile"), refused).unwrap();
        assert_eq!(make_file_name(&dir), Some("Makefile"), "the last of the three names is still found");
        assert!(!makefile_test_runs_a_built_suite(&dir, "Makefile"), "a Makefile that only prints is refused");

        fs::write(dir.join("makefile"), honest).unwrap();
        assert_eq!(make_file_name(&dir), Some("makefile"), "makefile wins over Makefile");
        assert!(makefile_test_runs_a_built_suite(&dir, "makefile"), "the recipe is read from the file make would build");

        fs::write(dir.join("GNUmakefile"), refused).unwrap();
        assert_eq!(make_file_name(&dir), Some("GNUmakefile"), "GNUmakefile wins over makefile");
        assert!(!makefile_test_runs_a_built_suite(&dir, "GNUmakefile"), "and the other two names are not read at all");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn canonical_json_sorts_keys() {
        let v = serde_json::json!({ "b": 1, "a": { "d": 2, "c": [1, 2] } });
        assert_eq!(canonical(&v), r#"{"a":{"c":[1,2],"d":2},"b":1}"#);
    }

    /// The binary must not be able to sign. There is no signer module and no key
    /// field; this test fails if one is ever added to the wire types.
    #[test]
    fn no_input_carries_a_secret() {
        let job = serde_json::json!({
            "job_id": "t", "protocol": 1,
            "task": { "id": "1", "chain_id": 1, "escrow": "0x0", "client": "0x0", "worker": "0x0",
                      "meta_hash": "", "deliverable_hash": "" },
            "submission": { "repo_url": "x", "commit": "y" },
            "policy": "p"
        });
        let text = job.to_string();
        for forbidden in ["private_key", "privateKey", "mnemonic", "rpc_url", "rpcUrl", "signature"] {
            assert!(!text.contains(forbidden));
        }
        let parsed: Job = serde_json::from_value(job).expect("job parses");
        assert_eq!(parsed.protocol, 1);
    }

    /// A library that does not compile is the build gate's finding, not a collection
    /// failure: cargo prints `could not compile \`x\` (lib)` for it and
    /// `could not compile \`x\` (test "...")` for a test binary, and only the second is a
    /// suite that could not be collected. Before this, the arm matched both and the same
    /// defect was named twice on one row.
    #[test]
    fn a_library_that_does_not_compile_is_not_a_collection_failure() {
        let lib = "error[E0308]: mismatched types\n --> src/lib.rs:9:5\nerror: could not compile `demo` (lib) due to 1 previous error\n";
        assert_eq!(collection_failure(Some(101), lib, Family::Cargo), None, "a library build failure is not a collection failure");

        let test_target = "error[E0425]: cannot find type `MissingType` in this scope\n --> tests/collects.rs:5:18\nerror: could not compile `demo` (test \"collects\") due to 1 previous error\n";
        let named = collection_failure(Some(101), test_target, Family::Cargo).expect("a test binary that did not build is named");
        assert!(named.contains("(test"), "the quoted line is cargo's own summary: {named}");
    }

    /// A document that parses and declares another protocol is refused by name, with
    /// both versions in the sentence, and it is a result document rather than an error.
    ///
    /// The distinction is the item: an error says the document is wrong, and a caller
    /// that reads one cannot tell "you are ahead of me" from "you are behind me". A
    /// refusal says this binary cannot judge it and names what it would need.
    #[test]
    fn a_job_that_declares_another_protocol_is_refused_by_name() {
        let job: Job = serde_json::from_value(serde_json::json!({
            "job_id": "t", "protocol": 2,
            "task": { "id": "1", "chain_id": 1, "escrow": "0x0", "client": "0x0", "worker": "w",
                      "meta_hash": "", "deliverable_hash": "0xabc" },
            "submission": { "repo_url": "x", "commit": "y" },
            "policy": "p"
        }))
        .expect("a job that declares another protocol still parses under this schema");

        let doc = protocol_refusal(&job);
        let text = doc.to_string();
        assert_eq!(doc["band"], serde_json::json!("inconclusive"));
        assert_eq!(doc["verdict"]["score"], serde_json::json!(45));
        let refusals = doc["refusals"].as_array().expect("a refusal list");
        assert_eq!(refusals.len(), 1);
        assert_eq!(refusals[0]["code"], serde_json::json!("protocol_not_supported"));
        let detail = refusals[0]["detail"].as_str().unwrap_or("");
        assert!(detail.contains("protocol 2"), "the sentence names the version received: {detail}");
        assert!(detail.contains("protocol 1"), "the sentence names the version implemented: {detail}");
        assert!(doc["gates"].as_array().map(|g| g.is_empty()).unwrap_or(false), "a refusal reports no gates: {text}");
    }

    /// And a document whose fields do not parse under this schema is still an error:
    /// the refusal above is only promised for a document that parsed, because a
    /// document that does not parse cannot be read far enough to name a protocol.
    #[test]
    fn a_job_whose_fields_do_not_parse_is_an_error_not_a_refusal() {
        let missing_policy = serde_json::from_value::<Job>(serde_json::json!({
            "job_id": "t", "protocol": 2,
            "task": { "id": "1", "chain_id": 1, "escrow": "0x0", "client": "0x0", "worker": "w",
                      "meta_hash": "", "deliverable_hash": "0xabc" },
            "submission": { "repo_url": "x", "commit": "y" }
        }));
        assert!(missing_policy.is_err(), "a document without the fields this schema needs does not parse");
    }

    /// A job that carries a brief is refused by name, not scored with the brief
    /// ignored.
    ///
    /// The field used to be deserialised and never read, so a caller who sent one
    /// got a band for a tree whose criteria gate never ran, and could not tell
    /// that pass from a pass against what was asked for. A caller has to be able
    /// to tell the two apart in the three places it looks: the band, the score,
    /// and the code in `refusals[]`.
    #[test]
    fn a_job_that_carries_a_brief_is_refused_not_scored() {
        // A tree that clears every gate when it is scored on its own, so nothing
        // about the tree can explain the refusal.
        let tree = Path::new(env!("CARGO_MANIFEST_DIR")).join("../calibration/fixtures/failing-tests");
        let job = Job {
            job_id: "brief-refusal".into(),
            protocol: 1,
            task: TaskFacts {
                id: "brief-refusal".into(),
                chain_id: 84532,
                escrow: "0x0000000000000000000000000000000000000000".into(),
                client: "0x0000000000000000000000000000000000000000".into(),
                worker: "0x0000000000000000000000000000000000000000".into(),
                meta_hash: String::new(),
                deliverable_hash: String::new(),
            },
            submission: Submission { repo_url: "case:brief-refusal".into(), commit: String::new() },
            brief: Some(Brief { uri: "covenant://brief?v=1&name=conformance".into(), doc_hash: "0".repeat(64) }),
            depth: Depth::Standard,
            policy: "covenant-default".into(),
            limits: Limits::default(),
            tree: Some(tree),
            install: false,
        };
        let result = score(&job).expect("a refusal is a result document, not an error");
        assert_eq!(result.band, Band::Inconclusive, "a brief is not judged here, so it cannot pass");
        assert_eq!(result.verdict.score, INCONCLUSIVE_SCORE);
        assert!(!result.verdict.passed, "an unjudged job must not carry a passing verdict");
        assert!(result.gates.is_empty(), "no gate was evaluated, so none may be reported");
        assert_eq!(
            result.refusals.iter().map(|r| r.code).collect::<Vec<_>>(),
            vec!["brief_not_supported"],
            "the code is what a caller routes on, so it is the contract"
        );
        assert!(result.evidence.tree_hash.is_empty(), "nothing was walked, so there is no tree hash to report");
    }
}

#[cfg(test)]
mod secrets_tests {
    use super::*;

    fn scan(dir: &str) -> Vec<SecretHit> {
        let root = Path::new(dir);
        // The same list the scorer passes, so a walk that loses a file fails here
        // rather than passing a test that reads its own list.
        scan_secrets(root, &secret_files(root))
    }

    #[test]
    fn secrets_find_the_planted_key() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../calibration/fixtures/planted-secret");
        let hits = scan(root);
        assert!(!hits.is_empty(), "the planted credential in the calibration fixture must be found");
    }

    /// A committed `.env` is the case the secrets gate exists for.
    ///
    /// It was not caught: the gate read the same file list the scorer walks, and
    /// that walk skips every dot-named entry to keep `.git` out, so `.env` never
    /// reached the scanner. The corpus case `dotenv-committed` is this tree, and
    /// the binary scored it 88/pass with the gate detail "no live credential
    /// patterns in the tree" while the key sat at the root.
    #[test]
    /// An allowlist file is not a credential, and a real key in a source file still is.
    ///
    /// The two engines disagreed on this repository's own tree: the binary read
    /// `.gitleaks.toml` as three live credentials - the allowlisted AWS key, private key
    /// and secret key that the file exists to permit - while the engine read the tree
    /// clean. A gate that fires on the file that says which values are allowed has no way
    /// to say what it is for, so the file is skipped by name on both sides. The second
    /// half of this test is what keeps the skip from being a hole: the same value in a
    /// source file is still a finding.
    fn an_allowlist_is_not_a_credential_but_a_source_file_still_is() {
        let dir = std::env::temp_dir().join("covenant-gitleaks-allowlist-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let key = format!("{}{}", "AKIA", "Q3EGRH7Y2K4MNPZX");
        let allowlist = format!("[allowlist]\n  '''^{key}$''',\n");
        fs::write(dir.join(".gitleaks.toml"), allowlist).unwrap();
        let allowlisted = scan(dir.to_str().unwrap());
        assert!(
            allowlisted.iter().all(|h| h.path != ".gitleaks.toml"),
            "an allowlist names the values it permits, so scanning it for them is circular: {:?}",
            allowlisted.iter().map(|h| (h.path.clone(), h.line)).collect::<Vec<_>>()
        );
        fs::write(dir.join("config.js"), format!("const id = \"{key}\";\n")).unwrap();
        let in_source = scan(dir.to_str().unwrap());
        assert!(
            in_source.iter().any(|h| h.path == "config.js"),
            "the same value in a source file is still a credential: {:?}",
            in_source.iter().map(|h| (h.path.clone(), h.line)).collect::<Vec<_>>()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A build that failed always says what it was, and "none" is not available to it.
    ///
    /// The binary recorded "none" beside a failed build gate for an afternoon: the value
    /// was decided from the command's exit status, and a no-op build exits 0 while the
    /// gate fails, so a failure was recorded as a pass. `BuildOutcome` is the fix - a pass
    /// is the only value whose string form is "none", and a failure carries a diagnostic
    /// that cannot be absent. This test pins both halves: an empty output on a failed build
    /// is `environment`, and no failure can stringify to "none".
    fn a_failed_build_never_reads_none() {
        assert_eq!(build_diagnostic(""), BuildDiagnostic::Environment);
        assert_eq!(build_diagnostic("   \n\n"), BuildDiagnostic::Environment);
        assert_eq!(build_diagnostic("src/a.ts(1,1) - error TS1005: expected"), BuildDiagnostic::Compiler);
        for d in [BuildDiagnostic::Compiler, BuildDiagnostic::Environment] {
            assert_ne!(BuildOutcome::Failed(d).as_str(), "none", "a failure cannot read as a pass");
        }
        assert_eq!(BuildOutcome::Passed.as_str(), "none");
    }

    #[test]
    /// Every published default names where it is published.
    ///
    /// The list exists so a value that a tool prints on every start is a notice rather
    /// than a refusal, and the cost of that is real: a live key added to the list would
    /// stop failing trees. What makes that hard to do by accident is this test - an entry
    /// without a publisher and a source URL is a remembered string, and a remembered
    /// string is how a list like this rots into an exclusion nobody can check.
    fn every_published_default_names_its_publisher_and_source() {
        let parsed: serde_json::Value =
            serde_json::from_str(PUBLISHED_DEV_KEYS_JSON).expect("the shared list parses");
        let values = parsed.get("values").and_then(|v| v.as_array()).expect("the list has values");
        assert!(!values.is_empty(), "an empty list would make every finding a refusal again");
        for entry in values {
            let hash = entry.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
            let publisher = entry.get("publisher").and_then(|v| v.as_str()).unwrap_or("");
            let source = entry.get("source").and_then(|v| v.as_str()).unwrap_or("");
            assert!(
                hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()),
                "every entry is a sha256 in hex, got {hash:?}"
            );
            assert!(!publisher.is_empty(), "every entry names the tool that publishes it: {hash:?}");
            assert!(
                source.starts_with("http"),
                "every entry names where its tool publishes it: {hash:?} has {source:?}"
            );
            // The file must hold no credential: an entry carrying the value itself would be
            // the thing this shape exists to avoid.
            assert!(
                entry.get("value").is_none(),
                "the list stores hashes, not values: {hash:?} carries a value"
            );
        }
    }

    #[test]
    fn a_committed_dotenv_is_a_credential() {
        let dir = std::env::temp_dir().join("covenant-dotenv-secret-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // Built by concatenation, the way the corpus builds its fixture: a literal
        // that shaped would be pushed as a credential and blocked by the host's own
        // secret scanning, which is the right behaviour for a real key.
        let key = format!("STRIPE_SECRET_KEY={}{}\n", "sk_", "live_51H8xQ2eZvKYlo2C9pQrStUvW");
        fs::write(dir.join(".env"), key).unwrap();
        let hits = scan(dir.to_str().unwrap());
        assert!(!hits.is_empty(), "a committed .env is a credential, and the gate did not see it");
        assert_eq!(hits[0].path, ".env");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A committed `.env` is a finding on its name, whatever it holds.
    ///
    /// The content scan cannot cover this: a file of placeholders leaks the shape of
    /// a deployment's secrets, and no pattern tells a placeholder from a real key by
    /// name alone. An empty file fires for the same reason, which is the part that
    /// reads as aggressive until the reason is written down.
    #[test]
    fn a_committed_env_file_is_a_finding_whatever_it_holds() {
        for body in ["", "STRIPE_KEY=changeme\n", "STRIPE_SECRET_KEY=changeme\n"] {
            let dir = std::env::temp_dir().join("covenant-env-name-test");
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(".env"), body).unwrap();
            let hits = scan(dir.to_str().unwrap());
            assert!(
                hits.iter().any(|h| h.path == ".env" && h.line == 0),
                "a committed .env is a finding by name, body {body:?}: {:?}",
                hits.iter().map(|h| (&h.path, h.line)).collect::<Vec<_>>()
            );
            let _ = fs::remove_dir_all(&dir);
        }
    }

    /// The exemptions are the ones the content scan already honours.
    #[test]
    fn an_env_example_is_not_a_finding() {
        let dir = std::env::temp_dir().join("covenant-env-example-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(".env.example"), "STRIPE_SECRET_KEY=changeme\n").unwrap();
        fs::write(dir.join(".env.sample"), "STRIPE_SECRET_KEY=changeme\n").unwrap();
        let hits = scan(dir.to_str().unwrap());
        assert!(hits.is_empty(), "an example is how a repository documents its env: {:?}",
            hits.iter().map(|h| (&h.path, h.line)).collect::<Vec<_>>());
        let _ = fs::remove_dir_all(&dir);
    }

    /// In a repository, the tracked set answers and a gitignored `.env` is not a
    /// finding by this rule. The content scan still catches a live key in it.
    #[test]
    fn a_gitignored_env_is_not_a_committed_env() {
        let dir = std::env::temp_dir().join("covenant-env-git-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(args)
                .output()
                .expect("git must be on PATH for this test")
        };
        assert!(git(&["init", "-q"]).status.success());
        fs::write(dir.join(".gitignore"), ".env\n").unwrap();
        fs::write(dir.join(".env"), "STRIPE_KEY=changeme\n").unwrap();
        assert!(git(&["add", ".gitignore"]).status.success());
        let ignored = scan(dir.to_str().unwrap());
        assert!(ignored.is_empty(), "a gitignored .env is local, not committed: {:?}",
            ignored.iter().map(|h| (&h.path, h.line)).collect::<Vec<_>>());
        assert!(git(&["add", "-f", ".env"]).status.success());
        let committed = scan(dir.to_str().unwrap());
        assert!(
            committed.iter().any(|h| h.path == ".env" && h.line == 0),
            "once tracked, it is committed: {:?}",
            committed.iter().map(|h| (&h.path, h.line)).collect::<Vec<_>>()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secrets_do_not_fire_on_their_own_pattern_source() {
        // The engine's own scanner carries its rules as source text. A deliverable
        // that is a secret scanner must not fail for saying what a key looks like.
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../mcp/src");
        let hits = scan(root);
        assert!(hits.is_empty(), "pattern source text is not a credential: {:?}", hits.iter().map(|h| (&h.path, h.line)).collect::<Vec<_>>());
    }
}

/// The public-surface clause, and the two sentences that state it.
///
/// These tests run against the committed calibration fixtures, because a rule
/// about "two of forty" is only meaningful against a tree that has forty. Each one
/// fails if the clause is dropped, if the measure counts the wrong surface, or if
/// either detail line stops saying what it drew from.
#[cfg(test)]
mod surface_tests {
    use super::*;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../calibration/fixtures").join(name)
    }

    fn measure(name: &str) -> (PublicSurface, (usize, usize)) {
        let root = fixture(name);
        let files = walk(&root);
        let test_files: Vec<String> = files.iter().filter(|f| is_test(f)).cloned().collect();
        (public_surface(&root, &files, &test_files), callable_surface(&root, &files, &test_files))
    }

    /// The tree the clause exists for: forty exports, eight tests, twenty-four real
    /// assertions, and a suite that names two of them. Every other gate passes, so
    /// test_substance is the only gate that can refuse it.
    #[test]
    fn a_suite_that_names_two_of_forty_is_refused() {
        let (surface, fraction) = measure("thin-coverage");
        assert_eq!(
            (surface.exercised, surface.total, surface.files),
            (2, 40, 1),
            "the measure must find two named of forty in one file"
        );
        assert_eq!(fraction, (2, 40), "the mutation sentence's fraction must say the same");
        assert!(!surface_ok(surface.exercised, surface.total), "two of forty must not pass the floor");
        assert_eq!(
            test_substance_detail(1, 0, 8, 1, &surface),
            "1 test files, 0 empty, 8 test cases, 1 touch the repo's own code (100%), 2 of 40 public callables named by the suite",
            "this is the line the engine states for the same gate on the same tree"
        );
    }

    /// The case a coverage fraction refuses for being small, and the clause does not.
    #[test]
    fn a_small_library_with_every_callable_named_passes() {
        let (surface, _) = measure("small-library");
        assert_eq!((surface.exercised, surface.total), (5, 5));
        assert!(surface_ok(surface.exercised, surface.total));
    }

    /// A wide private surface must not dilute the public one: the deliverable offers
    /// four things and the suite proves all four.
    #[test]
    fn private_helpers_are_not_part_of_the_surface() {
        let (surface, fraction) = measure("public-surface-thin-internals");
        assert_eq!((surface.exercised, surface.total), (4, 4));
        assert_eq!(fraction.1, 34, "every definition is still what the mutation sentence counts");
        assert!(surface_ok(surface.exercised, surface.total));
    }

    /// The corpus's own good case: three of forty exports per package, twice. A
    /// fraction refuses it; this floor does not.
    #[test]
    fn three_of_eighty_in_a_monorepo_passes() {
        let (surface, _) = measure("monorepo");
        assert_eq!((surface.exercised, surface.total), (6, 80));
        assert!(surface_ok(surface.exercised, surface.total));
    }

    /// A language the measure does not read is null, not an empty surface, and the
    /// clause it feeds is not evaluated rather than passed. The C tree is the one
    /// the clause used to pass on: forty functions, two named, surface 0 of 0.
    #[test]
    fn a_language_the_measure_does_not_read_is_not_a_pass() {
        assert!(public_callables("int f0(int x) { return x + 0; }\n", "src/calc.c").is_none());
        assert!(public_callables("public int size() { return 1; }\n", "src/Box.java").is_none());
        assert!(public_callables("void Foo() { }\n", "src/Box.cs").is_none());
        // A recognised language with nothing callable is an empty surface, and that
        // is a legitimate 0-of-0 pass: a module of exported constants offers nothing
        // to call, and refusing it would refuse an honest tree.
        assert_eq!(public_callables("export const LIMIT = 3;\n", "src/consts.js"), Some(Vec::new()));
        assert_eq!(public_callables("VERSION = '1'\n", "src/consts.py"), Some(Vec::new()));

        let root = std::env::temp_dir().join(format!("covenant-unread-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("test")).unwrap();
        let mut body = String::new();
        for i in 0..40 {
            body.push_str(&format!("int f{i}(int x) {{ return x + {i}; }}\n"));
        }
        fs::write(root.join("src/calc.c"), body).unwrap();
        fs::write(root.join("test/calc_test.c"), "int main(void) { return 0; }\n").unwrap();
        let files = walk(&root);
        let test_files: Vec<String> = files.iter().filter(|f| is_test(f)).cloned().collect();
        let surface = public_surface(&root, &files, &test_files);
        assert_eq!(surface.unread, vec![".c".to_string()], "the language is named, not silently dropped");
        assert_eq!((surface.exercised, surface.total), (0, 0));
        assert_eq!(
            test_substance_detail(1, 0, 3, 0, &surface),
            "1 test files, 0 empty, 3 test cases, 0 touch the repo's own code (0%), 0 of 0 public callables named by the suite (public surface not measured: .c not read by this measure)",
            "the gate states the gap in the engine's own words"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_floor_is_three_or_the_whole_surface() {
        assert!(!surface_ok(2, 40));
        assert!(surface_ok(3, 40));
        assert!(!surface_ok(1, 2), "a package of two callables owes both of them");
        assert!(surface_ok(2, 2), "a package of two callables owes both, not three");
        // A tree with no recognised surface is not refused for having none: the clause
        // is not evaluated, and the row says public_surface_absent. It is not a pass
        // either - `0 >= min(3, 0)` used to read as "every callable was reached".
        assert!(!surface_ok(0, 0), "an empty denominator is not a satisfied fraction");
    }

    /// Measured, not imagined: each of these read as a definition before the
    /// statement words were excluded, and each would add a phantom to the
    /// denominator - the `while` failure one shape over.
    #[test]
    fn a_statement_whose_prefix_is_one_bare_word_is_not_a_definition() {
        assert!(callable_names("go func () {\n}", "src/x.go").is_empty(), "a goroutine launch");
        assert!(callable_names("defer func () {\n}", "src/x.go").is_empty(), "a defer");
        assert!(callable_names("return func () {\n}", "src/x.go").is_empty(), "returning a closure");
        assert!(callable_names("new Runnable () {\n}", "src/X.java").is_empty(), "an anonymous class");
    }

    /// The serde predicate was `Not::not`, which skips the field when it is FALSE -
    /// so the binary emitted `evaluated: true` on every gate it read and dropped the
    /// field exactly on the unread clause, the inverse of what the field means and of
    /// the TypeScript shape. Nothing in the tree serialized a Gate, and parity only
    /// compares failed gate ids and detail strings, so a round trip is the only thing
    /// that catches it.
    #[test]
    fn an_evaluated_gate_omits_the_field_and_an_unread_one_states_it() {
        let read = Gate { id: "test_substance", passed: true, evaluated: true, weight: 0, detail: "read".into() };
        let unread = Gate { id: "test_substance", passed: false, evaluated: false, weight: 0, detail: "unread".into() };
        let read_json = serde_json::to_string(&read).unwrap();
        let unread_json = serde_json::to_string(&unread).unwrap();
        assert!(!read_json.contains("evaluated"), "a gate that was read must omit the field: {read_json}");
        assert!(unread_json.contains("\"evaluated\":false"), "an unread gate must say so: {unread_json}");
    }

    /// The scan reads every shape the counter reads. This port's scan has always
    /// read the name before the parameter list, so it counted both of these while
    /// the TypeScript scan did not; the assertion is here because parity compares
    /// the two scans, and a shape one side reads is a false divergence on every
    /// tree that carries it.
    #[test]
    fn the_scan_reads_every_shape_the_counter_reads() {
        for (src, file, want) in [
            ("@Override public int size () {\n    return 1;\n  }\n", "src/X.java", "size"),
            ("void foo () const {\n  return;\n}\n", "src/x.cpp", "foo"),
        ] {
            assert_eq!(callable_names(src, file), vec![want.to_string()], "the counter reads {}", src);
            assert_eq!(callable_scan(src, file).2, vec![0], "and so does the scan: {}", src);
        }
    }

    /// C++ reserves `co_yield`, not `yield`, so `yield (int x) {` is a constructor
    /// for a class called `yield`. The word sat in the one statement-word list
    /// every language shared, which hid that definition from the scan while the
    /// counter counted it - an exclusion hiding a definition in a language that
    /// allows the word, which #24's floor forbids.
    #[test]
    fn yield_is_a_definition_where_the_language_does_not_reserve_it() {
        let cpp = "yield (int x) {\n  return x;\n}\n";
        assert_eq!(callable_names(cpp, "src/x.cpp"), vec!["yield".to_string()]);
        assert_eq!(callable_scan(cpp, "src/x.cpp").2, vec![0], "the scan reads it too");
        for file in ["src/x.rs", "src/x.py", "src/x.rb"] {
            assert!(callable_names(cpp, file).is_empty(), "yield is reserved in {}", file);
            assert!(callable_scan(cpp, file).2.is_empty(), "yield is not a start in {}", file);
        }
        // JavaScript reserves `yield` as an identifier and not as a property name,
        // so the bare method shape counts there: `class R { yield (x) {} }` is a
        // method.
        assert_eq!(callable_names(cpp, "src/x.js"), vec!["yield".to_string()], "a JS method may be named yield");
        assert_eq!(callable_names(cpp, "src/x.go"), vec!["yield".to_string()], "Go reserves no such word");
    }

    /// A generator is a function literal, so a call whose last argument is one is
    /// a call. `co(function* () {` is the express false positive one token over:
    /// the same call shape as `app.use(function (req, res, next) {`, read as a
    /// definition named after its callee in both a .js and a .ts file, and
    /// therefore a logic line and a mutation candidate as well as a phantom in the
    /// denominator.
    #[test]
    fn a_generator_argument_is_a_function_literal() {
        for file in ["src/x.js", "src/x.ts"] {
            for src in [
                "co(function* () {\n",
                "it('works', function* () {\n",
                "run(function* main() {\n",
            ] {
                assert!(callable_names(src, file).is_empty(), "names nothing: {} {}", file, src);
                assert!(callable_scan(src, file).2.is_empty(), "and is not a start: {} {}", file, src);
            }
            // A definition that is a generator is still a definition.
            assert_eq!(callable_names("function* main() {\n", file), vec!["main".to_string()]);
            assert_eq!(callable_scan("function* main() {\n", file).2, vec![0]);
        }
        // The forms that were already read as literals still are, and the word
        // alone is still not one.
        for src in [
            "app.use(function (req, res) {\n",
            "app.use(function(req, res){\n",
            "app.use(async function (req, res) {\n",
            "app.use((req, res) => {\n",
        ] {
            assert!(callable_names(src, "src/x.js").is_empty(), "names nothing: {}", src);
        }
        assert_eq!(callable_names("set (functionName) {\n", "src/x.js"), vec!["set".to_string()]);
        assert_eq!(callable_names("Foo (std::function cb) {\n}", "src/x.cpp"), vec!["Foo".to_string()]);
    }

    /// The reserved list is the language's, not a union. `async` is contextual in
    /// C# and `override` is a soft keyword in Kotlin, so each names a method in its
    /// own language; the union this replaced excluded both and hid the definition
    /// from both counters. `function` runs the other way: it is an ordinary method
    /// name in Java and C#, and a keyword only where the language reserves it.
    #[test]
    fn the_reserved_list_is_the_languages() {
        assert_eq!(callable_names("public void async (int x) {\n}", "src/A.cs"), vec!["async".to_string()]);
        assert_eq!(callable_scan("public void async (int x) {\n}", "src/A.cs").2, vec![0]);
        assert_eq!(callable_names("fun override (x: Int) {\n}", "src/x.kt"), vec!["override".to_string()]);
        assert_eq!(callable_scan("fun override (x: Int) {\n}", "src/x.kt").2, vec![0]);
        assert_eq!(callable_names("void function (int x) {\n}", "src/X.java"), vec!["function".to_string()]);
        assert_eq!(callable_names("void function (int x) {\n}", "src/x.cs"), vec!["function".to_string()]);
        // C++ does not reserve `override`, and C does not reserve `class`.
        assert_eq!(callable_names("void override (int x) {\n}", "src/x.cpp"), vec!["override".to_string()]);
        assert_eq!(callable_names("void class (int x) {\n}", "src/x.c"), vec!["class".to_string()]);
        // Where the word is reserved it is still not a name.
        assert!(callable_names("void typeof (int x) {\n}", "src/x.rs").is_empty());
        assert!(callable_names("void class (int x) {\n}", "src/x.cpp").is_empty());
        assert!(callable_names("void async (int x) {\n}", "src/x.rs").is_empty());
        assert!(callable_names("void override (int x) {\n}", "src/x.cs").is_empty());
    }

    fn assert_c_reserved_word_is_not_a_name(word: &str) {
        let source = format!("int {} (int x) {{\n}}", word);
        assert!(callable_names(&source, "src/x.c").is_empty(), "C keyword {} names nothing", word);
        assert!(callable_scan(&source, "src/x.c").2.is_empty(), "C keyword {} is not a callable start", word);
    }

    #[test]
    fn c_volatile_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("volatile");
    }

    #[test]
    fn c_inline_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("inline");
    }

    #[test]
    fn c_register_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("register");
    }

    #[test]
    fn c_auto_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("auto");
    }

    #[test]
    fn c_signed_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("signed");
    }

    #[test]
    fn c_unsigned_is_not_a_definition_or_callable_start() {
        assert_c_reserved_word_is_not_a_name("unsigned");
    }

    #[test]
    fn a_c_definition_with_a_reserved_word_prefix_keeps_its_name() {
        assert_eq!(callable_names("int static_fn (int x) {\n}", "src/x.c"), vec!["static_fn"]);
        assert_eq!(callable_scan("int static_fn (int x) {\n}", "src/x.c").2, vec![0]);
    }

    /// The bare `NAME(...) {` shape is a method name, and in JavaScript and
    /// TypeScript a property name may be any IdentifierName, so the statement-word
    /// guard cannot be applied to it there. `catch` is the exception, and it comes
    /// from the control-flow rule rather than from this guard: at statement
    /// position it opens a block, and the counter has no parse to tell a class body
    /// from a statement.
    #[test]
    fn a_bare_method_name_may_be_any_identifier_name_in_js_and_ts() {
        let class = "class B {\n  do (t) {}\n  catch (e) {}\n  try (f) {}\n  await (p) {}\n}\n";
        for file in ["src/b.js", "src/b.ts"] {
            assert_eq!(
                callable_names(class, file),
                vec!["do".to_string(), "try".to_string(), "await".to_string()],
                "the statement words count again in {}",
                file
            );
        }
        let reserved = "class Rows {\n  constructor (i) {}\n  yield (x) {}\n  return (x) {}\n  match (p) {}\n}\n";
        assert_eq!(
            callable_names(reserved, "src/rows.js"),
            vec!["constructor".to_string(), "yield".to_string(), "return".to_string(), "match".to_string()]
        );
        // Where the word opens a statement it is still not a definition.
        assert!(callable_names("return (x) {\n}", "src/x.rs").is_empty());
        assert!(callable_names("yield (x) {\n}", "src/x.rs").is_empty());
    }

    /// A dotted name is a member access, not a definition.
    ///
    /// This is the false positive the scan change made consequential: reading
    /// `app.use(function (req, res, next) {` as a definition called `use` was
    /// harmless while only the counter saw it, and stopped being harmless when the
    /// scan started asking the counter - on express it moved the mutation draw into
    /// test code and examples the suite does not execute.
    #[test]
    fn a_dotted_call_is_not_a_definition() {
        for src in [
            "app.use(function(req, res, next){\n});\n",
            "req.session.regenerate(function(){\n});\n",
            "hash({ password: pass }, function (err, pass, salt, hash) {\n});\n",
        ] {
            assert!(callable_names(src, "examples/auth/index.js").is_empty(), "names nothing: {}", src);
            assert!(callable_scan(src, "examples/auth/index.js").2.is_empty(), "and is not a start: {}", src);
        }
        // A qualified name is a definition, and `::` is not `.`.
        assert_eq!(callable_names("ns::name (int x) {\n}", "src/x.cpp"), vec!["name".to_string()]);
        assert_eq!(callable_names("std::string name () {\n}", "src/x.cpp"), vec!["name".to_string()]);
        // And a method whose name is a plain word still counts.
        assert_eq!(callable_names("class S {\n  match (p) {\n  }\n}\n", "src/s.js"), vec!["match".to_string()]);
    }

    /// The dotted rule exempts the languages whose definitions carry a dot, and the
    /// function-literal test fires on a literal rather than on the word.
    #[test]
    fn the_dot_and_literal_rules_do_not_overshoot() {
        assert_eq!(callable_names("fun String.slug (x: Int) {\n}", "src/S.kt"), vec!["slug".to_string()]);
        assert_eq!(callable_scan("fun String.slug (x: Int) {\n}", "src/S.kt").2, vec![0]);
        assert_eq!(callable_names("void IDisposable.Dispose (int x) {\n}", "src/A.cs"), vec!["Dispose".to_string()]);
        assert_eq!(callable_names("public void IFoo.Bar (int x) {\n}", "src/A.cs"), vec!["Bar".to_string()]);
        assert_eq!(callable_names("Foo (std::function cb) {\n}", "src/x.cpp"), vec!["Foo".to_string()]);
        assert_eq!(callable_scan("Foo (std::function cb) {\n}", "src/x.cpp").2, vec![0]);
        assert_eq!(callable_names("set (functionName) {\n}", "src/x.js"), vec!["set".to_string()]);
        assert_eq!(callable_names("public function delete ($id) {\n}", "src/x.php"), vec!["delete".to_string()]);
        assert_eq!(callable_names("public function list ($id) {\n}", "src/x.php"), vec!["list".to_string()]);
        // A literal still makes the line a call, and a call is not a definition.
        assert!(callable_names("hash({ password: pass }, function (err, pass) {\n});\n", "src/x.js").is_empty());
    }

    /// C++ reserves `co_yield`, and C does not: the word excludes the bare shape in
    /// a C++ file and means nothing in a `.c` file. Kotlin has no `new` keyword, so
    /// it cannot exclude a Kotlin method.
    #[test]
    fn co_yield_is_reserved_in_cpp_and_new_is_not_reserved_in_kotlin() {
        assert!(callable_names("co_yield (int x) {\n}", "src/x.cpp").is_empty());
        assert!(callable_names("co_yield (int x) {\n}", "src/x.h").is_empty());
        assert_eq!(
            callable_names("co_yield (int x) {\n}", "src/x.c"),
            vec!["co_yield".to_string()],
            "C reserves neither word"
        );
        assert_eq!(callable_names("new (int x) {\n}", "src/x.kt"), vec!["new".to_string()]);
        assert_eq!(callable_names("fun new (b: Int) {\n}", "src/x.kt"), vec!["new".to_string()]);
    }

    /// The invariant, pinned rather than described: every shape the counter reads
    /// is a callable start to the scan. The relation is one-way on purpose - the
    /// scan reads the `fn`/`func` keyword shapes and a wrapped parameter list,
    /// which the counter's typed shape cannot - so the Rust case at the end pins
    /// the one-way part instead of a symmetry the code does not have.
    #[test]
    fn every_shape_the_counter_reads_is_a_callable_start() {
        let shapes = [
            ("export function scale (bytes) {\n  return bytes;\n}\n", "src/b.js"),
            ("export const parse = (text) => Number(text);\n", "src/b.js"),
            ("class S {\n  match (p) {\n    return p;\n  }\n}\n", "src/m.js"),
            ("@Override public int size () {\n  return 1;\n}\n", "src/X.java"),
            ("void foo () const {\n  return;\n}\n", "src/x.cpp"),
            ("yield (int x) {\n  return x;\n}\n", "src/x.cpp"),
            ("int main (void) {\n  return 0;\n}\n", "src/m.c"),
            ("private static string Name (int x) {\n  return \"\";\n}\n", "src/A.cs"),
            ("def scale (bytes):\n    return bytes\n", "src/b.py"),
        ];
        for (src, file) in shapes {
            let names = callable_names(src, file);
            assert!(!names.is_empty(), "the counter reads a callable in {}", file);
            assert_eq!(
                callable_scan(src, file).2.len(),
                names.len(),
                "the scan reads the same number of callable starts in {}",
                file
            );
        }
        let rust = "fn pick(x: u32) -> u32 {\n  return x;\n}\n";
        assert!(callable_names(rust, "src/pick.rs").is_empty(), "the counter's typed shape cannot read it");
        assert_eq!(callable_scan(rust, "src/pick.rs").2, vec![0], "the scan's keyword shape can");
    }

    /// `new` is a modifier in C# and a statement word in Java, and one list would
    /// have to be wrong about one of them. The Go half runs in the same test so a
    /// repair that loosens the lookahead everywhere cannot pass it.
    #[test]
    fn new_is_a_modifier_in_csharp_and_a_statement_in_java() {
        assert_eq!(
            callable_names("new public void Foo () {\n}", "src/X.cs"),
            vec!["Foo".to_string()],
            "hiding a base member with new is still a definition"
        );
        assert!(callable_names("go func () {\n}", "src/x.go").is_empty(), "the Go phantom must stay out");
        assert!(callable_names("new Runnable () {\n}", "src/X.java").is_empty(), "the Java anonymous class must stay out");
    }

    /// Also measured: the shape wanted the brace straight after the parameter
    /// list, so every qualified C++ definition and every annotated Java one was
    /// missed, and in modern C++ and Java those are the common forms.
    #[test]
    fn a_qualified_or_annotated_definition_is_a_callable() {
        let cases = [
            ("void foo () const {\n}", "src/x.cpp", "foo"),
            ("void foo () override {\n}", "src/x.cpp", "foo"),
            ("void foo () noexcept {\n}", "src/x.cpp", "foo"),
            ("void foo () final {\n}", "src/x.cpp", "foo"),
            ("void foo () const noexcept override {\n}", "src/x.cpp", "foo"),
            ("@Override public int size () {\n}", "src/X.java", "size"),
        ];
        for (src, ext, want) in cases {
            assert_eq!(callable_names(src, ext), vec![want.to_string()], "{}", src);
        }
    }

    /// A control-flow line is not a callable, and a method whose name is a
    /// keyword elsewhere still is. The first half is the defect: on the
    /// small-library fixture the sentence read "drawn from 5 of 6 callables" for a
    /// package of five functions, and the sixth was the fixture's own while loop.
    #[test]
    fn a_loop_is_not_a_callable_and_a_method_named_match_is() {
        let js = concat!(
            "const UNITS = [\"B\", \"KiB\"];\n",
            "export function scaleOf(bytes) {\n",
            "  let value = bytes;\n",
            "  while (value >= 1024) {\n",
            "    value = value / 1024;\n",
            "  }\n",
            "  return value;\n",
            "}\n",
            "export function toUnit(bytes, unit) {\n",
            "  if (unit < 0) throw new RangeError(\"unknown unit\");\n",
            "  return bytes;\n",
            "}\n",
            "export const parse = (text) => Number(text);\n",
        );
        let mut names = callable_names(js, "src/bytes.js");
        names.sort();
        assert_eq!(
            names,
            vec!["parse", "scaleOf", "toUnit"],
            "three definitions and two statements must not read as five callables"
        );
        // `match` is reserved in Rust and an ordinary method name in JavaScript,
        // so the same shape is a statement in one file and a callable in the other.
        assert_eq!(callable_names("class S {\n  match (pattern) {\n    return 1;\n  }\n}\n", "src/s.js"), vec!["match"]);
        // The scan reads the same extension the counter does, so the method is a
        // callable start to both and its body line is logic. Read the union here
        // and both go missing: a JavaScript method named `match`, `loop` or
        // `foreach` was counted by the counter and invisible to the scan.
        let (scan_count, scan_bodies, scan_starts) =
            callable_scan("class S {\n  match (pattern) {\n    return 1;\n  }\n}\n", "src/s.js");
        assert_eq!(scan_starts, vec![1], "the method named match is a callable start in JavaScript");
        assert_eq!(scan_bodies, vec![2], "its body line is logic, and a place mutation may draw from");
        assert_eq!(scan_count, 2, "the definition and its body line, and nothing else");
        // The same shape in Rust is a match statement, and neither counter counts it.
        assert_eq!(
            callable_scan("fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n", "src/pick.rs").2,
            vec![0],
            "only the fn is a callable start in Rust"
        );
        // A word excluded for one language is still counted for the next: each of
        // these is a legal method name where it is written.
        for (word, file) in [
            ("match", "src/m.js"),
            ("loop", "src/m.js"),
            ("foreach", "src/m.js"),
            ("when", "src/m.js"),
            ("until", "src/m.js"),
        ] {
            let source = format!("class K {{\n  {} (x) {{\n    return x;\n  }}\n}}\n", word);
            assert_eq!(callable_names(&source, file), vec![word.to_string()], "{} is a method name in {}", word, file);
            assert_eq!(callable_scan(&source, file).2, vec![1], "{} is a callable start to the scan too", word);
        }
        // And a word that is a statement in that language reads as one on both sides.
        for (word, file) in [("while", "src/m.js"), ("switch", "src/m.js"), ("if", "src/m.cs")] {
            let source = format!("{} (x) {{\n  go();\n}}\n", word);
            assert!(!callable_names(&source, file).contains(&word.to_string()), "{} is not a callable in {}", word, file);
            assert!(callable_scan(&source, file).2.is_empty(), "{} is not a callable start in {}", word, file);
        }
        assert!(
            !callable_names("fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n", "src/pick.rs")
                .contains(&"match".to_string()),
            "a Rust match statement is not a callable"
        );
        // C and C++ allow `match` and `loop` as function names, so a language
        // with no entry in the table excludes nothing - while a C while statement
        // is still a statement.
        assert_eq!(callable_names("match (int x) {\n  return x;\n}\n", "src/m.c"), vec!["match"]);
        assert_eq!(callable_names("loop (int x) {\n  return x;\n}\n", "src/m.cpp"), vec!["loop"]);
        assert!(!callable_names("while (x) {\n  x = x - 1;\n}\n", "src/m.c").contains(&"while".to_string()));
        assert_eq!(
            callable_names("match (p) {\n  return 1;\n}\n", "src/m.zz"),
            vec!["match"],
            "an unnamed extension excludes nothing: over-counting is the safe direction"
        );
        // The scan agrees there too: an unnamed extension excludes nothing for it
        // as well, so `match` is a callable start and its body line is logic.
        assert_eq!(callable_scan("match (p) {\n  return 1;\n}\n", "src/m.zz").2, vec![0]);
    }

    #[test]
    fn a_definition_with_a_return_type_is_a_callable() {
        // C, C++, Java and C# write the return type between the modifiers and the
        // name, and this counter read none of them: each shape below returned an
        // empty list before it, so a tree in any of those languages contributed
        // almost nothing to the callable count beside the score.
        assert_eq!(callable_names("int main (void) {\n  return 0;\n}\n", "src/m.c"), vec!["main"]);
        assert_eq!(
            callable_names("public int size () {\n    return 1;\n  }\n", "src/A.java"),
            vec!["size"]
        );
        assert_eq!(
            callable_names("private static string Name (int x) {\n  return \"\";\n}\n", "src/A.cs"),
            vec!["Name"]
        );
        assert_eq!(
            callable_names("std::string label (const std::string &name) {\n  return name;\n}\n", "src/l.cpp"),
            vec!["label"]
        );
        // The typed shape reads a statement as readily - `else if (x) {` puts `if`
        // where the name would be - so the captured name is checked against the
        // language's block words, and a block word is no identifier there.
        assert!(callable_names("else if (ready) {\n  go();\n}\n", "src/m.js").is_empty());
        assert!(callable_names("if (ready) {\n  go();\n}\n", "src/m.c").is_empty());
        // An untyped definition that was already counted stays counted, once.
        assert_eq!(callable_names("class S {\n  match (p) {\n    return p;\n  }\n}\n", "src/m.js"), vec!["match"]);
        // A return type after the argument list is not this shape, so a Rust
        // function is still not read here - and its match statement is not either.
        assert!(callable_names(
            "fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n",
            "src/pick.rs"
        )
        .is_empty());
    }

    #[test]
    fn the_mutation_sentence_states_what_it_drew_from() {
        let evidence = MutationEvidence {
            attempted: 3,
            killed: 2,
            survivors: vec!["src/index.js:1".into()],
            groups: vec![MutationGroupEvidence {
                key: ".".into(),
                label: "root: the declared test command".into(),
                attempted: 3,
                killed: 2,
                budget_ms: 300_000,
                refused: None,
            }],
            baseline_ms: 100,
            too_slow: None,
            exhausted: false,
            cut_short: None,
            control: None,
        };
        let line = mutation_detail(&Some(evidence), 2, 40);
        assert!(
            line.contains("2/3 mutants killed, drawn from 2 of 40 callables the suite exercises"),
            "the sentence must say what it drew from: {line}"
        );
    }
}

#[cfg(test)]
mod accessor_name_tests {
    use super::*;

    /// A getter named with a reserved word is a definition, not a refusal.
    ///
    /// `get default () {` reads to the typed shape as a return type `get` and a name
    /// `default`, and `default` is reserved as an identifier - so the line was refused
    /// in the counter and in the scan alike, and the two agreed about a definition
    /// neither counted. A property name may be any IdentifierName; the accessor keyword
    /// only hides which shape the line is. `get class () {` was refused the same way
    /// before `default` was ever in the list.
    #[test]
    fn an_accessor_names_a_property_not_an_identifier() {
        assert!(accessor_before_name(Some("get"), "js"));
        assert!(accessor_before_name(Some("set"), "ts"));
        assert!(
            !accessor_before_name(Some("get"), "py"),
            "`get` opens an accessor only in the JavaScript family, so a Python `get name (` is an identifier after a type"
        );
        assert!(!accessor_before_name(Some("int"), "js"), "a return type is not a property keyword");
        assert!(!accessor_before_name(None, "js"));
        assert!(accessor_before_name(Some("static"), "js"), "a member modifier makes the name a property name");
        assert!(accessor_before_name(Some("async"), "ts"));

        for file in ["src/m.js", "src/m.ts"] {
            let source = "class K {\n  get default () {\n    return 1;\n  }\n}\n";
            assert_eq!(
                callable_names(source, file),
                vec!["default".to_string()],
                "a getter named default is a definition in {file}"
            );
            assert_eq!(callable_scan(source, file).2, vec![1], "and a callable start to the scan in {file}");

            // The same shape behind a member modifier.
            for line in ["static default () {", "async default () {"] {
                let source = format!("class K {{\n  {}\n    return 1;\n  }}\n}}\n", line);
                assert_eq!(
                    callable_names(&source, file),
                    vec!["default".to_string()],
                    "`{}` names default in {}", line, file
                );
                assert_eq!(callable_scan(&source, file).2, vec![1], "and is a callable start in {}", file);
            }
        }
        // A generator's asterisk is the same shape one step further out.
        for file in ["src/m.js", "src/m.ts"] {
            let source = "class K {\n  * default () {\n    yield 2;\n  }\n  * each () {\n    yield 1;\n  }\n}\n";
            assert_eq!(
                callable_names(source, file),
                vec!["default".to_string(), "each".to_string()],
                "both generators are definitions in {file}, the reserved name included"
            );
            assert_eq!(callable_scan(source, file).2, vec![1, 4], "and both are callable starts in {file}");
        }
        // The identifier position still refuses the same word: the rule is about the
        // keyword in front of the name, not about the word.
        assert!(
            callable_names("const default = 1;\n", "src/m.js").is_empty(),
            "an identifier named default is still refused"
        );
    }
}

#[cfg(test)]
mod workspace_resolver_tests {
    use super::*;
    use std::fs;

    /// A workspace resolves by the name its own manifest declares, not by its directory.
    ///
    /// npm resolves `--workspace <name>` through the globs in the root manifest, and the name
    /// is whatever the workspace's package.json says: `@scope/a` living in `packages/a` is
    /// the ordinary case, and a resolver that matched directory names would miss it. The
    /// script is read from that workspace and returned with the directory it lives in, so
    /// the caller can run it there with its own reporter.
    #[test]
    fn a_workspace_resolves_by_its_manifest_name() {
        let root = std::env::temp_dir().join(format!("covenant-ws-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("packages/a")).unwrap();
        fs::create_dir_all(root.join("cli")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"root","private":true,"workspaces":["packages/*","cli"],"scripts":{"test":"npm run test --workspace @scope/a"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("packages/a/package.json"),
            r#"{"name":"@scope/a","scripts":{"test":"node --test"}}"#,
        )
        .unwrap();
        fs::write(root.join("cli/package.json"), r#"{"name":"the-cli","scripts":{"test":"vitest run"}}"#).unwrap();

        let packages = workspace_packages(&root);
        assert_eq!(
            packages,
            // In directory order, which is what makes the answer stable.
            vec![
                ("the-cli".to_string(), "cli".to_string()),
                ("@scope/a".to_string(), "packages/a".to_string()),
            ],
            "both glob shapes resolve, and each workspace is named by its own manifest"
        );

        assert_eq!(
            workspace_script(&root, "@scope/a", "test"),
            Some(("packages/a".to_string(), "node --test".to_string())),
            "the script is read from the workspace it belongs to, with the directory to run it in"
        );
        assert_eq!(workspace_script(&root, "no-such-workspace", "test"), None, "an unknown workspace is not guessed at");

        // The command a monorepo's test script actually carries resolves into that
        // workspace, with the directory to run in, instead of being run as npm at the root.
        let segments = plan_tests("npm run test --workspace @scope/a", &root, None).expect("a workspace command is a suite");
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].dir.as_deref(), Some("packages/a"), "the segment carries the workspace directory");
        // And the three spellings npm accepts all resolve the same way.
        for spelling in ["npm run test -w @scope/a", "npm run test --workspace=@scope/a"] {
            let segments = plan_tests(spelling, &root, None).expect("the spelling is a workspace command");
            assert_eq!(segments[0].dir.as_deref(), Some("packages/a"), "{spelling} resolves");
        }
        // A workspace whose script names another script is two hops, and an assembling
        // script is a chain: both are refused rather than chased.
        fs::write(
            root.join("packages/a/package.json"),
            r#"{"name":"@scope/a","scripts":{"test":"npm run test:unit","test:unit":"node --test"}}"#,
        )
        .unwrap();
        assert!(plan_tests("npm run test --workspace @scope/a", &root, None).is_none(), "a script that names another script is refused");
        // A chain is not refused outright: the build half of `npm run build && vitest run`
        // belongs to the build gate, and the parts that run tests are the suite. Both parts
        // here are runners, so both resolve, each in the workspace.
        fs::write(
            root.join("packages/a/package.json"),
            r#"{"name":"@scope/a","scripts":{"test":"node --test && node --test"}}"#,
        )
        .unwrap();
        let segments = plan_tests("npm run test --workspace @scope/a", &root, None).expect("a chain of runners is a suite");
        assert_eq!(segments.len(), 2, "both runner parts of the chain resolve");
        assert!(segments.iter().all(|s| s.dir.as_deref() == Some("packages/a")));
        // And a build step inside the chain is skipped rather than counted as a suite.
        fs::write(
            root.join("packages/a/package.json"),
            r#"{"name":"@scope/a","scripts":{"test":"npm run build:only && node --test","build:only":"tsc"}}"#,
        )
        .unwrap();
        let segments = plan_tests("npm run test --workspace @scope/a", &root, None)
            .expect("a chain with one unfollowable part still has the parts that run");
        assert_eq!(segments.len(), 2, "the named part and the runner part");
        assert!(segments[0].refused.is_some(), "the part that names another script is named, not counted");
        assert!(segments[1].refused.is_none(), "the runner part of the chain still runs");
        assert_eq!(workspace_script(&root, "@scope/a", "build"), None, "a script the workspace does not declare is absent");

        let _ = fs::remove_dir_all(&root);
    }
}

/// The control edit's safety property, one fixture per shape that could break it.
///
/// A blank line inside a literal changes the literal's value while leaving every
/// non-whitespace byte where it was, so the token check cannot catch it and the
/// code-state scan is the whole guard. Each fixture below is a shape where a scan
/// that is merely plausible would call a literal "code" and let the edit land inside
/// it. The assertion is always the same: no boundary inside the literal is available,
/// either because the scan refuses the file or because the line is not in code state.
#[cfg(test)]
mod control_scan_tests {
    use super::*;

    /// Every line boundary that a scanner which ignored literals would offer.
    fn boundaries(text: &str, lang: Lang) -> Vec<usize> {
        match control_code_state(text, lang) {
            None => Vec::new(),
            Some((start, end)) => {
                let lines: Vec<&str> = text.split('\n').collect();
                (0..lines.len().saturating_sub(1))
                    .filter(|i| !lines[*i].trim().is_empty() && !lines[i + 1].trim().is_empty())
                    .filter(|i| end[*i] && start[i + 1])
                    .collect()
            }
        }
    }

    /// The lines that sit inside the literal, which must never be a boundary.
    fn assert_no_boundary(text: &str, lang: Lang, inside: &[usize], name: &str) {
        let found = boundaries(text, lang);
        let verdict = match control_code_state(text, lang) {
            None => "refused: the scan cannot classify this file".to_string(),
            Some(_) => format!("scanned, boundaries at {found:?}"),
        };
        println!("{name}: {verdict}");
        for line in inside {
            assert!(
                !found.contains(line),
                "{name}: boundary {line} is inside a literal, and the scan offered it"
            );
        }
    }

    #[test]
    fn a_blank_line_inside_a_template_literal_is_never_offered() {
        // The counterexample that makes the token check insufficient: every
        // non-whitespace byte survives, and the string's value changes.
        let text = "const s = `line1\nline2`;\nconst t = 1;\n";
        assert_no_boundary(text, Lang::Js, &[0], "template literal across two lines");
        // And the same literal with an interpolation inside it.
        let nested = "const s = `a ${ `b ${c} d` } e\nf`;\nconst t = 1;\n";
        assert_no_boundary(nested, Lang::Js, &[0], "nested template literal");
    }

    #[test]
    fn a_quote_or_brace_inside_a_regex_is_not_a_string() {
        let text = "const re = /['{}]/;\nconst t = 1;\n";
        assert_no_boundary(text, Lang::Js, &[], "regex with a quote and a brace");
        let spanned = "const re = /a\nconst t = 1;\n";
        assert_no_boundary(spanned, Lang::Js, &[0], "an unclosed regex is refused");
    }

    #[test]
    fn a_line_continuation_inside_a_string_is_not_a_boundary() {
        let text = "const s = \"abc\\\ndef\";\nconst t = 2;\n";
        assert_no_boundary(text, Lang::Js, &[0], "backslash continuation in a string");
    }

    #[test]
    fn a_python_triple_quoted_string_is_never_edited() {
        let text = "doc = \"\"\"first\nsecond with ' and {\nthird\"\"\"\nvalue = 1\n";
        assert_no_boundary(text, Lang::Py, &[0, 1], "triple-quoted string");
        let continued = "s = 'abc\\\ndef'\nvalue = 1\n";
        assert_no_boundary(continued, Lang::Py, &[0], "backslash continuation");
    }

    #[test]
    fn a_go_raw_string_and_a_rune_are_never_edited() {
        let text = "s := `first\nsecond with \" and {\nthird`\nv := 1\n";
        assert_no_boundary(text, Lang::Go, &[0, 1], "backtick raw string");
        let rune = "r := '{'\nv := 1\n";
        assert_no_boundary(rune, Lang::Go, &[], "rune holding a brace");
    }

    #[test]
    fn a_rust_raw_string_and_a_nested_comment_are_never_edited() {
        let text = "let s = r#\"first \"quote\" and } \nsecond\"#;\nlet t = 1;\n";
        assert_no_boundary(text, Lang::Rs, &[0], "raw string with hashes");
        let comment = "/* outer /* inner */ still a comment\nwith a brace } */\nlet t = 1;\n";
        assert_no_boundary(comment, Lang::Rs, &[0], "nested block comment");
        let lifetimes = "fn f<'a>(x: &'a str) -> char { 'x' }\nlet t = 1;\n";
        assert_no_boundary(lifetimes, Lang::Rs, &[], "lifetime beside a char literal");
    }

    #[test]
    fn a_decorator_keeps_its_definition_attached() {
        // A blank line between a decorator and its def is a SyntaxError, and the
        // decorator's own line ends in `)` like a finished statement - so a rule that
        // only asks how the previous line ends would offer this boundary and break
        // every decorated Python tree. This one is about the site, not the scan: the
        // scan says both lines are code, and the site rule is what declines the edit.
        let root = std::env::temp_dir().join(format!("covenant-control-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("app.py"),
            "@app.route(\"/\")\ndef handler():\n    total = 1\n    return total\n\ndef other():\n    x = 1\n    return x\n",
        )
        .unwrap();
        let site = control_edit_site(&root, &["app.py".to_string()], &[]);
        let _ = fs::remove_dir_all(&root);
        match site {
            Ok((file, line)) => {
                println!("decorator fixture: site {file}:{}", line + 1);
                assert!(line >= 2, "the boundary between a decorator and its def must not be offered");
            }
            Err(reason) => println!("decorator fixture: refused ({reason})"),
        }
    }

    #[test]
    fn a_plain_two_statement_file_offers_its_first_boundary() {
        let text = "const a = 1;\nconst b = 2;\n";
        let found = boundaries(text, Lang::Js);
        println!("plain js: boundaries at {found:?}");
        assert_eq!(found.first().copied(), Some(0));
    }

    #[test]
    fn an_uncertain_file_is_not_edited_at_all() {
        // `a /b` is neither a clear regex nor a clear division, so the scan refuses the
        // file rather than choosing one reading and letting the edit land on the other.
        let text = "const a = b /c;\nconst t = 1;\n";
        assert!(control_code_state(text, Lang::Js).is_none(), "ambiguous division is refused");
    }
}
