import base64
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import time

BASE = "d66eb8ac9c0442e5c8dee1923a533d89d5c5561a"
NAME = "edits two owner-scoped General-topic messages without an inbound conversation or replacement sends"
FILES = [
    "src/cron/message-edit-targets.test.ts",
    "src/channels/plugins/message-action-dispatch.registry.test.ts",
    "extensions/telegram/src/action-runtime.test.ts",
    "src/cron/execution-context-admission.test.ts",
    "src/cron/service.jobs.test.ts",
    "src/cron/service.restart-delivery.test.ts",
    "src/cron/service/jobs-tool-policy.test.ts",
    "src/cron/service/jobs-validation.test.ts",
    "src/gateway/server-methods/cron-caller-scope.test.ts",
    "src/agents/tools/cron-tool.schema.test.ts",
    "src/agents/agent-tools.prefix-stability.test.ts",
]
SNAPROOT = "test/fixtures/agents/prompt-snapshots/codex-runtime-happy-path/"
SNAPS = [
    SNAPROOT + "telegram-direct-codex-message-tool.md",
    SNAPROOT + "discord-group-codex-message-tool.md.diff",
    SNAPROOT + "codex-dynamic-tools.telegram-direct.json",
]


def remove_edit_schema(value, removed, path=(), automations=False):
    if isinstance(value, dict):
        automations = automations or value.get("name") == "automations"
        result = {}
        for key, child in value.items():
            if automations and path[-2:] == ("properties", "job") and key == "properties" and isinstance(child, dict) and "messageEditTargets" in child:
                removed.append(child["messageEditTargets"])
                child = {k: v for k, v in child.items() if k != "messageEditTargets"}
            result[key] = remove_edit_schema(child, removed, path + (key,), automations)
        return result
    if isinstance(value, list):
        return [remove_edit_schema(v, removed, path, automations) for v in value]
    return value


def expected_red(exit_code, text):
    return (
        exit_code == 1
        and "Delegated Telegram message mutation requires a provider-observed binding to the exact current topic and account." in text
        and NAME in text
        and "Repository dependencies are missing" not in text
        and "Cannot find module" not in text
        and "ERR_MODULE_NOT_FOUND" not in text
    )


class HarnessSignal(Exception):
    def __init__(self, number):
        self.number = number
        super().__init__("external signal " + str(number))


def handle_signal(number, _frame):
    raise HarnessSignal(number)


def resources():
    result = {}
    try:
        result["procSelfCgroup"] = pathlib.Path("/proc/self/cgroup").read_text()
        relative = next(line.split(":", 2)[2] for line in result["procSelfCgroup"].splitlines() if line.startswith("0::"))
        directory = pathlib.Path("/sys/fs/cgroup") / relative.lstrip("/")
        for name in ("memory.events", "memory.events.local", "memory.current", "memory.peak", "memory.max", "memory.swap.max", "memory.pressure", "pids.current", "pids.events"):
            file = directory / name
            if file.is_file():
                result[name] = file.read_text()
    except (OSError, StopIteration) as error:
        result["readError"] = str(error)
    return result


def execute_command(args, output, env, seconds):
    process = subprocess.Popen(args, stdout=output, stderr=subprocess.STDOUT, env=env, start_new_session=True)
    timed_out = False
    interrupted = None
    try:
        code = process.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        timed_out = True
        code = 124
    except HarnessSignal as error:
        interrupted = error.number
        code = 128 + error.number
    finally:
        # Stop only this command's session, including descendants after its leader exits.
        # Ignore repeat termination only during the bounded cleanup window.
        previous = {sig: signal.signal(sig, signal.SIG_IGN) for sig in (signal.SIGTERM, signal.SIGINT)}
        try:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    return code, timed_out, interrupted


def main():
    root = pathlib.Path.cwd()
    evidence = pathlib.Path(os.environ["EVIDENCE_DIR"])
    evidence.mkdir(parents=True, exist_ok=True)
    sha = os.environ["SOURCE_SHA"]
    assert re.fullmatch("[0-9a-f]{40}", sha)
    env = {k: v for k, v in os.environ.items() if not any(x in k.upper() for x in ["TOKEN", "SECRET", "PASSWORD"])}
    env.update(OPENCLAW_VITEST_RUNTIME="node", NODE_OPTIONS="--max-old-space-size=6144", CI="true", CHECKOUT_BASE_SHA=BASE, CHECKOUT_HEAD_SHA=sha, PROTOCOL_SINCE_BASE_SHA=BASE)
    phase = os.environ.get("PROOF_PHASE", "runtime")
    assert phase in ("runtime", "static")
    start = time.monotonic()
    rows = []
    failures = []
    phases = []
    previous_elapsed = 0
    active = None
    interruption = None
    if phase == "static":
        prior = json.loads((evidence / "manifest.json").read_text())
        assert prior["sourceSha"] == sha and prior["harnessSha"] == os.environ["HARNESS_SHA"]
        rows = prior["commands"]
        failures = prior["requiredFailures"]
        phases = prior.get("phases", [])
        previous_elapsed = prior["elapsedSeconds"]
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, handle_signal)

    def save():
        receipt = {
            "sourceSha": sha, "featureBase": BASE, "harnessSha": os.environ["HARNESS_SHA"],
            "runId": os.environ.get("GITHUB_RUN_ID"), "runAttempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
            "commands": rows, "requiredFailures": failures,
            "missingRegressionCommands": ["regression-" + str(i).zfill(2) for i in range(1, len(FILES)+1) if "regression-" + str(i).zfill(2) not in {r["label"] for r in rows}],
            "elapsedSeconds": round(previous_elapsed + time.monotonic() - start, 2),
            "phase": phase, "phases": phases, "activeCommand": active,
            "interruptedSignal": interruption, "resources": resources(),
            "scope": "focused development proof only; no release/package/live acceptance",
        }
        temporary = evidence / "manifest.json.tmp"
        temporary.write_text(json.dumps(receipt, indent=2) + "\n")
        temporary.replace(evidence / "manifest.json")

    def run(label, args, seconds=120, required=True):
        log = evidence / (label + ".log")
        before = time.monotonic()
        remaining = max(1, int(3540 - (before - start)))
        nonlocal active
        active = dict(label=label, command=args, phase=phase, resourcesBefore=resources())
        save()
        with log.open("wb") as output:
            code, timed_out, interrupted = execute_command(args, output, env, min(seconds, remaining))
        rows.append(dict(label=label, command=args, exitCode=code, timeout=timed_out, interruptedSignal=interrupted, seconds=round(time.monotonic()-before, 2), resourcesBefore=active["resourcesBefore"], resourcesAfter=resources()))
        active = None
        if required and code:
            failures.append(label)
        save()
        print(label + ": exit " + str(code), flush=True)
        print(log.read_text(errors="replace")[-3000:], flush=True)
        if interrupted is not None:
            raise HarnessSignal(interrupted)
        if remaining <= 1:
            raise TimeoutError("focused proof total deadline exhausted")
        return code, log.read_text(errors="replace")

    def git(*args):
        return subprocess.check_output(["git", *args], text=True, env=env).strip()

    def restore():
        subprocess.run(["git", "restore", "--source", sha, "--worktree", "--", "."], env=env, check=True)
        assert git("rev-parse", "HEAD") == sha
        assert not git("diff", "--name-only")

    def capture_snapshots(label):
        dest = evidence / label
        dest.mkdir(exist_ok=True)
        for name in SNAPS:
            path = root / name
            if path.is_file():
                (dest / pathlib.Path(name).name).write_bytes(path.read_bytes())

    try:
        assert git("rev-parse", "HEAD") == sha
        assert git("merge-base", "--is-ancestor", BASE, sha) == ""
        assert not git("status", "--porcelain")
        package = json.loads(pathlib.Path("package.json").read_text())
        assert package["packageManager"].startswith("pnpm@12.15.0+sha512.")
        if phase == "static":
            run("changed-static-original", ["pnpm", "check:changed", "--base", BASE, "--head", sha], 1200)
            return int(bool(failures))
        run("node-version", ["node", "--version"], 10)
        run("pnpm-version", ["pnpm", "--version"], 10)
        run("ripgrep-version", ["rg", "--version"], 10)
        versions = {
            "node": subprocess.check_output(["node", "--version"], text=True).strip(),
            "pnpm": subprocess.check_output(["pnpm", "--version"], text=True).strip(),
            "packageManager": package["packageManager"],
            "lockSha256": hashlib.sha256(pathlib.Path("pnpm-lock.yaml").read_bytes()).hexdigest(),
            "cpuCount": os.cpu_count(), "memory": pathlib.Path("/proc/meminfo").read_text().splitlines()[:3],
        }
        assert versions["node"] == "v24.24.0"
        assert versions["pnpm"] == "12.15.0"
        (evidence / "toolchain.json").write_text(json.dumps(versions, indent=2) + "\n")
        changed = git("diff", "--name-only", BASE, sha).splitlines()
        fmt = [p for p in changed if p.endswith((".ts", ".md", ".mts"))]
        run("format-original", ["pnpm", "format:check", "--threads=1", *fmt], 120)
        run("docs-original", ["pnpm", "format:docs:check"], 120)
        run("docs-mdx-original", ["pnpm", "docs:check-mdx"], 60)
        run("docs-budget-original", ["pnpm", "docs:budget"], 60)
        run("docs-links-original", ["pnpm", "docs:check-links"], 60)
        run("positive-candidate", ["node", "scripts/run-vitest.mjs", "run", FILES[2], "--maxWorkers=1", "-t", NAME], 300)
        run("prompt-original", ["pnpm", "prompt:snapshots:check"], 120)
        assert not git("diff", "--name-only"), "verification unexpectedly changed tracked source"

        code, _ = run("format-capture", ["pnpm", "format", "--threads=1", *fmt], 120)
        (evidence / "format.patch").write_bytes(subprocess.check_output(["git", "diff", "--binary"], env=env))
        format_paths = git("diff", "--name-only").splitlines()
        if not set(format_paths) <= set(fmt):
            failures.append("unexpected-format-paths")
        restore()

        run("prompt-generate-candidate", ["pnpm", "prompt:snapshots:gen"], 120)
        snapshot_paths = git("diff", "--name-only").splitlines()
        (evidence / "snapshot-paths.json").write_text(json.dumps(snapshot_paths, indent=2) + "\n")
        (evidence / "snapshots-candidate.patch").write_bytes(subprocess.check_output(["git", "diff", "--binary"], env=env))
        if not set(snapshot_paths) <= set(SNAPS):
            failures.append("unexpected-snapshot-paths")
        capture_snapshots("candidate-generated")
        run("prompt-after-generation", ["pnpm", "prompt:snapshots:check"], 120, required=False)
        restore()

        inputs = [p for p in git("ls-files").splitlines() if p.endswith("package.json") or p in ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"] or p.startswith("patches/")]
        different = [p for p in inputs if git("rev-parse", BASE + ":" + p) != git("rev-parse", sha + ":" + p)]
        assert not different, "baseline cannot share this dependency graph: " + str(different)
        run("baseline-checkout", ["git", "checkout", "--detach", BASE], 30)
        overlay = pathlib.Path(os.environ["HARNESS_DIR"]) / "baseline-positive-http-test.patch"
        encoded = pathlib.Path(str(overlay) + ".b64").read_text().strip()
        decoded = base64.b64decode(encoded, validate=True)
        assert hashlib.sha256(decoded).hexdigest() == "6109b219ed3ba6c0e744f1f4ef334234a6ace17db1439677a49f372bfce62aa9"
        overlay.write_bytes(decoded)
        subprocess.run(["git", "apply", "--check", str(overlay)], check=True, env=env)
        subprocess.run(["git", "apply", str(overlay)], check=True, env=env)
        code, text = run("positive-baseline-expected-red", ["node", "scripts/run-vitest.mjs", "run", FILES[2], "--maxWorkers=1", "-t", NAME], 300, required=False)
        red = expected_red(code, text)
        (evidence / "baseline-red.json").write_text(json.dumps(dict(expectedFailureObserved=red, runtimeExit=code, expectedSignature="provider-observed binding to the exact current topic and account", overlaySha256=hashlib.sha256(overlay.read_bytes()).hexdigest()), indent=2)+"\n")
        if not red:
            failures.append("baseline-red-signature")
        run("prompt-generate-baseline", ["pnpm", "prompt:snapshots:gen"], 120)
        capture_snapshots("baseline-generated")
        c = evidence / "candidate-generated" / "codex-dynamic-tools.telegram-direct.json"
        b = evidence / "baseline-generated" / "codex-dynamic-tools.telegram-direct.json"
        if c.is_file() and b.is_file():
            removed = []
            cleaned = remove_edit_schema(json.loads(c.read_text()), removed)
            comparison = dict(removedMessageEditTargetsCount=len(removed), remainderEqualsGeneratedBaseline=cleaned == json.loads(b.read_text()), removedSchemas=removed)
            (evidence / "snapshot-schema-comparison.json").write_text(json.dumps(comparison, indent=2)+"\n")
            if not removed or not comparison["remainderEqualsGeneratedBaseline"]:
                failures.append("snapshot-extra-schema-delta")
        else:
            failures.append("missing-generated-tool-snapshot")
        run("baseline-source-restore", ["git", "restore", "--source", BASE, "--worktree", "--", "."], 30)
        run("candidate-checkout-return", ["git", "checkout", "--detach", sha], 30)
        assert git("rev-parse", "HEAD") == sha
        assert not git("diff", "--name-only")
        run("channel-boundary-original", ["pnpm", "lint:tmp:channel-agnostic-boundaries"], 90)
        for i, path in enumerate(FILES, 1):
            run("regression-" + str(i).zfill(2), ["node", "scripts/run-vitest.mjs", "run", path, "--maxWorkers=1"], 480 if i in (3, 11) else 180)
    except HarnessSignal as error:
        interruption = error.number
        failures.append("harness-interrupted:" + str(error.number))
        print(str(error), file=sys.stderr)
    except Exception as error:
        failures.append("harness-error:" + str(error))
        print(repr(error), file=sys.stderr)
    finally:
        phases.append(dict(phase=phase, interruptedSignal=interruption, seconds=round(time.monotonic()-start, 2)))
        save()
        hashes = []
        for path in sorted(evidence.rglob("*")):
            if path.is_file() and path.name != "SHA256SUMS":
                hashes.append(hashlib.sha256(path.read_bytes()).hexdigest()+"  "+str(path.relative_to(evidence)))
        (evidence / "SHA256SUMS").write_text("\n".join(hashes)+"\n")
    return 128 + interruption if interruption else int(bool(failures))


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--self-test":
        sample = {"name": "automations", "inputSchema": {"properties": {"job": {"properties": {"messageEditTargets": {"type": "array"}, "name": {"type": "string"}}}}}}
        removed = []
        assert remove_edit_schema(sample, removed) == {"name": "automations", "inputSchema": {"properties": {"job": {"properties": {"name": {"type": "string"}}}}}}
        assert len(removed) == 1
        unrelated = {"name": "other", "inputSchema": sample["inputSchema"]}
        removed = []
        assert remove_edit_schema(unrelated, removed) == unrelated
        assert not removed
        assert not expected_red(124, NAME)
        assert not expected_red(1, "Repository dependencies are missing")
        assert expected_red(1, NAME+" Delegated Telegram message mutation requires a provider-observed binding to the exact current topic and account.")
        print("PASS harness pure schema/red classifiers; no product commands executed")
    else:
        sys.exit(main())
