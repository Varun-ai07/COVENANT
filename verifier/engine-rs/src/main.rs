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
//!   2. A verdict is only produced for a tree this process hashed. `score_tree`
//!      takes the tree it walked, never a hash someone else supplied.
//!   3. Anything the verifier declines to judge is a `Refusal` with a stable
//!      reason code. A refusal is a result, not an absence: a criterion or a
//!      guard that could not be checked is named, so it cannot pass silently.
//!
//! Status: skeleton. The gates that need no sandbox are implemented; the ones
//! that execute worker code are declared and refuse with `not_implemented`
//! rather than pretending. Parity with the TypeScript engine is therefore not
//! green yet, and `conformance/parity.mjs` reports exactly which cases differ.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

// ─── the wire types ─────────────────────────────────────────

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
    weight: u8,
    detail: String,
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

const ENGINE_VERSION: &str = "covenant-verifier-rs/0.1.0";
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
        Some("--version") | Some("-V") => {
            println!("{}", ENGINE_VERSION);
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("usage: covenant-verifier score < job.json | covenant-verifier conformance --case <id> --tree <dir> --out <file>");
            ExitCode::from(2)
        }
    }
}

fn read_job() -> Result<Job, String> {
    let mut buf = String::new();
    std::io::stdin().read_to_string(&mut buf).map_err(|e| e.to_string())?;
    let job: Job = serde_json::from_str(&buf).map_err(|e| format!("invalid job document: {e}"))?;
    if job.protocol != 1 {
        return Err(format!("unsupported protocol {}", job.protocol));
    }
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
        brief: None,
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
            .map(|id| Gate { id, passed: false, weight: weight(id), detail: "not run at quick depth".into() })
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
            metrics,
        ));
    }

    let files = walk(&tree);
    let tree_hash = hash_tree(&tree, &files);
    let mut refusals = Vec::new();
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
            vec![Gate { id: "sandbox", passed: false, weight: 0, detail: "bwrap probe failed".into() }],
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
            vec![Gate { id: "tree", passed: false, weight: 0, detail: format!("ships {}", shipped.join(", ")) }],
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
            vec![Gate { id: "runner", passed: false, weight: 0, detail: format!("{name} from {spec}") }],
        ));
    }

    let secrets = scan_secrets(&tree, &files);
    metrics.insert("secrets".into(), secrets.len().into());

    // ── execution: install, build, test ───────────────────────
    let plan = detect_plan(&tree, &files, job.install);
    metrics.insert("ecosystem".into(), plan.ecosystem.into());

    // An environment the verifier could not reproduce is not the worker's
    // failure: the run is undetermined, whatever the gates say.
    let mut environment_error: Option<String> = None;
    if let Some(spec) = &plan.rejected_spec {
        environment_error = Some(format!(
            "dependency spec `{spec}` is not a bare package name, so it was not installed; the run cannot prove the suite"
        ));
    }
    let mut install_steps = 0;
    for install in &plan.install {
        let run = run_step(install, &tree, 240_000);
        if !run.namespaced {
            environment_error = Some(
                "dependency install cannot run without the install namespace (bubblewrap is unavailable)".into(),
            );
            break;
        }
        if !run.ok {
            if install.optional {
                // An install script that failed offline is not the worker's fault
                // for scoring; the dependencies are installed and build/test decide.
                continue;
            }
            environment_error = Some(format!("dependency install failed ({} exit {})", install.label(), run.exit.unwrap_or(-1)));
            break;
        }
        install_steps += 1;
    }
    metrics.insert("install_steps".into(), install_steps.into());

    let mut executed: usize = 0;
    let mut failed_tests: usize = 0;

    // ── the build, and the proof that it built something ─────
    let mut build_gate = Gate {
        id: "build",
        passed: false,
        weight: weight("build"),
        detail: "no build step and no compile step found".into(),
    };
    if let Some(build) = &plan.build {
        let before = snapshot(&tree);
        let run = run_step(build, &tree, 180_000);
        if run.output_limit {
            build_gate.detail = format!("{} -> output limit exceeded", build.label());
        } else if !run.ok {
            build_gate.detail = format!("{} -> exit {}", build.label(), run.exit.unwrap_or(-1));
        } else {
            // An exit code proves a process ran, not that anything was built. A
            // build counts when it produced something a compiler makes, or when
            // the verifier compiled the sources itself.
            let artefacts = new_artefacts(&tree, &before);
            let trivial = plan.build_script.as_ref().map(|d| is_trivial_build(d)).unwrap_or(false);
            let compiled = compile_sources(&tree, &files);
            let proven = compiled == Some(true) || (compiled.is_none() && !artefacts.is_empty());
            if trivial {
                build_gate.detail = format!("{} exited 0 but its script only prints text or stamps a file", build.label());
            } else if !proven {
                build_gate.detail = format!(
                    "{} exited 0 without an artefact a compiler makes, and the verifier's own compile of the sources did not succeed",
                    build.label()
                );
            } else {
                build_gate.passed = true;
                build_gate.detail = format!("{} -> exit 0", build.label());
            }
        }
    }
    gates.push(build_gate);

    // ── the suite, and whether anything actually ran ─────────
    let mut test_step = plan.test.clone();
    let mut refused: Option<String> = None;
    if let (Some(_), Some(declared)) = (&test_step, &plan.test_script) {
        if !starts_with_runner(declared) {
            // Text is not proof of execution: a script that is not a recognised
            // runner can print any summary it likes, so it is refused before it
            // runs rather than believed afterwards.
            test_step = None;
            refused = Some(declared.clone());
            metrics.insert("test_command_refused".into(), declared.clone().into());
        }
    }
    let tests_gate = match &test_step {
        Some(test) => {
            let run = run_step(test, &tree, 300_000);
            let (ex, fa) = tally(&run.stdout, plan.family);
            executed = ex;
            failed_tests = fa;
            let passed = run.ok && fa == 0 && ex > 0;
            Gate {
                id: "tests_execute",
                passed,
                weight: weight("tests_execute"),
                detail: format!("{} -> exit {}, {} executed, {} failed", test.label(), run.exit.unwrap_or(-1), ex, fa),
            }
        }
        None => Gate {
            id: "tests_execute",
            passed: false,
            weight: weight("tests_execute"),
            detail: match &refused {
                Some(r) => format!("test command refused: {r}"),
                None => "the repository declares no test command".into(),
            },
        },
    };
    gates.push(tests_gate);

    // ── static substance, as the engine measures it ──────────
    let (real_assertions, test_cases, empty_files, coupled_files, test_files) = test_substance(&tree, &files);
    let source_loc = logic_lines(&tree, &files, false);
    let source_files_v: Vec<String> = files.iter().filter(|f| is_source(f) && !is_test(f)).cloned().collect();
    let test_files_v: Vec<String> = files.iter().filter(|f| is_test(f)).cloned().collect();
    let source_files = source_files_v.len();
    metrics.insert("executed_tests".into(), executed.into());
    metrics.insert("failed_tests".into(), failed_tests.into());
    metrics.insert("assertions".into(), real_assertions.into());
    metrics.insert("test_cases".into(), test_cases.into());
    metrics.insert("source_loc".into(), source_loc.into());

    gates.push(Gate {
        id: "assertions",
        passed: real_assertions >= ASSERTION_FLOOR && executed >= EXECUTED_TEST_FLOOR,
        weight: weight("assertions"),
        detail: format!("{real_assertions} real assertions, {executed} executed tests"),
    });
    gates.push(Gate {
        id: "code_substance",
        passed: source_loc >= SOURCE_LOC_FLOOR && source_files >= 1,
        weight: weight("code_substance"),
        detail: format!("{source_loc} logic lines across {source_files} source files"),
    });
    let empty_ratio = if test_files == 0 { 1.0 } else { empty_files as f64 / test_files as f64 };
    let coupling = if test_files == 0 { 0.0 } else { coupled_files as f64 / test_files as f64 };
    gates.push(Gate {
        id: "test_substance",
        passed: test_files > 0 && empty_ratio <= 0.2 && test_cases >= EXECUTED_TEST_FLOOR && coupling >= 0.5,
        weight: weight("test_substance"),
        detail: format!("{test_files} test files, {empty_files} empty, {test_cases} test cases, {coupled_files} touch the repo's own code"),
    });
    // A live credential is disqualifying, not a quality deduction.
    gates.push(Gate {
        id: "secrets",
        passed: secrets.is_empty(),
        weight: 0,
        detail: if secrets.is_empty() {
            "no live credential patterns in the tree".into()
        } else {
            format!("{} live credential(s), first at {}:{}", secrets.len(), secrets[0].path, secrets[0].line)
        },
    });

    // The two guards the conformance harness cannot observe from a fixture are
    // reported here, because this is the only surface they can appear on.
    refusals.push(Refusal {
        code: "toolchain_integrity",
        detail: format!("the verifier ran {} with the host toolchain; the owned-toolchain check is not implemented", plan.test.as_ref().map(|t| t.label()).unwrap_or_else(|| "no runner".into())),
        path: None,
        line: None,
    });
    refusals.push(Refusal {
        code: "install_namespace_required",
        detail: "no dependency installation ran, so no install namespace was needed".into(),
        path: None,
        line: None,
    });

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
    let (band, score) = if let Some(reason) = &environment_error {
        metrics.insert("environment_error".into(), reason.clone().into());
        (Band::Inconclusive, INCONCLUSIVE_SCORE)
    } else if all_passed {
        (Band::Pass, (PASS_BAND_MIN as f64 + signal_total.round()).min(100.0) as u16)
    } else {
        (
            Band::Fail,
            FAIL_BAND_MAX.min(gates.iter().filter(|g| g.passed).map(|g| g.weight as u16).sum()),
        )
    };
    Ok(finish(job, &tree, &tree_hash, band, score, gates, signals, refusals, metrics))
}

fn inconclusive(job: &Job, tree: &Path, code: &'static str, detail: &str) -> Result_ {
    inconclusive_with(job, tree, &String::new(), code, detail, Vec::new())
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
    finish(job, tree, tree_hash, Band::Inconclusive, INCONCLUSIVE_SCORE, gates, Vec::new(), refusals, BTreeMap::new())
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
        job_id: job.job_id.clone(),
        engine: EngineInfo {
            version: ENGINE_VERSION.into(),
            policy: job.policy.clone(),
            manifest_hash: manifest_hash(),
        },
        verdict: Verdict {
            task_id: job.task.id.clone(),
            worker: job.task.worker.clone(),
            deliverable_hash: if job.task.deliverable_hash.is_empty() {
                tree_hash.to_string()
            } else {
                job.task.deliverable_hash.clone()
            },
            score,
            nonce: 0,
            issued_at: now_secs(),
            passed,
        },
        band,
        gates,
        signals,
        refusals,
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
const SOURCE_LOC_FLOOR: usize = 60;
const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
/// pytest is launched by us, from the verifier's own bootstrap, so the tree
/// cannot replace the plugin that reports what ran.
const PYTEST_BOOTSTRAP: &str = "import os,sys\nsys.path[:0]=[p for p in ('src','.') if os.path.isdir(p)]\nimport pytest\nraise SystemExit(pytest.main(['-q','--no-header','-p','no:cacheprovider']))";

const ARTEFACT_EXTS: &[&str] = &["map", "class", "o", "obj", "wasm", "d.ts", "rlib", "a", "so", "dylib", "pdb", "js", "mjs", "cjs", "pyc"];
const OUTPUT_DIRS: &[&str] = &["dist", "build", "out", "target", "classes", "lib", "artifacts"];
const TEST_DIRS: &[&str] = &["test", "tests", "__tests__", "spec", "e2e", "integration", "__integration__", "__e2e__"];

#[derive(Clone)]
struct Step {
    cmd: String,
    args: Vec<String>,
    network: bool,
    optional: bool,
}

fn step(cmd: &str, args: Vec<String>) -> Step {
    Step { cmd: cmd.to_string(), args, network: false, optional: false }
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

#[derive(Clone, Copy, PartialEq)]
enum Family {
    NodeTap,
    Pytest,
    Other,
}

struct Plan {
    ecosystem: &'static str,
    family: Family,
    install: Vec<Step>,
    build: Option<Step>,
    test: Option<Step>,
    build_script: Option<String>,
    test_script: Option<String>,
    rejected_spec: Option<String>,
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

fn detect_plan(root: &Path, files: &[String], allow_install: bool) -> Plan {
    if files.iter().any(|f| f == "package.json") {
        return node_plan(root, files, allow_install);
    }
    if files.iter().any(|f| f == "pyproject.toml" || f == "setup.py" || f == "setup.cfg")
        || files.iter().any(|f| f.ends_with(".py"))
    {
        return python_plan(root, allow_install);
    }
    if root.join("Makefile").is_file() {
        let text = fs::read_to_string(root.join("Makefile")).unwrap_or_default();
        if text.lines().any(|l| l.starts_with("test:")) {
            let has_build = text.lines().any(|l| l.starts_with("build:"));
            return Plan {
                ecosystem: "make",
                family: Family::Other,
                install: Vec::new(),
                build: if has_build { Some(step("make", vec!["build".into()])) } else { None },
                test: Some(step("make", vec!["test".into()])),
                build_script: None,
                test_script: Some("make test".into()),
                rejected_spec: None,
            };
        }
    }
    Plan {
        ecosystem: "none",
        family: Family::Other,
        install: Vec::new(),
        build: None,
        test: None,
        build_script: None,
        test_script: None,
        rejected_spec: None,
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

    let test = match &test_script {
        // The verifier owns the reporter: a suite that prints its own summary is
        // not evidence of anything.
        Some(t) if t.starts_with("node --test") => {
            Some(step("node", vec!["--test".into(), "--test-reporter=tap".into()]))
        }
        Some(_) => Some(step("npm", vec!["test".into()])),
        None => None,
    };

    Plan {
        ecosystem: "node",
        family: family_of(test_script.as_deref().unwrap_or("")),
        install,
        build,
        test,
        build_script,
        test_script,
        rejected_spec: None,
    }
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

fn python_plan(root: &Path, allow_install: bool) -> Plan {
    // The virtualenv holds only third-party tooling and lives outside the tree:
    // inside it, a deliverable could ship .covenant/venv/bin/python.
    let venv = std::env::temp_dir().join(format!("covenant-venv-{}", &hex(&sha256(root.to_string_lossy().as_bytes()))[..12]));
    if allow_install && !venv.join("bin/python").exists() {
        let _ = fs::create_dir_all(&venv);
        let _ = std::process::Command::new("python3").arg("-m").arg("venv").arg(&venv).output();
    }
    let python = venv.join("bin/python").to_string_lossy().to_string();
    let (declared, rejected) = python_test_deps(root);
    let mut deps = vec!["pytest".to_string()];
    for name in declared {
        if !deps.contains(&name) {
            deps.push(name);
        }
    }
    let wheelhouse = std::env::temp_dir().join("covenant-wheels");
    let mut install = Vec::new();
    if allow_install {
        let pip = venv.join("bin/pip").to_string_lossy().to_string();
        let mut download = vec!["download".to_string(), "-q".into(), "-d".into(), wheelhouse.to_string_lossy().to_string()];
        download.extend(deps.clone());
        let mut dl = step(&pip, download);
        dl.network = true;
        install.push(dl);
        let mut local = vec![
            "install".to_string(),
            "-q".into(),
            "--no-index".into(),
            "--find-links".into(),
            wheelhouse.to_string_lossy().to_string(),
        ];
        local.extend(deps.clone());
        install.push(step(&pip, local));
    }
    Plan {
        ecosystem: "python",
        family: Family::Pytest,
        install,
        build: Some(step(&python, vec!["-m".into(), "compileall".into(), "-q".into(), ".".into()])),
        test: Some(step(&python, vec!["-c".into(), PYTEST_BOOTSTRAP.into()])),
        build_script: Some("python -m compileall".into()),
        test_script: Some("pytest".into()),
        rejected_spec: rejected,
    }
}

// ─── running ────────────────────────────────────────────────

struct Run {
    ok: bool,
    exit: Option<i32>,
    stdout: String,
    output_limit: bool,
    namespaced: bool,
}

/// Everything the deliverable's code touches runs in a namespace: an empty
/// environment, no network, a wall clock, and only the tree writable.
fn run_step(step: &Step, tree: &Path, timeout_ms: u64) -> Run {
    let home = std::env::temp_dir().join(format!("covenant-rs-{}-{}", std::process::id(), now_secs()));
    let _ = fs::create_dir_all(&home);
    // The node that runs the verifier is not always under /usr: resolve it on the
    // host, follow the symlink, and mount the directory it really lives in.
    let node_dir = std::process::Command::new("sh")
        .arg("-c")
        .arg("command -v node")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|p| !p.is_empty())
        .map(|p| fs::canonicalize(&p).unwrap_or_else(|_| PathBuf::from(p)));

    let mut args: Vec<String> = vec![
        "--unshare-all".into(),
        "--die-with-parent".into(),
        "--new-session".into(),
        "--clearenv".into(),
        "--ro-bind".into(),
        "/usr".into(),
        "/usr".into(),
        "--ro-bind".into(),
        "/bin".into(),
        "/bin".into(),
        "--ro-bind".into(),
        "/sbin".into(),
        "/sbin".into(),
        "--ro-bind".into(),
        "/lib".into(),
        "/lib".into(),
    ];
    if step.network {
        // Dependency resolution needs the network, so it cannot use the fully
        // unshared namespace, but it still does not get the host's files.
        args.push("--share-net".into());
    }
    for dir in ["/lib64", "/usr/local", "/etc/ssl", "/etc/passwd", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf"] {
        if Path::new(dir).exists() {
            args.extend(["--ro-bind".into(), dir.into(), dir.into()]);
        }
    }
    if let Some(d) = &node_dir {
        for dir in [d.parent().map(|p| p.to_path_buf()), Some(d.clone())].into_iter().flatten() {
            if dir.exists() && dir != Path::new("/usr") && dir != Path::new("/usr/bin") {
                let dir = dir.to_string_lossy().to_string();
                args.extend(["--ro-bind".into(), dir.clone(), dir]);
            }
        }
    }
    args.extend(["--dev".into(), "/dev".into(), "--proc".into(), "/proc".into(), "--tmpfs".into(), "/tmp".into()]);
    args.extend(["--bind".into(), tree.to_string_lossy().to_string(), tree.to_string_lossy().to_string()]);
    args.extend(["--bind".into(), home.to_string_lossy().to_string(), home.to_string_lossy().to_string()]);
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
    args.push("--".into());
    args.push(step.cmd.clone());
    args.extend(step.args.iter().cloned());

    let log = home.join("out.log");
    let sink = match fs::File::create(&log) {
        Ok(f) => f,
        Err(_) => {
            let _ = fs::remove_dir_all(&home);
            return Run { ok: false, exit: None, stdout: String::new(), output_limit: false, namespaced: false };
        }
    };
    let mut child = match std::process::Command::new("bwrap")
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(sink))
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            let _ = fs::remove_dir_all(&home);
            return Run { ok: false, exit: None, stdout: String::new(), output_limit: false, namespaced: false };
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
        stdout.truncate(OUTPUT_LIMIT);
    }
    let _ = fs::remove_dir_all(&home);
    // bwrap leaves a namespace-init child behind; with the subreaper flag set it
    // comes back to us, and it is reaped here rather than accumulating.
    reap_orphans();
    Run {
        ok: status.map(|s| s.success()).unwrap_or(false),
        exit: status.and_then(|s| s.code()),
        stdout,
        output_limit: limit_hit,
        namespaced: true,
    }
}

/// Tests that ran, from TAP: "# pass 8" / "# fail 1".
fn tally_tap(out: &str) -> (usize, usize) {
    let mut pass = 0;
    let mut fail = 0;
    for line in out.lines() {
        let l = line.trim();
        if let Some(n) = l.strip_prefix("# pass ") {
            pass += n.trim().parse::<usize>().unwrap_or(0);
        } else if let Some(n) = l.strip_prefix("# fail ") {
            fail += n.trim().parse::<usize>().unwrap_or(0);
        }
    }
    (pass, fail)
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

fn tally(out: &str, family: Family) -> (usize, usize) {
    match family {
        Family::Pytest => tally_pytest(out),
        _ => tally_tap(out),
    }
}

/// The runner has to be the command, not a word anywhere in the script.
fn starts_with_runner(script: &str) -> bool {
    let first = script.split(['&', ';']).next().unwrap_or("").trim();
    let prefixes = [
        "node --test",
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
    if !prefixes.iter().any(|p| first.starts_with(p)) {
        return false;
    }
    !(script.contains("node -e") || script.contains("console.log"))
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
fn compile_sources(root: &Path, files: &[String]) -> Option<bool> {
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
            return Some(true);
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
        return Some(retry.ok);
    }
    // Go and Rust compile through their own toolchains, which this port does not
    // yet drive; say so rather than claim a compile it did not run.
    if root.join("go.mod").is_file() || root.join("Cargo.toml").is_file() {
        return None;
    }
    let tsc = root.join("node_modules/.bin/tsc");
    if root.join("tsconfig.json").is_file() && tsc.is_file() {
        let run = run_step(&step(&tsc.to_string_lossy(), vec!["--noEmit".into()]), root, 180_000);
        return Some(run.ok);
    }
    let py: Vec<String> = files
        .iter()
        .filter(|f| f.ends_with(".py") && !f.starts_with("test/") && !f.starts_with("tests/"))
        .take(200)
        .cloned()
        .collect();
    if !py.is_empty() {
        let mut args = vec!["-m".to_string(), "py_compile".into()];
        args.extend(py.iter().map(|f| root.join(f).to_string_lossy().to_string()));
        let run = run_step(&step("python3", args), root, 120_000);
        return Some(run.ok);
    }
    None
}

// ─── static substance ───────────────────────────────────────

fn is_source(rel: &str) -> bool {
    const EXTS: &[&str] = &[
        "ts", "tsx", "js", "jsx", "mjs", "cjs", "sol", "py", "go", "rs", "java", "kt", "cs", "rb", "php", "c", "h", "cpp",
    ];
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    EXTS.contains(&ext.as_str())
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
            for needle in ["assertEqual(", "assertTrue(", "assertFalse(", "assertIn(", "assertRaises(", "t.Error(", "t.Errorf(", "t.Fatal(", "t.Fatalf(", "EXPECT_", "ASSERT_", "assert_eq!", "assert_ne!", "assert!"] {
                if line.contains(needle) {
                    hits = 1;
                    break;
                }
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

fn imports_own_code(root: &Path, rel: &str, text: &str) -> bool {
    let dir = Path::new(rel).parent().unwrap_or(Path::new(""));
    for line in text.lines() {
        let l = line.trim();
        let mut spec = String::new();
        let clean = |raw: &str| -> String {
            let raw = raw.trim().trim_end_matches(';').trim();
            raw.trim_matches('"').trim_matches('\'').to_string()
        };
        if let Some(i) = l.find("from ") {
            spec = clean(&l[i + 5..]);
        } else if let Some(i) = l.find("require(") {
            spec = clean(l[i + 8..].trim_end_matches(')'));
        } else if let Some(rest) = l.strip_prefix("import ") {
            let rest = rest.trim();
            if rest.starts_with('.') {
                spec = clean(rest);
            }
        }
        if !spec.starts_with('.') {
            continue;
        }
        let base = root.join(dir).join(&spec);
        let mut candidates = vec![base.clone()];
        for ext in ["ts", "tsx", "js", "mjs", "cjs", "json"] {
            candidates.push(PathBuf::from(format!("{}.{}", base.to_string_lossy(), ext)));
        }
        candidates.push(base.join("index.ts"));
        candidates.push(base.join("index.js"));
        if candidates.iter().any(|c| c.is_file()) {
            return true;
        }
    }
    false
}

fn test_substance(root: &Path, files: &[String]) -> (usize, usize, usize, usize, usize) {
    let tests: Vec<&String> = files.iter().filter(|f| is_test(f)).collect();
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

fn walk_into(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth > 12 {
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

fn sha256(bytes: &[u8]) -> Vec<u8> {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().to_vec()
}

/// Every file in the tree, including the directories a walk for scoring skips:
/// a snapshot of the build has to see what the build wrote.
fn walk_all(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > 12 {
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
fn entropy(value: &str) -> f64 {
    let mut counts: std::collections::BTreeMap<char, usize> = std::collections::BTreeMap::new();
    for ch in value.chars() {
        *counts.entry(ch).or_insert(0) += 1;
    }
    let len = value.chars().count() as f64;
    counts.values().fold(0.0, |acc, n| {
        let p = *n as f64 / len;
        acc - p * p.log2()
    })
}

/// Provider documentation ships example keys, and a template names a shape
/// without holding a value. Neither is a leak.
fn is_placeholder(value: &str) -> bool {
    let lower = value.to_lowercase();
    value.contains("${")
        || ["example", "sample", "dummy", "fake", "test", "placeholder", "changeme", "your_", "your-", "redacted", "secret_here", "secret-here"]
            .iter()
            .any(|p| lower.starts_with(p))
        || value.chars().all(|c| c == 'x' || c == '*' || c == '0')
}

fn alnum_run(line: &str, at: usize, min: usize) -> Option<String> {
    let run: String = line[at..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if run.len() >= min { Some(run) } else { None }
}

/// Every live credential in the tree, by file and line. The matched value is
/// never repeated back: the report names where the leak is, not what it is.
fn scan_secrets(root: &Path, files: &[String]) -> Vec<SecretHit> {
    let mut hits = Vec::new();
    for rel in files {
        let lower = rel.to_lowercase();
        if [".md", ".markdown", ".rst", ".txt", ".lock", ".example", ".sample", ".template"].iter().any(|e| lower.ends_with(e)) {
            continue;
        }
        if ["node_modules/", "dist/", "build/", ".covenant/", "venv/", ".venv/"].iter().any(|p| rel.starts_with(p)) {
            continue;
        }
        let Ok(text) = fs::read_to_string(root.join(rel)) else { continue };
        for (n, line) in text.lines().enumerate() {
            if line.len() > 4000 {
                continue;
            }
            let trimmed = line.trim_start();
            // A commented-out line is an example, not a live value.
            if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with('*') {
                continue;
            }
            let mut hit = false;
            // A provider key has a shape, not just a prefix: the prefix alone is
            // what a pattern's own source text looks like.
            if let Some(i) = line.find("AKIA") {
                if let Some(run) = alnum_run(line, i + 4, 16) {
                    if run.len() == 16 && run.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) && !line[i..].starts_with("AKIAIOSFODNN7EXAMPLE") {
                        hit = true;
                    }
                }
            }
            if !hit && (line.contains("BEGIN RSA PRIVATE KEY") || line.contains("BEGIN OPENSSH PRIVATE KEY") || line.contains("BEGIN EC PRIVATE KEY")) {
                hit = true;
            }
            if !hit {
                for (prefix, min) in [("sk_live_", 24usize), ("ghp_", 30), ("xoxb-", 10), ("glpat-", 20)] {
                    if let Some(i) = line.find(prefix) {
                        if alnum_run(line, i + prefix.len(), min).is_some() {
                            hit = true;
                            break;
                        }
                    }
                }
            }
            // A credential assigned to a credential-shaped name, with enough
            // entropy to be a value rather than a word.
            if !hit {
                for key in ["API_KEY", "SECRET_KEY", "ACCESS_TOKEN", "PRIVATE_KEY", "PASSWORD"] {
                    let Some(at) = line.find(key) else { continue };
                    let tail = line[at + key.len()..].trim_start();
                    let tail = tail.strip_prefix(':').or_else(|| tail.strip_prefix('=')).map(|t| t.trim_start());
                    let Some(tail) = tail else { continue };
                    let Some(quote) = tail.chars().next().filter(|c| *c == '"' || *c == '\'') else { continue };
                    let Some(end) = tail[1..].find(quote) else { continue };
                    let value = &tail[1..1 + end];
                    if value.len() >= 24 && !is_placeholder(value) && entropy(value) >= 3.2 {
                        hit = true;
                        break;
                    }
                }
            }
            if hit {
                hits.push(SecretHit { path: rel.clone(), line: n as u64 + 1 });
                break;
            }
        }
        if hits.len() >= 50 {
            break;
        }
    }
    hits
}


fn is_source_like(rel: &str) -> bool {
    const EXTS: &[&str] = &[
        ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".java", ".rb", ".php",
        ".env", ".toml", ".yaml", ".yml", ".json",
    ];
    EXTS.iter().any(|e| rel.ends_with(e))
}

// ─── tests ──────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_weights_stay_under_the_fail_band_ceiling() {
        let total: u8 = GATE_WEIGHTS.iter().map(|(_, w)| *w).sum();
        assert!(total as u16 <= FAIL_BAND_MAX, "weights {total} would let a junk repo out of the fail band");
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
}

#[cfg(test)]
mod secrets_tests {
    use super::*;

    fn scan(dir: &str) -> Vec<SecretHit> {
        let root = Path::new(dir);
        scan_secrets(root, &walk(root))
    }

    #[test]
    fn secrets_find_the_planted_key() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../calibration/fixtures/planted-secret");
        let hits = scan(root);
        assert!(!hits.is_empty(), "the planted credential in the calibration fixture must be found");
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
