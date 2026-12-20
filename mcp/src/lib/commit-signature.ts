/**
 * Did this commit come from the key the attestation names?
 *
 * A submission names a commit, a repository and a commit key. The escrow checks
 * that the worker signed the attestation; this checks the other half, that the
 * commit itself was made with the key the attestation fingerprints. Without it a
 * worker can attest any public repository at any commit and sign the attestation
 * with their own wallet, which proves who submitted it and nothing about who
 * wrote it.
 *
 * The verification runs against the key the attestation carries, never against
 * the machine's keyring: `git verify-commit` reads whatever keys the host happens
 * to trust, so a verifier that used it would accept a commit signed by any key in
 * its own keychain.
 */
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Hex } from "viem";

/** 1 OpenPGP, 2 SSH. Mirrors KEY_SCHEME in deliverable.ts and the attestation. */
// Two places carry these numbers: this one, and KEY_SCHEME in
// contracts/test/helpers/attestation.cjs, which the Solidity job cannot import
// from here. mcp/test/scheme-constants.test.ts asserts they are equal, so a new
// scheme is added in both places or that check fails.
export const SIGNATURE_SCHEMES = { openpgp: 1, ssh: 2 } as const;

export interface CommitSignature {
  scheme: number;
  /** The armored signature exactly as git stored it. */
  armor: string;
}

const SSH_ARMOR = "-----BEGIN SSH SIGNATURE-----";
const PGP_ARMOR = "-----BEGIN PGP SIGNATURE-----";

/**
 * The commit object as git stores it: headers, a blank line, then the message.
 * The `gpgsig` header holds the signature and is not part of what was signed.
 */
export function readCommitObject(repoDir: string, commit: string): { payload: string; signature: string | null } {
  const result = spawnSync("git", ["-C", repoDir, "cat-file", "commit", commit], {
    encoding: "utf-8",
    timeout: 15000,
  });
  if (result.status !== 0) {
    throw new Error(`cannot read commit ${commit}: ${(result.stderr || "").trim() || "git cat-file failed"}`);
  }
  const object = result.stdout;
  const split = object.indexOf("\n\n");
  const headerBlock = split === -1 ? object : object.slice(0, split);
  const message = split === -1 ? "" : object.slice(split + 2);

  const lines = headerBlock.split("\n");
  const kept: string[] = [];
  const signatureLines: string[] = [];
  let inSignature = false;
  for (const line of lines) {
    if (inSignature) {
      if (line.startsWith(" ")) {
        signatureLines.push(line.slice(1));
        continue;
      }
      inSignature = false;
    }
    if (line.startsWith("gpgsig")) {
      inSignature = true;
      const inline = line.slice("gpgsig".length).trim();
      if (inline) signatureLines.push(inline);
      continue;
    }
    kept.push(line);
  }

  const signature = signatureLines.length ? signatureLines.join("\n") + "\n" : null;
  // The signed payload is the object with the signature header removed. The
  // message keeps its own trailing newline, which git includes in the signature.
  return { payload: kept.join("\n") + "\n\n" + message, signature };
}

export function schemeOf(armor: string): number {
  if (armor.startsWith(SSH_ARMOR)) return SIGNATURE_SCHEMES.ssh;
  if (armor.startsWith(PGP_ARMOR)) return SIGNATURE_SCHEMES.openpgp;
  throw new Error("the commit is signed with a format this verifier does not know");
}

/**
 * Verify a commit's signature against the key material the attestation carries.
 * Throws with the verifier's own words when it does not check out.
 */
export function verifyCommitSignature(input: {
  repoDir: string;
  commit: string;
  keyMaterial: Hex;
  keyScheme: number;
}): void {
  const { payload, signature } = readCommitObject(input.repoDir, input.commit);
  if (!signature) {
    throw new Error(`commit ${input.commit} carries no signature, so its author cannot be checked`);
  }
  const scheme = schemeOf(signature);
  if (scheme !== input.keyScheme) {
    throw new Error(
      `the attestation names signature scheme ${input.keyScheme} but the commit is signed with scheme ${scheme}`
    );
  }

  const key = Buffer.from(input.keyMaterial.replace(/^0x/, ""), "hex").toString("utf-8").trim();
  if (!key) throw new Error("the attestation carries no key material");

  const dir = mkdtempSync(join(tmpdir(), "covenant-sig-"));
  try {
    writeFileSync(join(dir, "payload"), payload);
    writeFileSync(join(dir, "signature"), signature);

    if (scheme === SIGNATURE_SCHEMES.ssh) {
      // One principal, one key, namespaced to git. The key comes from the
      // attestation, so nothing in the host's ~/.ssh can make this pass.
      writeFileSync(join(dir, "allowed_signers"), `covenant namespaces="git" ${key}\n`);
      const result = spawnSync(
        "ssh-keygen",
        ["-Y", "verify", "-f", join(dir, "allowed_signers"), "-I", "covenant", "-n", "git", "-s", join(dir, "signature")],
        { input: payload, encoding: "utf-8", timeout: 15000 }
      );
      if (result.error) throw new Error(`ssh-keygen is not available: ${result.error.message}`);
      if (result.status !== 0) {
        throw new Error(
          `commit ${input.commit} is not signed by the key the attestation names: ${(result.stderr || "").trim() || "signature refused"}`
        );
      }
      return;
    }

    if (scheme === SIGNATURE_SCHEMES.openpgp) {
      const home = join(dir, "gnupg");
      const imported = spawnSync("gpg", ["--homedir", dir, "--batch", "--import"], {
        input: key,
        encoding: "utf-8",
        timeout: 15000,
      });
      if (imported.error) throw new Error(`gpg is not available: ${imported.error.message}`);
      if (imported.status !== 0) {
        throw new Error(`the attestation's OpenPGP key could not be read: ${(imported.stderr || "").trim()}`);
      }
      const result = spawnSync(
        "gpg",
        ["--homedir", dir, "--batch", "--no-tty", "--verify", join(dir, "signature"), join(dir, "payload")],
        { encoding: "utf-8", timeout: 15000 }
      );
      if (result.status !== 0) {
        throw new Error(
          `commit ${input.commit} is not signed by the key the attestation names: ${(result.stderr || "").trim() || "signature refused"}`
        );
      }
      void home;
      return;
    }

    throw new Error(`signature scheme ${scheme} is not supported`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
