/**
 * Write a recorded artifact so that its final path is never a partial file.
 *
 * Every file this harness records - the conformance golden, the binding and evidence vectors,
 * the mutation results - is read back later and believed. A write in place is not atomic: an
 * interrupted process leaves a file that is shorter than the one before it, and a shorter
 * golden is not a broken golden, it is a smaller one that everything downstream then agrees
 * with. Git caught this class of failure for its own objects tonight - two corrupt loose
 * objects - because git verifies hashes on read. Nothing else in this pipeline does, so the
 * write has to make the truncated state unrepresentable instead.
 *
 * The bytes go to a sibling path in the same directory (rename is only atomic within a
 * filesystem) and the final path is replaced by rename. A reader therefore sees either the
 * previous complete file or the new complete file, never a prefix of either.
 */
import { renameSync, writeFileSync } from "node:fs";

export function writeFileAtomic(path, data) {
  const partial = `${path}.partial`;
  writeFileSync(partial, data);
  renameSync(partial, path);
}
