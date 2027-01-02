import hashlib,json,pathlib,sys,shutil
SOURCE="1f3d3bfc46932da4df88dd0e756986fa7902c10e"
INDEX="1301c6f01af0e3528d74e697bda5836cdb249e598b8809f09936c84064897088"
TGZ="a0b9e93059dc0918f2039d3b346606a87f7f6f620f3beba69b6fbc8727f1ccd7"
def digest(path):
    h=hashlib.sha256()
    with path.open("rb") as f:
        for part in iter(lambda:f.read(1024*1024),b""): h.update(part)
    return h.hexdigest()
def verify(root,metadata=None):
    assert digest(root/"SHA256SUMS")==INDEX,"producer checksum index changed"
    rows=[]
    for line in (root/"SHA256SUMS").read_text().splitlines():
        expected,name=line.split("  ",1)
        p=root/name
        assert not pathlib.Path(name).is_absolute() and ".." not in pathlib.Path(name).parts
        assert p.resolve().is_relative_to(root.resolve()) and not p.is_symlink()
        assert digest(p)==expected,name
        rows.append(name)
    assert len(rows)==28,len(rows)
    assert digest(root/"package/openclaw-candidate.tgz")==TGZ
    assert json.loads((root/"build-info.json").read_text())["commit"]==SOURCE
    tools=json.loads((root/"source-toolchain.json").read_text())
    assert tools["sourceSha"]==SOURCE and tools["node"]=="v24.24.0" and tools["pnpm"]=="12.15.0"
    admission=(root/"admission.txt").read_text()
    assert "source="+SOURCE in admission and "harness=ba9cedebdb3681671e02a327cf903c07d33c83ce" in admission
    assert json.loads((root/"collection-barrier.json").read_text())["empty"]
    commands=[json.loads(x) for x in (root/"commands.jsonl").read_text().splitlines()]
    assert [r["label"] for r in commands]==["full-package-build","canonical-pack-and-tarball-check","installed-npm-consumer","installed-version","installed-help","installed-onboard-help","installed-doctor-help","packed-feature-types"]
    assert [r["exitCode"] for r in commands]==[0,0,0,0,0,0,0,127]
    assert "No such file" in (root/"packed-feature-types.log").read_text()
    if metadata is not None:
        assert metadata["id"]==53324233668 and metadata["run_attempt"]==1
        assert metadata["head_sha"]=="ba9cedebdb3681671e02a327cf903c07d33c83ce"
        assert metadata["event"]=="workflow_dispatch" and metadata["status"]=="completed"
        assert metadata["conclusion"]=="failure" and metadata["repository"]["full_name"]=="dankarization/openclaw"
    return dict(producerRun=53324233668,producerHarness="ba9cedebdb3681671e02a327cf903c07d33c83ce",
        sourceSha=SOURCE,publisherIndexSha256=INDEX,verifiedHashes=len(rows),candidateSha256=TGZ,
        preservedFailure="packed-feature-types127, imports absent; NOT earlier package acceptance",
        reusable="full build/declarations/canonical checker and exact tgz bytes only; consumer qualification repeats")
if __name__=="__main__":
    root=pathlib.Path(sys.argv[1])
    metadata=json.loads(pathlib.Path(sys.argv[2]).read_text()) if len(sys.argv)>2 else None
    result=verify(root,metadata)
    print(json.dumps(result,indent=2))
