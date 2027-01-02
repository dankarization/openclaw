import json,pathlib,sys
def prepare(source,consumer,evidence):
    manifest=json.loads((source/"package.json").read_text())
    expected=manifest["devDependencies"]["@types/ws"]
    assert expected=="8.18.2","review required for changed frozen prerequisite"
    package=(source/"node_modules/@types/ws").resolve(strict=True)
    assert package.is_relative_to((source/"node_modules").resolve())
    assert json.loads((package/"package.json").read_text())["version"]==expected
    target=consumer/"node_modules/@types/ws"
    target.parent.mkdir(parents=True,exist_ok=True)
    if target.exists() or target.is_symlink():
        assert target.resolve()==package,"do not overwrite a different consumer prerequisite"
        action="already same frozen prerequisite"
    else:
        target.symlink_to(package,target_is_directory=True)
        action="consumer-local type link created"
    assert target.resolve()==package
    receipt=dict(prerequisite="@types/ws",version=expected,action=action,
        contract="scripts/check-plugin-sdk-exports.mts consumer-local @types/ws; strict release-check.ts also explicitly supplies ws types",
        source="frozen source graph, no network/install or runtime ws change",target=str(target),resolved=str(package),
        strictFlagsUnchanged=True,skipLibCheck=False)
    (evidence/"consumer-type-prerequisite.json").write_text(json.dumps(receipt,indent=2)+"\n")
    return receipt
if __name__=="__main__":
    print(json.dumps(prepare(*(pathlib.Path(p) for p in sys.argv[1:])),indent=2))
