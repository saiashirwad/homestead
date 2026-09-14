#!/usr/bin/env bash
set -euo pipefail

readonly repository='https://github.com/dmmulroy/herdr-ts-sdk.git'
readonly commit='77abbf81ac35407bc5138a8f4fe19f0833af4402'
readonly effect_version='4.0.0-rc.109'
readonly output='vendor/herdr-sdk-0.9.0-77abbf8-rc109.tgz'

readonly root="$(cd "$(dirname "$0")/.." && pwd)"
readonly temporary="$(mktemp -d "${TMPDIR:-/tmp}/homestead-herdr-sdk.XXXXXX")"

cleanup() {
  rm -rf "$temporary"
}
trap cleanup EXIT

git clone "$repository" "$temporary/sdk"
git -C "$temporary/sdk" checkout --detach "$commit"

EFFECT_VERSION="$effect_version" node --input-type=module --eval '
  import { readFile, writeFile } from "node:fs/promises";
  const path = process.argv[1];
  const packageJson = JSON.parse(await readFile(path, "utf8"));
  packageJson.dependencies.effect = process.env.EFFECT_VERSION;
  packageJson.dependencies["@effect/platform-node-shared"] = process.env.EFFECT_VERSION;
  await writeFile(path, `${JSON.stringify(packageJson, null, 2)}\n`);
' "$temporary/sdk/package.json"

(
  cd "$temporary/sdk"
  pnpm install --no-frozen-lockfile
  pnpm run build
  pnpm pack --pack-destination "$temporary/pack"
)

mkdir -p "$root/vendor"
mv "$temporary/pack/herdr-sdk-0.9.0.tgz" "$root/$output"
tar -tzf "$root/$output" | grep -qx 'package/LICENSE'
tar -tzf "$root/$output" | grep -qx 'package/dist/index.mjs'
shasum -a 256 "$root/$output"
