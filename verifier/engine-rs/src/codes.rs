//! The refusal codes this crate raises or documents, and what checks each claim.
//! It is not a claim to be exhaustive: it is the set of codes this table knows,
//! and every row in it is checked against the source and the docs.
//!
//! A code is a contract: a client routes on the string, so a string the engine
//! documents but cannot emit invites a client to handle a case that never
//! arrives. That has happened here once already - `not_implemented` was named in
//! this crate's module docs while nothing in the tree raised it - so the table is
//! checked rather than trusted. The tests below prove, mechanically, that:
//!
//!   * every row marked as raised here has a literal in the file that raises it,
//!     so a row cannot claim an emitter the source does not have;
//!   * every row marked as raised elsewhere is absent from this crate's source,
//!     so another engine's code cannot quietly start being emitted here;
//!   * every row that names a doc has that code in the doc it names, so the table
//!     cannot claim documentation that does not exist;
//!   * no code-shaped word in this crate's doc comments is missing from the
//!     table, which is the shape the `not_implemented` bug came back in. The
//!     scanner reads two shapes - a snake_case word anywhere in the line, and a
//!     backticked token of lowercase letters, digits and underscores - so a
//!     one-word code is caught too.
//!
//! Scope: the `code` field of a `Refusal`, and the refusal answers the `binding`
//! mode returns. The criterion reasons in `docs/verifier-v4-design.md`
//! (`no_check`, `check_not_supported`, `judgement`) are a different namespace and
//! are not rows here.

/// Where a code comes from.
pub enum Raised {
    /// This binary raises it, in the named file.
    Here(&'static str),
    /// This binary never raises it: another engine in this repository does, and
    /// the docs that name it say so.
    Elsewhere(&'static str),
}

pub struct Code {
    pub code: &'static str,
    pub raised: Raised,
    /// The docs in the tree that name it, so the row records the promise as well
    /// as the emitter.
    pub documented_in: &'static [&'static str],
}

pub const CODES: &[Code] = &[
    // ── scoring: the three answers to "can this tree be judged?" ──
    Code {
        code: "brief_not_supported",
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "ecosystem_not_supported",
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md"],
    },
    Code {
        code: "ecosystem_toolchain_missing",
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "ecosystem_native_build_needs_network",
        raised: Raised::Elsewhere("mcp/src/lib/verify.ts"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "no_execution_quick",
        raised: Raised::Here("main.rs"),
        documented_in: &[],
    },
    // ── the deliverable could not be fetched, so nothing was judged ──
    Code { code: "repo_url_invalid", raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "commit_invalid", raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "commit_not_found", raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "repo_unreachable", raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    // ── the tree is not one this verifier may run ──
    Code { code: "sandbox", raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "vendored_tree", raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "vendored_runner", raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "install_namespace_required", raised: Raised::Here("main.rs"), documented_in: &["conformance/README.md"] },
    Code { code: "toolchain_integrity", raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "public_surface_not_measured", raised: Raised::Here("main.rs"), documented_in: &[] },
    // ── binding: a record that is wrong, and a record this binary cannot finish ──
    Code { code: "not_a_covenant_attestation", raised: Raised::Here("binding.rs"), documented_in: &[] },
    Code { code: "no_repository_url", raised: Raised::Here("binding.rs"), documented_in: &[] },
    Code { code: "expectation_required", raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "tree_id_unverified", raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "tree_id_mismatch", raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code {
        code: "signer_recovery_not_supported",
        raised: Raised::Here("binding.rs"),
        documented_in: &["engine-rs/README.md"],
    },
];

/// Code-shaped words that are not refusal codes: identifiers this crate's own
/// docs use in prose. Anything else that reads like a code and appears in a doc
/// comment has to be a row in `CODES`, or it is a promise nothing keeps.
const NOT_A_CODE: &[&str] = &[
    // module and type names
    "serde_json",
    "score_tree",
    "command_path",
    "callable_names",
    // serde attributes and predicates
    "skip_serializing_if",
    "is_true",
    // a gate id, not a refusal code
    "test_substance",
    // prose
    "node_modules",
    // function, field and example names the docs put in backticks
    "binding",
    "export",
    "external",
    "filter",
    "finish",
    "foreach",
    "go",
    "hay",
    "i",
    "map",
    "monorepo",
    "name",
    "new",
    "public",
    "start",
    "until",
    "verify",
    "when",
    "word",
    // Rust keywords the docs use in backticks, and the C++ coroutine keyword the
    // statement-word docs name
    "co_yield",
    "catch",
    "use",
    "text",
    "function",
    "if",
    "loop",
    "match",
    "try",
    "while",
    // C++ and Rust keywords the docs use in backticks, beside the words they
    // reserve: C++ reserves `co_yield`, not `yield`, and Rust reserves both
    "co_yield",
    "yield",
    // definition keywords, named in the shape comments
    "fn",
    "func",
    // Language keywords the reserved-name docs name in backticks: C#'s contextual
    // `async`, Kotlin's soft `override`, and the rest of the per-language lists.
    // A keyword is not a refusal code, and no row in CODES can promise it.
    "async",
    "class",
    "const",
    "def",
    "delete",
    "extends",
    "final",
    "implements",
    "import",
    "instanceof",
    "interface",
    "let",
    "override",
    "package",
    "private",
    "protected",
    "readonly",
    "static",
    "typeof",
    "var",
];

#[cfg(test)]
mod tests {
    use super::*;

    const ENGINE_README: &str = include_str!("../README.md");
    const CONFORMANCE_README: &str = include_str!("../../conformance/README.md");

    /// The two ways a raise site spells a code: as its own literal, or as the
    /// prefix of an error string (`"tree_id_mismatch: ..."`). This proves the
    /// string exists in the file that raises it; reachability is what the
    /// refusal tests and the conformance cases are for.
    fn raised_at(source: &str, code: &str) -> bool {
        source.contains(&format!("\"{code}\"")) || source.contains(&format!("\"{code}:"))
    }

    /// Every module under `src/`, so a code raised in a module added later is
    /// still checked rather than being invisible to the table. `codes.rs` is the
    /// table itself: it names codes as prose by design and raises none, so it is
    /// not an emitter and is not scanned.
    fn module_files() -> Vec<String> {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files: Vec<String> = std::fs::read_dir(&dir)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()))
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
            .filter(|name| name.ends_with(".rs") && name != "codes.rs")
            .collect();
        files.sort();
        assert!(
            files.iter().any(|name| name == "main.rs"),
            "the walk of {} found no main.rs; the table would be checked against nothing",
            dir.display()
        );
        files
    }

    fn source_of(file: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src").join(file);
        std::fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!("the table names {file}, which cannot be read from {}: {e}", path.display())
        })
    }

    fn doc_of(name: &str) -> &'static str {
        match name {
            "engine-rs/README.md" => ENGINE_README,
            "conformance/README.md" => CONFORMANCE_README,
            other => panic!("the table names {other}, which this test does not read"),
        }
    }

    /// A row that says "this binary raises it" has to be a literal in the file it
    /// names. A row that says another engine raises it must not be a literal here:
    /// that is how a code with no emitter gets in.
    #[test]
    fn every_row_that_says_it_is_raised_has_a_raise_site() {
        for row in CODES {
            match row.raised {
                Raised::Here(file) => assert!(
                    raised_at(&source_of(file), row.code),
                    "`{}` is listed as raised in {file}, but no literal there begins with it",
                    row.code
                ),
                Raised::Elsewhere(site) => {
                    for file in module_files() {
                        assert!(
                            !raised_at(&source_of(&file), row.code),
                            "`{}` is listed as raised by {site}, but {file} emits it too; the row is wrong",
                            row.code
                        );
                    }
                }
            }
        }
    }

    /// A row that names a doc has that code in the doc it names.
    #[test]
    fn every_row_that_names_a_doc_is_named_by_it() {
        for row in CODES {
            for doc in row.documented_in {
                assert!(
                    doc_of(doc).contains(row.code),
                    "the table says {doc} documents `{}`, and it does not",
                    row.code
                );
            }
        }
    }

    /// The doc-comment class of bug: a code named in prose that nothing raises.
    ///
    /// Every code-shaped word in this crate's doc comments is either a row in the
    /// table that this binary raises, or one of the identifiers in `NOT_A_CODE`.
    /// `not_implemented` sat in the module header with no emitter, and would fail
    /// here.
    #[test]
    fn no_code_shaped_word_in_a_doc_comment_lacks_an_emitter() {
        for file in module_files() {
            let source = source_of(&file);
            for line in source.lines() {
                let trimmed = line.trim_start();
                if !(trimmed.starts_with("//!") || trimmed.starts_with("///")) {
                    continue;
                }
                for word in code_words(trimmed) {
                    if NOT_A_CODE.contains(&word.as_str()) {
                        continue;
                    }
                    match CODES.iter().find(|row| row.code == word) {
                        Some(Code { raised: Raised::Here(_), .. }) => {}
                        Some(Code { raised: Raised::Elsewhere(site), .. }) => panic!(
                            "`{word}` is named in {file}'s docs but raised by {site}, not here: a doc comment is not an emitter"
                        ),
                        None => panic!(
                            "`{word}` reads like a refusal code in {file}'s docs, but no row in CODES names it: either it is not a code (add it to NOT_A_CODE) or it is a promise nothing keeps"
                        ),
                    }
                }
            }
        }
    }

    /// Code-shaped words in a doc line, in the order they appear.
    ///
    /// Two shapes count, because requiring an underscore would hide every
    /// single-token code: a `snake_case` word anywhere in the line, and a
    /// backticked token of lowercase letters, digits and underscores - `sandbox`
    /// is a real row and is only ever written as a bare backticked word. A span
    /// holding more than one word is read for the words inside it, as before.
    fn code_words(line: &str) -> Vec<String> {
        let mut found: Vec<(usize, String)> = Vec::new();
        let mut offset = 0usize;
        let mut in_code = false;
        for part in line.split('`') {
            if in_code && is_code_shaped(part) {
                found.push((offset, part.to_string()));
            } else {
                snake_words(part, offset, &mut found);
            }
            offset += part.len() + 1;
            in_code = !in_code;
        }
        found.sort_by_key(|(at, _)| *at);
        let mut words: Vec<String> = Vec::new();
        for (_, word) in found {
            if !words.contains(&word) {
                words.push(word);
            }
        }
        words
    }

    /// A whole backticked span that reads as a single code: lowercase, digits and
    /// underscores only.
    fn is_code_shaped(token: &str) -> bool {
        token.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            && token
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    }

    /// `snake_case` words inside `text`, recorded with their offset in the line.
    fn snake_words(text: &str, base: usize, out: &mut Vec<(usize, String)>) {
        let mut current = String::new();
        let mut start = 0usize;
        for (idx, ch) in text.char_indices() {
            if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' {
                if current.is_empty() {
                    start = idx;
                }
                current.push(ch);
            } else {
                if current.contains('_') && current.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
                    out.push((base + start, std::mem::take(&mut current)));
                } else {
                    current.clear();
                }
            }
        }
        if current.contains('_') && current.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
            out.push((base + start, current));
        }
    }

    /// The scanner itself, so a bug in it cannot make the test above vacuous.
    #[test]
    fn the_doc_scanner_finds_the_words_it_is_meant_to() {
        assert_eq!(code_words("//! refuses with `not_implemented` rather than"), vec!["not_implemented"]);
        assert_eq!(code_words("/// `score_tree` and `test_substance`"), vec!["score_tree", "test_substance"]);
        // a one-word code has no underscore, so the span itself has to be the shape
        assert_eq!(
            code_words("/// refuses with `sandbox` when the tree cannot be built"),
            vec!["sandbox"]
        );
        // a span holding several words is still read for the words inside it
        assert_eq!(code_words("/// both `rest_ok` and `public_ok`"), vec!["rest_ok", "public_ok"]);
        assert!(code_words("//! a plain sentence about parity").is_empty());
    }
}
