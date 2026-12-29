//! The entry point, not the wiring: every temp path this binary uses comes from the temp
//! root, so pointing it at a path no host can create drives the whole binary into the
//! refusal without threading a path through anything.
//!
//! The tree has a build step on purpose. Against a test-only tree the same host condition
//! would surface at the plain test step instead, which is also a refusal and a different
//! failure to read: the build step is the one this branch is named for.

use std::process::Command;

#[test]
fn a_host_that_cannot_make_a_temp_path_refuses_the_run_and_not_the_tree() {
    let root = std::env::temp_dir().join(format!("cov-home-refusal-{}", std::process::id()));
    let tree = root.join("tree");
    std::fs::create_dir_all(tree.join("src")).expect("a tree");
    std::fs::write(
        tree.join("Cargo.toml"),
        "[package]\nname = \"t\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .expect("a manifest");
    std::fs::write(tree.join("src/lib.rs"), "pub fn one() -> i32 { 1 }\n").expect("a source file");
    let out = root.join("out.json");

    let _ = Command::new(env!("CARGO_BIN_EXE_covenant-verifier"))
        .args([
            "conformance",
            "--case",
            "corpus/home-refusal",
            "--tree",
            tree.to_str().expect("a utf-8 tree path"),
            "--out",
            out.to_str().expect("a utf-8 out path"),
        ])
        .env("TMPDIR", "/dev/null/nope")
        .status()
        .expect("the binary runs");

    let text = std::fs::read_to_string(&out).expect("the run writes its result");
    // The result is pretty-printed, so match the fields without depending on the spacing.
    let flat: String = text.split_whitespace().collect();
    assert!(
        flat.contains("\"band\":\"inconclusive\""),
        "a host that cannot prepare the run is not a verdict about the tree: {text}"
    );
    assert!(
        text.contains("/dev/null/nope"),
        "the sentence names the path the host could not make: {text}"
    );
    // Which code depends on how far the run gets: a cargo tree's cache check is part of
    // the plan and refuses first, so the code here is the cache's. What matters for this
    // test is that the row is a refusal with a code at all, not an uncoded inconclusive.
    // The path, not only the band: the sentence names the cache directory this binary uses,
    // which is the root shared with the TypeScript engine, so a refusal that named some other
    // path - or no path - would not pass. The temp root here is /dev/null/nope, so the scheme
    // is what is asserted, not /tmp.
    assert!(
        text.contains("/covenant-verify-cache/cargo"),
        "the sentence names the cache this binary uses: {text}"
    );
    assert!(
        flat.contains("\"code\":\"dependencies_unavailable\""),
        "the refusal carries its code, so a consumer keying on codes sees it: {text}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

/// A node tree with a build step and no install: no cache is prepared, so nothing in the plan
/// refuses it and the temp root itself is what the host cannot write. That is the code this
/// branch adds, and it is reached before any step runs, which is the point: the row is a
/// refusal with a code rather than an uncoded inconclusive or a job error.
#[test]
fn a_sandbox_home_the_host_cannot_make_is_its_own_code() {
    let root = std::env::temp_dir().join(format!("cov-home-refusal-node-{}", std::process::id()));
    let tree = root.join("tree");
    std::fs::create_dir_all(&tree).expect("a tree");
    std::fs::write(
        tree.join("package.json"),
        r#"{"name":"t","version":"1.0.0","scripts":{"build":"node -e \"process.exit(0)\"","test":"node --test"}}"#,
    )
    .expect("a manifest");
    std::fs::write(tree.join("index.js"), "module.exports = 1;\n").expect("a source file");
    std::fs::write(tree.join("index.test.js"), "require('node:test')('one', () => {});\n").expect("a test file");
    let out = root.join("out.json");

    let _ = Command::new(env!("CARGO_BIN_EXE_covenant-verifier"))
        .args([
            "conformance",
            "--case",
            "corpus/home-refusal-node",
            "--tree",
            tree.to_str().expect("a utf-8 tree path"),
            "--out",
            out.to_str().expect("a utf-8 out path"),
        ])
        .env("TMPDIR", "/dev/null/nope")
        .status()
        .expect("the binary runs");

    let text = std::fs::read_to_string(&out).expect("the run writes its result");
    // The result is pretty-printed, so match the fields without depending on the spacing.
    let flat: String = text.split_whitespace().collect();
    assert!(flat.contains("\"band\":\"inconclusive\""), "{text}");
    assert!(text.contains("/dev/null/nope"), "the sentence names the path: {text}");
    assert!(
        flat.contains("sandbox_home_unavailable"),
        "the step's home refusal is the code this branch adds: {text}"
    );
    let _ = std::fs::remove_dir_all(&root);
}
