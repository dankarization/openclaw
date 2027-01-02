"""Task-only delta/static runner. Original verifier commands stay unchanged."""
import hashlib
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import time

BASE = "d66eb8ac9c0442e5c8dee1923a533d89d5c5561a"
GIB = 1024 ** 3


def atomic(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, indent=2) + "\n")
    temp.replace(path)


def cgroup():
    relative = next(x.split(":", 2)[2] for x in pathlib.Path("/proc/self/cgroup").read_text().splitlines() if x.startswith("0::"))
    return pathlib.Path("/sys/fs/cgroup") / relative.lstrip("/")


def snapshot(directory):
    return {n: (directory / n).read_text() for n in ("memory.max", "memory.current", "memory.peak", "memory.events", "memory.swap.max", "memory.swap.current", "memory.swap.peak", "memory.swap.events", "memory.pressure", "cgroup.events") if (directory / n).exists()}


def select_cap(total, available, ancestor_limits):
    # Leave 1.5 GiB physical/ancestor headroom and 512 MiB available headroom.
    cap = min([14 * GIB, total - 3 * GIB // 2, available - GIB // 2] + [x - 3 * GIB // 2 for x in ancestor_limits])
    cap = max(0, cap // (256 * 1024 ** 2) * (256 * 1024 ** 2))
    if cap < 12 * GIB:
        raise RuntimeError("standard runner cannot admit >=12 GiB task cap with reserve")
    return cap


def select_swap(free, ancestors):
    # Existing host swap only; never configure or create it.
    cap = min([4 * GIB, free - GIB // 4] + [x - GIB // 4 for x in ancestors])
    cap = max(0, cap // (256 * 1024 ** 2) * (256 * 1024 ** 2))
    if cap < 2 * GIB:
        raise RuntimeError("existing runner/ancestor swap cannot admit >=2 GiB with reserve")
    return cap

def admit(root):
    names = ("MemTotal:", "MemAvailable:", "SwapTotal:", "SwapFree:")
    info = {line.split(":")[0]: int(line.split()[1]) * 1024 for line in pathlib.Path("/proc/meminfo").read_text().splitlines() if line.startswith(names)}
    limits, swaplimits, levels = [], [], []
    directory = cgroup()
    for item in [directory, *directory.parents]:
        if item == pathlib.Path("/sys/fs"):
            break
        file = item / "memory.max"
        if file.exists():
            raw = file.read_text().strip()
            swapmax = (item / "memory.swap.max").read_text().strip()
            swapcurrent = int((item / "memory.swap.current").read_text())
            levels.append(dict(path=str(item), memoryMax=raw, swapMax=swapmax, swapCurrent=swapcurrent))
            if raw != "max":
                limits.append(int(raw))
            if swapmax != "max":
                swaplimits.append(max(0, int(swapmax)-swapcurrent))
    receipt = dict(host=info, ancestors=levels, cpuCount=os.cpu_count(), maxAuthorizedBytes=14 * GIB,
        hostSwaps=pathlib.Path("/proc/swaps").read_text(),
        policy="RAM<=14GiB with existing reserve; existing swap2..4GiB with256MiB reserve; no host/swap configuration change",
        executionEnv={k:os.environ.get(k) for k in ("NODE_OPTIONS","GOMAXPROCS","GOMEMLIMIT","GOGC","OPENCLAW_OXLINT_SHARDS_SERIAL")})
    try:
        cap = select_cap(info["MemTotal"], info["MemAvailable"], limits)
        swap = select_swap(info["SwapFree"], swaplimits)
        receipt.update(chosenCapBytes=cap, chosenSwapBytes=swap, admitted=True)
    except Exception as error:
        receipt.update(admitted=False, refusal=str(error))
        raise
    finally:
        atomic(root / "resource-admission.json", receipt)
    print(cap, swap)

def run(root):
    sha = os.environ["SOURCE_SHA"]
    assert subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() == sha
    assert not subprocess.check_output(["git", "status", "--porcelain"], text=True).strip()
    package = json.loads(pathlib.Path("package.json").read_text())
    versions = {name: subprocess.check_output([name, "--version"], text=True).strip() for name in ("node", "pnpm", "rg")}
    versions.update(packageManager=package["packageManager"], lockSha256=hashlib.sha256(pathlib.Path("pnpm-lock.yaml").read_bytes()).hexdigest())
    atomic(root / "toolchain.json", versions)
    assert versions["node"] == "v24.24.0" and versions["pnpm"] == "12.15.0"
    group = cgroup()
    admission = json.loads((root / "resource-admission.json").read_text())
    assert int((group / "memory.max").read_text()) == admission["chosenCapBytes"]
    assert int((group / "memory.swap.max").read_text()) == admission["chosenSwapBytes"]
    (root / "command-cgroup.txt").write_text(str(group))
    files = ['extensions/telegram/src/action-runtime.test.ts', 'extensions/telegram/src/message-topic-binding.ts', 'src/channels/plugins/message-action-dispatch.registry.test.ts', 'src/channels/plugins/message-action-dispatch.ts', 'src/cron/session-run.test.ts', 'src/cron/session-run.ts', 'src/gateway/server-methods/cron-add.ts', 'src/gateway/server-methods/cron-caller-scope.test.ts', 'src/gateway/server-methods/cron-caller-scope.ts']
    commands = [('format-check', 120, ['pnpm', 'format:check', '--threads=1', 'extensions/telegram/src/action-runtime.test.ts', 'extensions/telegram/src/message-topic-binding.ts', 'src/channels/plugins/message-action-dispatch.registry.test.ts', 'src/channels/plugins/message-action-dispatch.ts', 'src/cron/session-run.test.ts', 'src/cron/session-run.ts', 'src/gateway/server-methods/cron-add.ts', 'src/gateway/server-methods/cron-caller-scope.test.ts', 'src/gateway/server-methods/cron-caller-scope.ts']), ('format-capture', 120, ['pnpm', 'format', '--threads=1', 'extensions/telegram/src/action-runtime.test.ts', 'extensions/telegram/src/message-topic-binding.ts', 'src/channels/plugins/message-action-dispatch.registry.test.ts', 'src/channels/plugins/message-action-dispatch.ts', 'src/cron/session-run.test.ts', 'src/cron/session-run.ts', 'src/gateway/server-methods/cron-add.ts', 'src/gateway/server-methods/cron-caller-scope.test.ts', 'src/gateway/server-methods/cron-caller-scope.ts']), ('review-suite-1', 480, ['node', 'scripts/run-vitest.mjs', 'run', 'src/channels/plugins/message-action-dispatch.registry.test.ts', '--maxWorkers=1']), ('review-suite-2', 480, ['node', 'scripts/run-vitest.mjs', 'run', 'src/gateway/server-methods/cron-caller-scope.test.ts', '--maxWorkers=1']), ('review-suite-3', 480, ['node', 'scripts/run-vitest.mjs', 'run', 'src/gateway/server-methods/cron.gateway-policy.integration.test.ts', '--maxWorkers=1']), ('review-suite-4', 480, ['node', 'scripts/run-vitest.mjs', 'run', 'src/cron/session-run.test.ts', '--maxWorkers=1']), ('review-suite-5', 480, ['node', 'scripts/run-vitest.mjs', 'run', 'extensions/telegram/src/action-runtime.test.ts', '--maxWorkers=1']), ('review-types-1', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'tsconfig.core.json']), ('review-types-2', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'test/tsconfig/tsconfig.core.test.plugin-sdk.json']), ('review-types-3', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'test/tsconfig/tsconfig.core.test.services-cron.json']), ('review-types-4', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'test/tsconfig/tsconfig.core.test.gateway-methods.json']), ('review-types-5', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'tsconfig.extensions.json']), ('review-types-6', 480, ['node', 'scripts/run-tsgo.mjs', '-p', 'test/tsconfig/tsconfig.extensions.test.json']), ('review-source-comments', 180, ['pnpm', 'check:source-comments', '--base', '1f3d3bfc46932da4df88dd0e756986fa7902c10e']), ('review-mock-exports', 180, ['pnpm', 'check:test-mock-exports', '--base', '1f3d3bfc46932da4df88dd0e756986fa7902c10e'])]
    receipt = dict(sourceSha=sha, harnessSha=os.environ["HARNESS_SHA"], featureBase=BASE,
        previousRuntimeSource="a8dafdf901acf7a2afb56b9432cde2a70cbbdcc9", previousRuntimeRun="53309281033",
        runId=os.environ["GITHUB_RUN_ID"], runAttempt=os.environ["GITHUB_RUN_ATTEMPT"],
        activeCommand=None, commands=[], requiredFailures=[],
        resourcesBefore=snapshot(group), executionEnv=admission["executionEnv"],
        scope="External review8307026990 delta qualification ONLY; full static/package/live for new head remain separate.")
    atomic(root / "manifest.json", receipt)
    for label, deadline, args in commands:
        receipt["activeCommand"] = dict(label=label, command=args, deadlineSeconds=deadline)
        atomic(root / "manifest.json", receipt)
        start = time.monotonic()
        with (root / (label + ".log")).open("wb") as log:
            code = subprocess.call(["timeout", "--signal=TERM", "--kill-after=15s", str(deadline), *args],
                stdout=log, stderr=subprocess.STDOUT)
        code = code if code >= 0 else 128 - code
        if label == "format-capture":
            with (root / "format.patch").open("wb") as patch:
                subprocess.run(["git", "diff", "--", *files], stdout=patch, check=True)
            subprocess.run(["git", "restore", "--source=HEAD", "--", *files], check=True)
        receipt["commands"].append(dict(label=label, command=args, exitCode=code,
            seconds=round(time.monotonic()-start,2), resourcesAfter=snapshot(group)))
        receipt["activeCommand"] = None
        if code:
            receipt["requiredFailures"].append(label)
        atomic(root / "manifest.json", receipt)
    receipt["completed"] = True
    receipt["resourcesAfter"] = snapshot(group)
    atomic(root / "manifest.json", receipt)
    return int(bool(receipt["requiredFailures"]))

def seal(root):
    unit = os.environ["STATIC_UNIT"]
    for label, command in [
        ("systemd-show.txt", ["systemctl", "--user", "show", unit]),
        ("systemd-journal.txt", ["journalctl", "--user", "--unit", unit, "-b", "--no-pager"]),
    ]:
        with (root / label).open("wb") as log:
            subprocess.run(command, stdout=log, stderr=subprocess.STDOUT)
    pathfile = root / "command-cgroup.txt"
    drained = True
    path = None
    if not pathfile.exists():
        # No product process may be assumed dead merely because its receipt is missing.
        state = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit])
        if state.returncode not in (3, 4):
            raise RuntimeError("scope is active or state is unknown without cgroup receipt; refusing to seal")
    if pathfile.exists():
        path = pathlib.Path(pathfile.read_text())
        assert path.is_relative_to("/sys/fs/cgroup") and path.name == unit
        drained = not (path / "cgroup.events").exists() or "populated 1" not in (path / "cgroup.events").read_text()
        if not drained:
            subprocess.run(["systemctl", "--user", "kill", "--kill-whom=all", "--signal=SIGKILL", unit], check=False)
            until = time.monotonic() + 30
            while time.monotonic() < until:
                if not (path / "cgroup.events").exists() or "populated 1" not in (path / "cgroup.events").read_text():
                    drained = True
                    break
                time.sleep(0.25)
    atomic(root / "collection-barrier.json", dict(unit=unit, cgroup=str(path), empty=drained, policy="seal only after task scope is empty; do not replace publisher hashes of older artifacts"))
    if not drained:
        raise RuntimeError("task writers remain; refusing to publish final checksums")
    # Copy after writers terminate; only the sealed copy is uploaded.
    final = pathlib.Path(os.environ["FINAL_DIR"])
    assert not final.exists()
    assert sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) <= 10 * GIB
    shutil.copytree(root, final)
    rows = []
    for p in sorted(final.rglob("*")):
        if p.is_file() and p.name != "SHA256SUMS":
            rows.append(hashlib.sha256(p.read_bytes()).hexdigest() + "  " + str(p.relative_to(final)))
    (final / "SHA256SUMS").write_text("\n".join(rows) + "\n")
    for row in rows:
        digest, name = row.split("  ", 1)
        assert hashlib.sha256((final / name).read_bytes()).hexdigest() == digest


def selftest():
    assert select_cap(16*GIB, 15*GIB, []) == 14*GIB
    assert select_cap(16*GIB, 15*GIB, [15*GIB]) == 13.5*GIB
    try:
        select_cap(8*GIB, 7*GIB, [])
    except RuntimeError:
        pass
    else:
        raise AssertionError("unsupported host admitted")
    assert select_swap(4 * GIB, []) == 3.75 * GIB
    assert select_swap(8 * GIB, [3 * GIB]) == 2.75 * GIB
    for free in (0, GIB, 2 * GIB):
        try:
            select_swap(free, [])
        except RuntimeError:
            pass
        else:
            raise AssertionError("insufficient existing swap admitted")
    print("PASS delta/static RAM+existing-swap policy; no product commands")


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "self-test":
        selftest()
    else:
        root = pathlib.Path(os.environ["EVIDENCE_DIR"])
        root.mkdir(parents=True, exist_ok=True)
        if mode == "admit":
            admit(root)
        elif mode == "run":
            sys.exit(run(root))
        elif mode == "seal":
            seal(root)
        else:
            raise ValueError(mode)
