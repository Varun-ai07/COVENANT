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
//!     one-word code is caught too;
//!   * every word excused from that scan is checked in the way its kind allows: an
//!     identifier has to be named by this crate's source, a keyword has to be in one
//!     of the crate's word tables, and an entry no doc comment names is not allowed
//!     to stay, so the list cannot outlive the sentences that needed it.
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

/// What a code is for, recorded rather than inferred.
///
/// The table covers every code a reader can meet in a row, notices included: a notice that
/// appears in an artifact and is absent from the table is an unexplained string, which is the
/// harm. Recording the kind is what stops that from being a quiet widening of the table's
/// remit - the line the check prints says the composition rather than a mixed total.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A code a run files when it declines to judge, or a gate-level finding.
    Refusal,
    /// A code a run attaches without declining: the run still says what it found.
    Notice,
}

pub struct Code {
    pub code: &'static str,
    pub kind: Kind,
    pub raised: Raised,
    /// The docs in the tree that name it, so the row records the promise as well
    /// as the emitter.
    pub documented_in: &'static [&'static str],
}

pub const CODES: &[Code] = &[
    // ── scoring: the three answers to "can this tree be judged?" ──
    Code {
        code: "brief_not_supported",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "ecosystem_not_supported",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md"],
    },
    Code {
        code: "ecosystem_toolchain_missing",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "tree_command_during_fetch",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "ecosystem_toolchain_too_old",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "ecosystem_native_build_needs_network",
        kind: Kind::Refusal,
        raised: Raised::Elsewhere("mcp/src/lib/verify.ts"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    Code {
        code: "no_execution_quick",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &[],
    },
    // ── the deliverable could not be fetched, so nothing was judged ──
    Code { code: "repo_url_invalid", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "commit_invalid", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "commit_not_found", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "repo_unreachable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    // ── the tree is not one this verifier may run ──
    Code { code: "sandbox", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "vendored_tree", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "vendored_runner", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "install_namespace_required", kind: Kind::Notice, raised: Raised::Here("main.rs"), documented_in: &["conformance/README.md"] },
    Code { code: "sandbox_home_unavailable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    // A namespace limit is a threshold, so at enough concurrency bwrap cannot start and
    // every step after it fails the same way. Keyed on the bwrap prefix only after a
    // re-probe agrees, so a tree that prints the prefix on a healthy host buys nothing.
    Code { code: "sandbox_unavailable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "dependency_install_failed", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "dependency_spec_rejected", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    // Emitted by this binary and by the engine, and in no row until the two-sided check below
    // was written: the corpus has carried the string in rows for as long as the plan has, which is
    // the defect the table exists to catch - a code a reader can route on and the table cannot name.
    Code { code: "dependencies_unavailable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "protocol_not_supported", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "test_collection_failed", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "test_command_refused", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    // The declaration judge's four. They were emitted for as long as the judge existed and the
    // table never had a row for any of them: the judge returned the code as a formatted String,
    // so there was no literal for the raise-site check to find and no literal for the emit scan
    // to miss. The scan could not see them because the shape they were written in was invisible
    // to it, which is the failure the two-sided assertion exists to make loud.
    Code { code: "declaration_silent", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "declaration_foreign_ids", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "declaration_missing_file", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "declaration_contradicts", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    // Emitted with no row until the scan that looks the other way was written. All three are
    // correct in kind: two are refusals, one is a notice, and none was a decision left open -
    // only a row nobody had added.
    Code { code: "runner_reporter_unavailable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "public_surface_absent", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "published_development_key", kind: Kind::Notice, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "evidence_pipe_unavailable", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "toolchain_integrity", kind: Kind::Notice, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code { code: "public_surface_not_measured", kind: Kind::Refusal, raised: Raised::Here("main.rs"), documented_in: &[] },
    Code {
        code: "control_mutant_killed",
        kind: Kind::Refusal,
        raised: Raised::Here("main.rs"),
        documented_in: &["engine-rs/README.md", "conformance/README.md"],
    },
    // ── binding: a record that is wrong, and a record this binary cannot finish ──
    Code { code: "not_a_covenant_attestation", kind: Kind::Refusal, raised: Raised::Here("binding.rs"), documented_in: &[] },
    Code { code: "no_repository_url", kind: Kind::Refusal, raised: Raised::Here("binding.rs"), documented_in: &[] },
    Code { code: "expectation_required", kind: Kind::Refusal, raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "tree_id_unverified", kind: Kind::Refusal, raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code { code: "tree_id_mismatch", kind: Kind::Refusal, raised: Raised::Here("binding.rs"), documented_in: &["engine-rs/README.md"] },
    Code {
        code: "signer_recovery_not_supported",
        kind: Kind::Refusal,
        raised: Raised::Here("binding.rs"),
        documented_in: &["engine-rs/README.md"],
    },
];

/// Identifiers this crate's docs put in backticks: the functions, modules,
/// parameters, fixtures and literals its own source names, plus the one dependency
/// crate a sentence mentions.
///
/// Checked rather than asserted: every word here has to appear in a file under
/// `src/` outside a comment, so a rename cannot leave an entry behind that the docs
/// no longer explain. The flat list this replaced held `score_tree`, which the
/// module docs named and no function of this crate has.
const NOT_A_CODE_IDENTIFIERS: &[&str] = &[
    // functions, modules and fields of this crate
    "binding",
    "callable_names",
    "command_path",
    "finish",
    "hash_tree",
    "is_true",
    "test_substance",
    "verify",
    // parameters and locals a doc sentence quotes by name
    "hay",
    "i",
    "name",
    "start",
    "text",
    "word",
    // a Solidity visibility word the surface counter looks for as a literal: no
    // reserved table here lists it, so the literal in the counter is the only thing
    // that can confirm the sentence still has a subject
    "external",
    // a dependency, the attribute it reads, and names of things in a tree
    "monorepo",
    "node_modules",
    // make's own file name, the lowercase one that reads as a code in the resolver's
    // doc comment. It is a name this crate's source has - it is a literal in
    // MAKE_FILES - which is what this list is checked against, so it cannot rot into
    // an exemption for a word nothing names any more.
    "makefile",
    "serde_json",
    "skip_serializing_if",
];

/// Language keywords the docs name in backticks, beside the tables that list them.
///
/// Checked: every word here is in one of the crate's three word tables -
/// `is_statement_word_in`, `control_flow_words` or `reserved_names` - for at least
/// one language this engine reads, so a word that leaves every table has to leave
/// this list with it.
const NOT_A_CODE_KEYWORDS: &[&str] = &[
    "async",
    "catch",
    "class",
    "co_yield",
    "const",
    "def",
    "else",
    "export",
    "final",
    "fn",
    "foreach",
    "func",
    "function",
    "go",
    "if",
    "implements",
    "interface",
    "let",
    "match",
    "new",
    "override",
    "package",
    "private",
    "protected",
    "public",
    // `return` is named by the statement tables' comment in main.rs: the word a line
    // opens with, which is what the leading position asks about.
    "return",
    "static",
    "try",
    "until",
    "when",
    "while",
    "yield",
];

/// Prose: backticked words that are neither a name in this crate nor a word any of
/// its tables lists, so nothing in the crate can check them beyond the sentence that
/// needs them. Each is listed with the sentence, and when the sentence goes the
/// entry goes with it: an entry no doc comment names fails
/// `every_entry_is_named_by_a_doc_comment`.
const NOT_A_CODE_PROSE: &[&str] = &[
    // C's other reserved words, named by the C table's comment as the ones it leaves
    // out. They are keywords of a language this engine reads and no table here lists
    // them, which is exactly what that comment says.
    "auto",
    // "`export` and `default` are deliberately not here" - the module keywords the
    // modifier lists refuse to treat as modifiers. No table in this crate lists
    // `default`, because no language it reads reserves it as a name.
    "default",
    // "`echo -o calc_test` is refused" - the example program name in the Makefile
    // rule's doc comment, not a code.
    "calc_test",
    // "`include_str` embeds it" - the Rust macro named in the bind-list comment, not
    // a refusal code.
    "include_str",
    // "pushed onto `refusals`" - the field name on the result document, named in the
    // Notice comment to say what the notices are not, not a code.
    "refusals",
    // The field the notices moved to, named in the same comment: `notices` is what a
    // limited run reports and `refusals` is what a declined one reports.
    "notices",
    // The two values `BuildDiagnostic` can take, named in its doc comment and in the
    // test that pins them. They are a classifier's answers, not refusal codes.
    "environment",
    // "its own `cc` script satisfies this rule with no compiler at all" - the
    // compiler name in the Makefile rule's residual, not a code.
    "cc",
    "inline",
    "register",
    "signed",
    "unsigned",
    "volatile",
    // "A function called `filter` or `map` is in no list: neither is a keyword
    // anywhere" - the examples that make the point.
    "filter",
    // "Whether `line` is a bare method name whose parameter list wrapped" - the
    // subject of the helper, which is a word of prose rather than a name here.
    "line",
    "map",
    // "A `make test` target is accepted only when its recipe builds a program and
    // then runs it" - `test` here is a Makefile target, not a code.
    "test",
    // "`loop`, `when`, `until` and `foreach` are reserved in some languages read
    // here": `loop` is Rust's, and a Rust `loop` takes no head, so no table lists it.
    "loop",
    // "`app.use(function (req, res, next) {` is a call whose last argument is a
    // function" - the member-access example the dot rule was written for.
    "use",
    // "`get default () {` falls through to the typed shape" - JavaScript's accessor
    // keyword, named as the line that is refused. It is a keyword of a language this
    // reads and not a refusal code; the same reason `default` is above.
    "get",
    // "a module of `assert_eq!(1, 1)` proves nothing" - Rust's assertion macro, named
    // in the coupling rule's comment as the shape that earns no credit. A macro, not
    // a refusal code.
    "assert_eq",
];

#[cfg(test)]
mod tests {
    use super::*;

    /// The three lists with their names, so a failure says which one to edit.
    fn not_a_code_lists() -> [(&'static str, &'static [&'static str]); 3] {
        [
            ("NOT_A_CODE_IDENTIFIERS", NOT_A_CODE_IDENTIFIERS),
            ("NOT_A_CODE_KEYWORDS", NOT_A_CODE_KEYWORDS),
            ("NOT_A_CODE_PROSE", NOT_A_CODE_PROSE),
        ]
    }

    fn is_not_a_code(word: &str) -> bool {
        not_a_code_lists().iter().any(|(_, words)| words.contains(&word))
    }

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

    /// Every code the binary EMITS has a row.
    ///
    /// The other two tests read the table and check it against the source: a row must have an
    /// emitter, and a row that names a doc must be named by it. Neither looks the other way -
    /// at a code the source writes that the table has never heard of - so a code could be filed
    /// into a compared reason and be invisible to every check here. It happened: the binary
    /// emitted `test_command_refused` on a second path, and `runner_reporter_unavailable`,
    /// `public_surface_absent` and `published_development_key` were in no row at all.
    ///
    /// Two numbers, and the second is the point: a code assembled at run time cannot be found
    /// by a scan, so a count of unlisted codes without a count of built sites presents a floor
    /// as a total. Both are printed by the check below and both are asserted here.
    #[test]
    fn every_emitted_code_has_a_row() {
        let source = source_of("main.rs");
        // Set equality, both directions, and no floor. A floor is hand-edited at exactly the
        // moment blindness is introduced - raise it and a blinded scan passes, lower it and a
        // code can vanish - and it says nothing about a row that claims an emitter the source no
        // longer has. Comparing the two sets names the difference instead, so a site that goes
        // blind fails unless its row is deleted in the same change.
        let scanned: std::collections::BTreeSet<String> = codes_in(&source).into_iter().collect();
        let tabled: std::collections::BTreeSet<String> = CODES
            .iter()
            .filter(|c| matches!(c.raised, Raised::Here("main.rs")))
            .map(|c| c.code.to_string())
            .collect();
        let unlisted: Vec<&String> = scanned.difference(&tabled).collect();
        let unraised: Vec<&String> = tabled.difference(&scanned).collect();
        assert!(
            unlisted.is_empty(),
            "these codes are emitted in src/main.rs and have no row: {}",
            unlisted.iter().map(|c| c.as_str()).collect::<Vec<_>>().join(", ")
        );
        // The other direction, and it is where the honesty is. Eleven rows are raised in a shape
        // the scan does not read - a match arm, a tuple in the fetch mapping, an assignment to
        // run.host_code - so the difference is compared against a named list rather than asserted
        // empty. A new emitter shape lands in the difference and this reds until someone either
        // teaches CODE_EMITTERS the shape or writes the code into the list, which is what stops
        // the next emitter from being the next blindness. The list is also compared the other way:
        // a code it excuses that the scan can now read is a stale excuse.
        let unread: std::collections::BTreeSet<&str> = SITES_THE_SCAN_CANNOT_READ.iter().copied().collect();
        let unexpected: Vec<&str> = unraised.iter().map(|c| c.as_str()).filter(|c| !unread.contains(c)).collect();
        let stale: Vec<&str> = unread.iter().copied().filter(|c| !unraised.iter().any(|u| u.as_str() == *c)).collect();
        assert!(
            unexpected.is_empty(),
            "these rows say src/main.rs raises them and neither a literal the scan reads nor SITES_THE_SCAN_CANNOT_READ accounts for the site: {} - add the shape to CODE_EMITTERS, or the code to the list with the reason",
            unexpected.join(", ")
        );
        assert!(
            stale.is_empty(),
            "these codes are listed as having a site the scan cannot read, and it reads it now: {} - remove them from the list",
            stale.join(", ")
        );
        // A code assembled at run time has no literal for either set to compare, so the equality
        // above is silent about it in both directions and this count is what covers it. A site
        // whose code is built is a red rather than a line: while it was a line the two Box::leak
        // sites were there, hiding four codes, and the check reported that as a count.
        // A site that chooses its code at run time cannot be read by any matcher, however wide,
        // so it is listed by line with the reason rather than asserted away. The list is checked
        // in both directions: an unlisted built site reds, and so does an entry whose site is no
        // longer built - which is what stops it becoming a place to put inconvenient failures.
        let built = built_code_sites(&source);
        let listed: std::collections::BTreeSet<usize> =
            BUILT_SITES_THAT_ARE_STRUCTURALLY_UNREADABLE.iter().map(|(line, _)| *line).collect();
        let unexplained: Vec<String> = built
            .iter()
            .filter(|(line, _)| !listed.contains(line))
            .map(|(line, text)| format!("line {line}: {text}"))
            .collect();
        let stale_sites: Vec<usize> = listed.iter().copied().filter(|line| !built.iter().any(|(l, _)| l == line)).collect();
        assert!(
            unexplained.is_empty(),
            "{} site(s) in src/main.rs build the code string instead of writing it: {}; write the code where it is raised, so the scan can see it, or list the line as structurally unreadable with its reason",
            unexplained.len(),
            unexplained.join(" | ")
        );
        assert!(
            stale_sites.is_empty(),
            "these lines are listed as structurally unreadable built sites and no code is built there now: {stale_sites:?} - remove them"
        );
        let refusals = CODES.iter().filter(|c| c.kind == Kind::Refusal).count();
        let notices_n = CODES.iter().filter(|c| c.kind == Kind::Notice).count();
        println!(
            "codes: {refusals} refusals, {notices_n} notices, 0 gates, {} with no row, {} row(s) naming main.rs with no literal, {} site(s) where the code is built rather than written",
            unlisted.len(),
            unraised.len(),
            built.len()
        );
    }

    /// Built sites the scan cannot read however wide the matcher is, by line, with the reason.
    ///
    /// This is not "ignore this failure". A site belongs here when the code it files is decided by
    /// the run rather than written, so there is no literal for a scan to compare in either
    /// direction - and the entry is a claim that is checked: the line must still be a built site,
    /// and a built site that is not listed reds. A site that is merely inconvenient does not
    /// qualify, and the type change in the follow-up item retires this one rather than tidying it.
    const BUILT_SITES_THAT_ARE_STRUCTURALLY_UNREADABLE: &[(usize, &str)] = &[(
        4466,
        "chosen at run time from Run.host_code: host_code.unwrap_or(\"sandbox_home_unavailable\") - the code value the emitter is given is a parameter, so no matcher reaches it; the type change (emitters take the code value) retires it",
    )];

    /// Rows whose raise site is a shape this scan does not read.
    ///
    /// Not an excuse list for missing rows - every one of these is emitted, and the scan finds
    /// the literal when it is pointed at the shape. It is the record of which shapes are still
    /// unread, so that adding an emitter is a decision rather than a blindness: a new one lands
    /// in the difference and the check above reds.
    ///
    ///   brief_not_supported, ecosystem_not_supported, tree_command_during_fetch  - match arms
    ///     in the job-routing code, where the arm's value is the code
    ///   commit_invalid, commit_not_found, repo_unreachable, repo_url_invalid  - a match over a
    ///     git failure that yields a tuple whose first element is the code
    ///   ecosystem_toolchain_missing, ecosystem_toolchain_too_old, protocol_not_supported,
    ///     evidence_pipe_unavailable  - assigned to a Run field rather than written at a raise
    ///     site: `run.host_code = Some("...")`
    const SITES_THE_SCAN_CANNOT_READ: &[&str] = &[
        "brief_not_supported",
        "ecosystem_not_supported",
        "tree_command_during_fetch",
        "commit_invalid",
        "commit_not_found",
        "repo_unreachable",
        "repo_url_invalid",
        "ecosystem_toolchain_missing",
        "ecosystem_toolchain_too_old",
        "protocol_not_supported",
        "evidence_pipe_unavailable",
    ];

    /// Lines in `source` where a code is built at the raise site rather than written as a
    /// literal, with their line numbers.
    ///
    /// One rule rather than a list of shapes: the first character after `code:` decides. A quote
    /// is a literal the scan can see; anything else - an identifier, `format!`, `concat!`,
    /// `String::from`, `Box::leak` - is a site that assembles the string at run time, and the
    /// five shapes are five instances of that one fact rather than five patterns to keep in step.
    ///
    /// A shape this rule does not see, recorded rather than discovered later: a shorthand field
    /// (`Refusal { code, .. }`) writes no `code:` at all, so a site that chose its code into a
    /// local and passed it on would be invisible here. No such site exists in the file today, and
    /// the follow-up item that makes emitters take the code value removes the shape.
    ///
    /// Two exclusions, and both are there because a widened matcher would otherwise count prose:
    /// a comment line, and a `code:` that sits inside a string on its line, which is a sentence
    /// that mentions the shape rather than a site that is one.
    fn built_code_sites(source: &str) -> Vec<(usize, String)> {
        let mut found: Vec<(usize, String)> = Vec::new();
        for (index, line) in source.lines().enumerate() {
            if line.trim_start().starts_with("//") {
                continue;
            }
            let bytes = line.as_bytes();
            let mut from = 0usize;
            while let Some(at) = line[from..].find("code:") {
                let pos = from + at;
                let boundary = pos == 0 || !ident_byte(bytes[pos - 1]);
                let inside_a_string = line[..pos].bytes().filter(|b| *b == b'"').count() % 2 == 1;
                let after = line[pos + "code:".len()..].trim_start();
                // A declaration is not a site: `code: &'static str` in a signature, or a `let`
                // with a type annotation, writes a type where a value would be. The first
                // character after the colon separates the three - a quote is a literal, an
                // ampersand or a lifetime is a declaration, and anything else is a value this
                // scanner cannot read.
                let declaration = after.starts_with("&'") || after.starts_with("&str") || after.starts_with('\'');
                if boundary && !inside_a_string && !declaration && !after.starts_with('"') {
                    found.push((index + 1, line.trim().to_string()));
                    break; // one report per line is enough to point at it
                }
                from = pos + "code:".len();
            }
        }
        found
    }

    /// The built-site scanner, in both directions.
    ///
    /// Five positives, one per shape that can build a code, each asserted to be counted - and
    /// four negatives, each asserted not to be. A false built site is a red with no unlisted code
    /// behind it, which is debugged as if it were one; the bwrap matcher's six strings are the
    /// same lesson.
    #[test]
    fn the_built_site_scanner_sees_each_shape_and_no_prose() {
        for line in [
            "    refusals.push(Refusal { code: SOME_CODE, detail: String::new(), path: None, line: None });",
            "        code: format!(\"{}_missing\", what),",
            "        code: &format!(\"x\"),",
            "        code: concat!(\"a\", \"b\"),",
            "        code: String::from(\"x\"),",
            "        code: Box::leak(\"x\".to_string().into_boxed_str()),",
        ] {
            assert_eq!(
                built_code_sites(line).len(),
                1,
                "`{line}` builds a code at a raise site and the scanner did not count it"
            );
        }
        for line in [
            "        code: \"literal_code\",",
            "    // the arm writes code: format!(\"{}\", x) today, and should not",
            "/// a refusal whose `code:` field is built rather than written",
            "    let detail = \"the refusal code: none was filed\";",
        ] {
            assert!(
                built_code_sites(line).is_empty(),
                "`{line}` is not a built raise site and the scanner counted it"
            );
        }
    }

    /// A deliberately unlisted code proves the scan fires.
    ///
    /// The fixture is a source line shaped like an emitter, not a real one: adding a real
    /// unlisted code to main.rs to test the test would ship the defect the test exists to
    /// catch.
    #[test]
    fn the_scan_fires_on_an_emitted_code_with_no_row() {
        let found = codes_in(r#"Refusal { code: "a_code_no_row_mentions", detail: String::new(), path: None, line: None }"#);
        assert_eq!(found, vec!["a_code_no_row_mentions".to_string()]);
        let listed: Vec<&Code> = CODES.iter().filter(|c| found.iter().any(|f| f == c.code)).collect();
        assert!(listed.is_empty(), "the fixture code is in the table, so this proves nothing");
    }

    /// The codes written as literals in a source text, deduplicated.
    fn codes_in(source: &str) -> Vec<String> {
        let mut found: Vec<String> = Vec::new();
        // Two shapes, because a code is written two ways in this file: as a struct field, and as
        // an argument to one of the calls that files one. The scan read only the first, so the
        // sixteen codes filed through `inconclusive_with` and its siblings had rows and no site
        // the scan could see - and the floor of 16 looked right only because it happened to equal
        // the number of codes that do use the field. A number that looks correct because two
        // different things have the same value is the finding, more than the sixteen are.
        for field in ["code: \"", "host_code: Some(\""] {
            for (i, _) in source.match_indices(field) {
                let rest = &source[i + field.len()..];
                if let Some(end) = rest.find('"') {
                    push_code(&mut found, &rest[..end]);
                }
            }
        }
        for (call, position) in CODE_EMITTERS {
            for (i, _) in source.match_indices(call) {
                if let Some(argument) = call_argument(&source[i + call.len()..], *position) {
                    push_code(&mut found, &argument);
                }
            }
        }
        found
    }

    fn push_code(found: &mut Vec<String>, code: &str) {
        if !code.is_empty() && code.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
            if !found.iter().any(|f| f == code) {
                found.push(code.to_string());
            }
        }
    }

    /// The calls that file a code, and which argument of theirs is the code, counted from zero
    /// as the arguments are written.
    ///
    /// A list, and the weakness of a list is stated rather than hidden: a new call shape is
    /// invisible to this scan. What makes that a decision rather than a blindness is the
    /// equality in every_emitted_code_has_a_row - a row whose site this scan cannot see is a
    /// difference, so adding an emitter means adding it here or the check reds.
    const CODE_EMITTERS: &[(&str, usize)] = &[
        ("inconclusive_with(", 3),
        ("inconclusive_with_metrics(", 2),
        ("note_host_failure_with(", 1),
    ];

    /// One argument of a call, as written, with `Some(...)` unwrapped.
    ///
    /// Top-level commas only: a nested call's arguments are not this call's arguments, and a
    /// comma inside a string is not a separator.
    fn call_argument(rest: &str, position: usize) -> Option<String> {
        let mut depth = 0i32;
        let mut in_string = false;
        let mut argument = String::new();
        let mut index = 0usize;
        for ch in rest.chars() {
            match ch {
                '"' => in_string = !in_string,
                '(' | '[' | '{' if !in_string => depth += 1,
                ')' | ']' | '}' if !in_string => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                ',' if !in_string && depth == 0 => {
                    if index == position {
                        return literal_in(&argument);
                    }
                    index += 1;
                    argument.clear();
                    continue;
                }
                _ => {}
            }
            if index == position {
                argument.push(ch);
            }
        }
        if index == position {
            return literal_in(&argument);
        }
        None
    }

    /// The string literal an argument is, when it is one - `"x"` or `Some("x")`.
    fn literal_in(argument: &str) -> Option<String> {
        let start = argument.find('"')?;
        let rest = &argument[start + 1..];
        let end = rest.find('"')?;
        Some(rest[..end].to_string())
    }

    /// Emitted codes with no row, and the sites whose code is built rather than written.
    fn emitted_without_row() -> (Vec<String>, usize) {
        let source = source_of("main.rs");
        let unlisted: Vec<String> = codes_in(&source)
            .into_iter()
            .filter(|c| !CODES.iter().any(|row| row.code == c))
            .collect();
        let built = source.matches("code: Box::leak(").count();
        (unlisted, built)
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
                    if is_not_a_code(&word) {
                        continue;
                    }
                    match CODES.iter().find(|row| row.code == word) {
                        Some(Code { raised: Raised::Here(_), .. }) => {}
                        Some(Code { raised: Raised::Elsewhere(site), .. }) => panic!(
                            "`{word}` is named in {file}'s docs but raised by {site}, not here: a doc comment is not an emitter"
                        ),
                        None => panic!(
                            "`{word}` reads like a refusal code in {file}'s docs, but no row in CODES names it: either it is not a code (add it to one of the three NOT_A_CODE lists) or it is a promise nothing keeps"
                        ),
                    }
                }
            }
        }
    }

    /// The gap the split closes: nothing used to check that an entry is not a
    /// refusal code, so a code could be excused from the doc scan by being declared
    /// not a code at all.
    #[test]
    fn no_entry_is_a_refusal_code() {
        let sources: Vec<String> = module_files().iter().map(|file| source_of(file)).collect();
        for (list, words) in not_a_code_lists() {
            for word in words {
                assert!(
                    !CODES.iter().any(|row| row.code == *word),
                    "`{word}` is in {list} and is a row in CODES: a refusal code is never a word to excuse"
                );
                // "Not a code" is stronger than "not a registered code". An entry
                // raised in a refusal position and never added to CODES would pass
                // the check above, because the raise site is a string literal
                // outside a comment and a doc line naming it satisfies the doc test
                // - which is the shape of the bug this file exists to catch. So an
                // entry cannot appear where a refusal code is delivered.
                for source in &sources {
                    for position in [
                        format!("code: \"{word}\""),
                        format!("Err(\"{word}:"),
                        format!("Err(format!(\"{word}:"),
                    ] {
                        assert!(
                            !source.contains(&position),
                            "`{word}` is in {list} and is raised as a refusal at `{position}`: an excused word is not a code at all"
                        );
                    }
                }
            }
        }
    }

    /// One list, one entry: the flat list this replaced held `co_yield` twice.
    #[test]
    fn no_word_is_listed_twice() {
        let mut seen: Vec<&str> = Vec::new();
        for (list, words) in not_a_code_lists() {
            for word in words {
                assert!(!seen.contains(word), "`{word}` is listed twice, the second time in {list}");
                seen.push(word);
            }
        }
    }

    /// An identifier the docs name has to be one this crate has: a name that
    /// survives only in a doc comment is the stale-identifier bug, and `score_tree`
    /// is the entry this check was written for.
    #[test]
    fn every_identifier_is_named_by_the_crate_source() {
        for word in NOT_A_CODE_IDENTIFIERS {
            assert!(
                module_files().iter().any(|file| names_outside_comments(&source_of(file), word)),
                "`{word}` is listed as an identifier, and no file under src/ names it outside a comment"
            );
        }
    }

    /// Whether `source` names `word` anywhere but in a comment. A name the code no
    /// longer has, and only a sentence still uses, is what this refuses to count.
    fn names_outside_comments(source: &str, word: &str) -> bool {
        source.lines().any(|line| {
            let code = line.trim_start();
            if code.starts_with("//") {
                return false;
            }
            let bytes = code.as_bytes();
            let mut from = 0usize;
            while let Some(at) = code[from..].find(word) {
                let start = from + at;
                let end = start + word.len();
                let before = start == 0 || !ident_byte(bytes[start - 1]);
                let after = end == bytes.len() || !ident_byte(bytes[end]);
                if before && after {
                    return true;
                }
                from = end;
            }
            false
        })
    }

    fn ident_byte(byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || byte == b'_'
    }

    /// The languages this engine reads, so a keyword has one to be asked about.
    const LANGS: &[&str] = &[
        "c", "h", "cpp", "js", "mjs", "cjs", "jsx", "ts", "tsx", "mts", "cts", "java", "kt",
        "cs", "go", "rs", "py", "rb", "php", "sol",
    ];

    /// A keyword the docs name has to be one a table lists, for some language here:
    /// the statement words, the control-flow words, or the reserved names. A word
    /// that leaves every table is prose, and belongs in the list that says so.
    #[test]
    fn every_keyword_is_in_a_table() {
        for word in NOT_A_CODE_KEYWORDS {
            assert!(
                LANGS.iter().any(|ext| {
                    crate::is_statement_word_in(word, ext)
                        || crate::is_control_word_in(word, ext)
                        || crate::is_reserved_name(word, ext)
                }),
                "`{word}` is listed as a keyword, and no table in this crate lists it for a language it reads"
            );
        }
    }

    /// No entry without a sentence. A word no doc comment names is a claim nothing
    /// checks, which is what the flat list had grown into.
    #[test]
    fn every_entry_is_named_by_a_doc_comment() {
        let mut named: Vec<String> = Vec::new();
        for file in module_files() {
            for line in source_of(&file).lines() {
                let trimmed = line.trim_start();
                if trimmed.starts_with("//!") || trimmed.starts_with("///") {
                    named.extend(code_words(trimmed));
                }
            }
        }
        for (list, words) in not_a_code_lists() {
            for word in words {
                assert!(
                    named.iter().any(|found| found == word),
                    "`{word}` is in {list}, and no doc comment in this crate names it: an entry no sentence needs is a claim nothing checks"
                );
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
