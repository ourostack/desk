from pathlib import Path
from subprocess import check_output
import os, json, shutil, hashlib, collections

os.umask(0o077)
here=Path(__file__).resolve().parent
evidence=here/"evidence/relay-comparison"
evidence.mkdir(parents=True,exist_ok=True)
versions={"1659":"8d959e730b84a868ae208051419e31d696dff8b5","1661":"cf986e85602fe46c6ad74b470149f4a3a8ed48c6"}
blobs={"1659":"5456b67c6220f3cf7898ff602ecbcd679d1e7cdf","1661":"b59ccec68da4fd83e9805af4f34841e48163f353"}
cases={"full":["normal"],"marked":["claim"],"controls":["current","title","label","false","only"]}
for count in range(1,4):
    cases[f"cases{count}"]=["lucky","retry","twice","same","chance"]
def git(repo,*args):
    return check_output(["git","--git-dir" if repo.name=="toy.git" else "-C",str(repo),*args],timeout=5,text=True).strip()
for v,source in versions.items():
    old=v=="1659"
    home=here/v
    repo=home/".local/share/desk-plugin"
    toy=home/"toy.git"
    assert git(repo,"rev-parse","HEAD")==source
    assert git(repo,"rev-parse","HEAD:plugins/desk/mcp/src/runtime/relays.js")==blobs[v]
    assert not git(repo,"status","--porcelain")
    dest=evidence/f"3.2.{v}.jsonl"
    summary=evidence/f"3.2.{v}.txt"
    counts=collections.Counter()
    with dest.open("w") as trace, summary.open("w") as report:
        print(f"3.2.{v} git HEAD {source}; relays.js {blobs[v]}; git status --porcelain: empty",file=report)
        for batch,kinds in cases.items():
            for kind in kinds:
                for gate in ("on","off"):
                    name=f"{kind}-{gate}"
                    path=home/batch/name/"trace.jsonl"
                    meta,*rows=[json.loads(s) for s in path.read_text().splitlines()]
                    assert meta["version"]==f"3.2.{v}" and meta["source"]==source
                    assert meta["kind"]==kind and meta["gate"]==gate and len(meta["originalHeads"])==10
                    assert ("requireMainWorkflowGreen" in meta["relay"])==(gate=="on")
                    counts["trials"]+=1
                    counts["polls"]+=len(rows)
                    print(json.dumps(dict(batch=batch,trial=name,fixture=meta,polls=rows)),file=trace)
                    events=[e for r in rows for e in r["events"]]
                    changes=[(e["action"],e["n"]) for e in events]
                    print(batch,name,"; ".join(f'{r["label"]}: '+(",".join(f'{e["action"]} {e["n"]}' for e in r["events"]) or "-") for r in rows),file=report)
                    for row in rows:
                        out=row["cli"]
                        assert out["desk"]["version"]==meta["version"] and out["desk"]["script"]=="$HOME/.local/share/desk-plugin/plugins/desk/mcp/scripts/drains.js"
                        assert not out["errors"] and not out["wakes"] and row["requests"]
                        assert len([1 for m,p in row["requests"] if m=="PUT"])==len(row["events"])
                        for e in row["events"]:
                            if e["action"]=="merge":
                                assert e["head"]==e["body"]["sha"]
                                assert sorted(e["checks"])==[[job,"completed","success"] for job in ("lint","separate","verify")]
                                assert ["GET",f'/repos/fixture/queue/commits/{e["head"]}/check-runs?per_page=100'] in row["requests"]
                                assert git(toy,"merge-base",e["head"],e["base"])==e["base"]
                            else:
                                assert e["head"]==e["body"]["expected_head_sha"]
                                assert git(toy,"show","-s","--format=%P",e["after"])==e["head"]+" "+e["base"]
                    if kind in ("normal","claim"):
                        counts["cycles"]+=1
                        assert changes[0]==("update-branch",1 if old and kind=="normal" else 10)
                        assert [n for action,n in changes if action=="merge"]==[10,*range(1,10)]
                        updates=[e for e in events if e["n"]==10 and e["action"]=="update-branch"]
                        assert [e["base"] for e in updates]==[meta["initial"],meta["moved"]]
                        assert updates[1]["head"]==updates[0]["after"]
                        if old and kind=="normal":
                            assert [e["n"] for e in events[:10]]==list(range(1,11))
                        if not old:
                            assert changes[:3]==[("update-branch",10),("update-branch",10),("merge",10)]
                            assert [n for action,n in changes[3:] if action=="update-branch"]==list(range(1,10))
                            for r in rows:
                                if r["label"].startswith("recovery"):break
                                assert r["heads"][:9]==meta["originalHeads"][:9]
                        checks={r["label"]:r for r in rows}
                        for label in ("pending on first candidate","old head passes after move","no checks on new candidate","pending on new candidate","ci red","missing separate","separate red","separate skipped"):
                            assert not any(e["action"]=="merge" for e in checks[label]["events"])
                        repair=checks["all green"]["events"][0]
                        assert (repair["n"],repair["action"],repair["head"],repair["base"])==(10,"merge",updates[1]["after"],meta["moved"])
                        tree=git(toy,"show",repair["head"]+":settings")
                        assert "active=ready" in tree and "note=later" in tree
                        print("Git parents:",git(toy,"show","-s","--format=%H %P",repair["head"]),file=report)
                        print("Git settings:",tree.splitlines()[0],tree.splitlines()[-1],file=report)
                        if kind=="normal" and gate=="off":
                            for row in rows:
                                print(row["label"],*row["cli"]["status"],sep="\n",file=report)
                    elif kind=="current":
                        assert changes==([("update-branch",1)] if old else [])+[("merge",10)]
                    elif kind in ("false","label","title","only"):
                        assert changes==([("update-branch",2)] if old else [] if kind=="only" else [("update-branch",10)])
                    elif kind=="chance":
                        counts["chance"]+=1
                        assert len(rows)==4
                        if old:assert changes[0]==("update-branch",1)
                        else:
                            assert all(not r["events"] and r["heads"]==meta["originalHeads"] for r in rows[:3])
                            assert changes==[("update-branch",1)] and rows[3]["label"]=="now green"
                    else:
                        counts["two red then green"]+=1
                        assert [r[1] for r in meta["baseRuns"][:3]]==["success","failure","failure"]
                        assert changes==[("update-branch",1)]
        print(dict(counts),file=report)
        print(v,dict(counts))
for file in ["trial.py","walk.mjs","api.mjs","gh","verify.py","run.txt"]:
    shutil.copyfile(here/file,evidence/file)
def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()
with (evidence/"SHA256SUMS").open("w") as listing:
    for file in sorted(evidence.iterdir()):
        if file.name=="SHA256SUMS":continue
        assert str(here) not in file.read_text()
        print(digest(file),"",file.name,file=listing)
