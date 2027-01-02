#!/usr/bin/env bash
set -euo pipefail

: "${SOURCE_SHA:?Exact green product source SHA is required}"
: "${RUNNER_TEMP:?Disposable admitted runner directory is required}"
test "${GITHUB_ACTIONS:-}" = true
[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]
SOURCE_ROOT="$(pwd -P)"
test "$(git rev-parse HEAD)" = "$SOURCE_SHA"
test -z "$(git status --porcelain)"
test "$(node --version)" = v24.24.0
test "$(pnpm --version)" = 12.15.0
command -v rg >/dev/null
PROBE="${EVIDENCE_DIR:?Task proof root required}"
mkdir -p "$PROBE/package"
EVIDENCE="$PROBE"
export SOURCE_ROOT PROBE SOURCE_SHA EVIDENCE
export NODE_OPTIONS=--max-old-space-size=6144
unset GH_TOKEN GITHUB_TOKEN NPM_TOKEN NODE_AUTH_TOKEN

phase() {
  local label="$1" budget="$2"
  shift 2
  local status=0
  python3 - "$label" "$@" <<'PY'
import json, os, pathlib, sys, time
p=pathlib.Path(os.environ["EVIDENCE"])/"active-command.json"
temp=p.with_suffix(".tmp")
temp.write_text(json.dumps(dict(label=sys.argv[1], command=sys.argv[2:], active=True, startedAt=time.time()), indent=2)+"\n")
temp.replace(p)
PY
  timeout --signal=TERM --kill-after=15s "$budget" "$@" > "$EVIDENCE/$label.log" 2>&1 || status=$?
  python3 - "$label" "$status" "$@" <<'PY'
import json, os, pathlib, sys
path = pathlib.Path(os.environ["EVIDENCE"]) / "commands.jsonl"
with path.open("a") as output:
    output.write(json.dumps(dict(label=sys.argv[1], exitCode=int(sys.argv[2]), command=sys.argv[3:]))+"\n")
active=path.parent/"active-command.json"
row=json.loads(active.read_text())
row.update(active=False,exitCode=int(sys.argv[2]))
temp=active.with_suffix(".tmp")
temp.write_text(json.dumps(row,indent=2)+"\n")
temp.replace(active)
PY
  tail -n 12 "$EVIDENCE/$label.log"
  return "$status"
}

python3 - <<'PY'
import hashlib, json, os, pathlib, subprocess
p = pathlib.Path(os.environ["SOURCE_ROOT"])
meta = json.loads((p/"package.json").read_text())
assert meta["packageManager"].startswith("pnpm@12.15.0+sha512.")
receipt = dict(sourceSha=os.environ["SOURCE_SHA"], packageVersion=meta["version"],
               packageManager=meta["packageManager"], node=subprocess.check_output(["node","--version"],text=True).strip(),
               pnpm=subprocess.check_output(["pnpm","--version"],text=True).strip(),
               npm=subprocess.check_output(["npm","--version"],text=True).strip(),
               lockSha256=hashlib.sha256((p/"pnpm-lock.yaml").read_bytes()).hexdigest())
(pathlib.Path(os.environ["EVIDENCE"])/"source-toolchain.json").write_text(json.dumps(receipt,indent=2)+"\n")
PY

phase full-package-build 45m env OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=0 pnpm build:package
phase canonical-pack-and-tarball-check 8m node scripts/package-openclaw-for-docker.mjs \
  --skip-build --allow-unreleased-changelog \
  --output-dir "$PROBE/package" --output-name openclaw-candidate.tgz
TGZ="$PROBE/package/openclaw-candidate.tgz"
test -s "$TGZ"
sha256sum "$TGZ" > "$EVIDENCE/package.sha256"
tar -tzf "$TGZ" > "$EVIDENCE/package-members.txt"
tar -xOf "$TGZ" package/package.json > "$EVIDENCE/packed-package.json"
tar -xOf "$TGZ" package/dist/build-info.json > "$EVIDENCE/build-info.json"
python3 - <<'PY'
import json, os, pathlib
p = pathlib.Path(os.environ["EVIDENCE"])
b = json.loads((p/"build-info.json").read_text())
assert b.get("commit") == os.environ["SOURCE_SHA"], b
manifest = json.loads((p/"packed-package.json").read_text())
assert manifest.get("name") == "openclaw"
assert "./plugin-sdk/channel-contract" in manifest["exports"]
source = json.loads((pathlib.Path(os.environ["SOURCE_ROOT"])/"package.json").read_text())
assert manifest["exports"] == source["exports"], "packed public export map differs from reviewed source"
PY

CONSUMER="$RUNNER_TEMP/issue239353-package-consumer"
mkdir -p "$CONSUMER" "$RUNNER_TEMP/issue239353-package-home" "$RUNNER_TEMP/issue239353-package-state"
export HOME="$RUNNER_TEMP/issue239353-package-home"
export OPENCLAW_STATE_DIR="$RUNNER_TEMP/issue239353-package-state"
export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
printf '%s\n' '{"private":true,"type":"module"}' > "$CONSUMER/package.json"
phase installed-npm-consumer 8m npm install --prefix "$CONSUMER" --no-audit --no-fund "$TGZ"
INSTALLED="$CONSUMER/node_modules/openclaw"
test -f "$INSTALLED/openclaw.mjs"
phase installed-version 30s node "$INSTALLED/openclaw.mjs" --version
phase installed-help 45s node "$INSTALLED/openclaw.mjs" --help
phase installed-onboard-help 45s node "$INSTALLED/openclaw.mjs" onboard --help
phase installed-doctor-help 45s node "$INSTALLED/openclaw.mjs" doctor --help
phase consumer-type-prerequisite 30s python3 "$HARNESS_DIR/consumer-type-prerequisite.py" "$SOURCE_ROOT" "$CONSUMER" "$EVIDENCE"
cat > "$CONSUMER/scoped-edit-consumer.mts" <<'TS'
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
export function probe(context: ChannelMessageActionContext) {
  context.assertScheduledMessageEdit?.({ target: "synthetic-target", messageId: "42" });
}
TS
printf '%s\n' '{"files":["scoped-edit-consumer.mts"]}' > "$CONSUMER/tsconfig.json"
phase packed-feature-types 4m node "$SOURCE_ROOT/scripts/run-tsgo.mjs" \
  --noEmit --strict --module NodeNext --moduleResolution NodeNext --target ES2023 \
  --types node --typeRoots "$SOURCE_ROOT/node_modules/@types" \
  --project "$CONSUMER/tsconfig.json"
(
  cd "$CONSUMER"
  phase packed-sdk-import 45s node --input-type=module -e \
    'await import("openclaw/plugin-sdk/channel-contract"); await import("openclaw/plugin-sdk/session-store-runtime");'
)
cd "$SOURCE_ROOT"
git diff --exit-code > "$EVIDENCE/source-restoration.diff"
python3 - <<'PY'
import json, os, pathlib
p = pathlib.Path(os.environ["EVIDENCE"])
rows = [json.loads(line) for line in (p/"commands.jsonl").read_text().splitlines()]
assert rows and all(row["exitCode"] == 0 for row in rows)
(p/"package-proof.json").write_text(json.dumps(dict(sourceSha=os.environ["SOURCE_SHA"],
    gates=rows, acceptance="Installable artifact, declarations, packed consumer and CLI bootstrap only; NOT Gateway/live/local-patch preservation."),indent=2)+"\n")

PY
printf 'Package candidate: %s\nEvidence: %s\n' "$TGZ" "$EVIDENCE"
