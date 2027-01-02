/**
 * A clean export of a working tree: the files a checkout would contain, and nothing a
 * build or an install left behind.
 *
 * Calibration used to score this repository's working copy in place. That copy carried a
 * stale `target/` from a local build, the secrets gate read it, and three findings were
 * recorded against the protocol's own tree. The gate was right about what it read; the
 * input was dirty. A working copy is not a deliverable - it is a deliverable plus whatever
 * the developer's last command left in it - so the tree under test is now exported first.
 *
 * The file list is `git ls-files -co --exclude-standard`: tracked files plus untracked
 * files that .gitignore does not exclude. That is the set a checkout would reproduce, and
 * it is chosen over `git archive HEAD` on purpose - the branch under test is often not
 * committed yet, and an export that silently dropped uncommitted work would measure a
 * tree nobody is working on.
 *
 * A tracked file that is deleted in the working copy is not exported, because it is not
 * there. A symlink is not exported either: the scorer's walk skips symlinks, so exporting
 * one would only move a file the gate never reads.
 */
import { cpSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

/**
 * Copy the working tree at `from` into `to`, minus everything git ignores.
 *
 * `to` is cleared first: a previous export left in the same place would otherwise be
 * scored as part of this tree. A directory that git cannot answer for throws rather than
 * falling back to a filesystem copy - the fallback would export the dirty tree this
 * function exists to avoid.
 */
export function exportWorkingTree(from, to) {
  const listing = execFileSync("git", ["-C", from, "ls-files", "-z", "-co", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const listed = listing.split("\0").filter(Boolean);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  let copied = 0;
  const notFiles = [];
  for (const rel of listed) {
    const src = join(from, rel);
    let stat;
    try {
      stat = lstatSync(src);
    } catch {
      // Tracked and deleted in the working copy: the checkout would not have it either.
      notFiles.push(rel);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      notFiles.push(rel);
      continue;
    }
    const dest = join(to, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
    copied += 1;
  }
  return { copied, notFiles, listed: listed.length };
}
