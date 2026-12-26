# The verifier's own JavaScript toolchain

`js-toolchain.tgz` is `node_modules` from an install of `jest@29`, `mocha@10` and
`vitest@3` with `--ignore-scripts`, taken on 26 December 2026:

    352 packages, 68 MB unpacked, 14 MB gzipped
    jest 29.7.0, mocha 10.8.2, vitest 3.2.7

The binary embeds this file and unpacks it into a verifier-owned directory the first
time a tree's declared test command needs one of those runners. It is here rather than
downloaded at score time for the reason the verifier exists: a runner fetched while
scoring is a runner the network and the moment chose, and a tree that ships no
`node_modules` would otherwise be unjudgeable.

Pinned versions are the point. A verdict produced with this toolchain can be traced to
the runner that produced it, and the row records the versions.

To refresh it: install the same three packages with `--ignore-scripts` in an empty
directory, `tar czf js-toolchain.tgz node_modules`, and update the numbers above and
the versions in `js_toolchain_versions()` in `main.rs`.
