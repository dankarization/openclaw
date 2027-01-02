"""Task-only static runner/collector. No product checks are replaced here."""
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
    return {n: (directory / n).read_text() for n in ("memory.max", "memory.current", "memory.peak", "memory.events", "memory.swap.max", "cgroup.events") if (directory / n).exists()}


def select_cap(total, available, ancestor_limits):
    # Leave 1.5 GiB physical/ancestor headroom and 512 MiB available headroom.
    cap = min([14 * GIB, total - 3 * GIB // 2, available - GIB // 2] + [x - 3 * GIB // 2 for x in ancestor_limits])
    cap = max(0, cap // (256 * 1024 ** 2) * (256 * 1024 ** 2))
    if cap < 12 * GIB:
        raise RuntimeError("standard runner cannot admit >=12 GiB task cap with reserve")
    return cap


def admit(root):
    info = {line.split(":")[0]: int(line.split()[1]) * 1024 for line in pathlib.Path("/proc/meminfo").read_text().splitlines() if line.startswith(("MemTotal:", "MemAvailable:"))}
    limits = []
    levels = []
    directory = cgroup()
    for item in [directory, *directory.parents]:
        if item == pathlib.Path("/sys/fs"):
            break
        file = item / "memory.max"
        if file.exists():
            raw = file.read_text().strip()
            levels.append(dict(path=str(item), memoryMax=raw))
            if raw != "max":
                limits.append(int(raw))
    receipt = dict(host=info, ancestors=levels, cpuCount=os.cpu_count(), maxAuthorizedBytes=14 * GIB, policy="reserve physical/ancestor 1.5GiB and available 512MiB; minimum cap12GiB; no global config/swap changes")
    try:
        cap = select_cap(info["MemTotal"], info["MemAvailable"], limits)
        receipt["chosenCapBytes"] = cap
    finally:
        atomic(root / "resource-admission.json", receipt)
    print(cap)


def run(root):
    sha = os.environ["SOURCE_SHA"]
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    assert actual == sha
    assert not subprocess.check_output(["git", "status", "--porcelain"], text=True).strip()
    subprocess.run(["git", "merge-base", "--is-ancestor", BASE, sha], check=True)
    package = json.loads(pathlib.Path("package.json").read_text())
    versions = dict(node=subprocess.check_output(["node", "--version"], text=True).strip(), pnpm=subprocess.check_output(["pnpm", "--version"], text=True).strip(), rg=subprocess.check_output(["rg", "--version"], text=True).splitlines()[0], packageManager=package["packageManager"], lockSha256=hashlib.sha256(pathlib.Path("pnpm-lock.yaml").read_bytes()).hexdigest())
    assert versions["node"] == "v24.24.0" and versions["pnpm"] == "12.15.0"
    atomic(root / "toolchain.json", versions)
    group = cgroup()
    admission = json.loads((root / "resource-admission.json").read_text())
    assert int((group / "memory.max").read_text()) == admission["chosenCapBytes"]
    assert (group / "memory.swap.max").read_text().strip() == "0"
    (root / "command-cgroup.txt").write_text(str(group))
    args = ["pnpm", "check:changed", "--base", BASE, "--head", sha]
    receipt = dict(sourceSha=sha, harnessSha=os.environ["HARNESS_SHA"], featureBase=BASE, command=args, active=True, resourcesBefore=snapshot(group), scope="STATIC ONLY; runtime evidence remains in run53309281033")
    atomic(root / "manifest.json", receipt)
    start = time.monotonic()
    # The outer systemd scope owns the deadline and all descendants.
    with (root / "changed-static-original.log").open("wb") as log:
        child = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)
        code = child.wait()
    receipt.update(active=False, exitCode=code, seconds=round(time.monotonic()-start, 2), resourcesAfter=snapshot(group))
    atomic(root / "manifest.json", receipt)
    return code if code >= 0 else 128 - code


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
    print("PASS static cap policy; no product commands")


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
