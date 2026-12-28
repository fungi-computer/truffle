#!/bin/sh
# The Files port cases from a checkout on a Mac that has only Bun. It installs
# and builds what the cases import, then runs them; the nightly Mac proof runs
# the same cases through test:files:macos on a full checkout.
set -eu
cd "$(dirname "$0")/../../.."
# pnpm runs on Bun here and needs the Node.js 22.13 API level.
if ! bun -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'; then
  echo "Bun $(bun --version) is too old for this proof: pnpm 11.24.0 needs a newer one. Run bun upgrade, or put a newer bun first on PATH." >&2
  exit 1
fi
pnpm() { bunx --bun pnpm@11.24.0 "$@"; }
pnpm install --frozen-lockfile --filter '@fungi.computer/truffle...'
pnpm --filter '@fungi.computer/truffle^...' run build

# A checkout without a native build has no digest module. These cases run no
# native binary, so an empty one stands in and is removed again: left behind, it
# would make the next package build skip build:native.
digests="$PWD/runtimes/local/src/private-local-native-digests.js"
if [ ! -f "$digests" ]; then
  trap 'rm -f "$digests"' EXIT
  echo 'export const nativeDigests = Object.freeze({});' >"$digests"
fi

cd runtimes/local
# Unix socket paths are short, and the default macOS temporary folder is not.
if [ -d /private/tmp ]; then export TMPDIR=/private/tmp; fi
bun test --timeout=60000 ./test/private-invocation-files.test.ts
