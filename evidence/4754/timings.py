"""Read only successful workflow metadata and selected retained timing artifacts."""
import datetime
import io
import json
import re
import statistics
import subprocess
import sys
import zipfile


def read(endpoint, *args, binary=False):
    raw = subprocess.check_output(["gh","api","repos/ourostack/desk/"+endpoint,*args],timeout=45)
    return raw if binary else json.loads(raw)


def time(text):
    return datetime.datetime.fromisoformat(text)


def jobs(run, attempt):
    pages = read(f"actions/runs/{run}/attempts/{attempt}/jobs?per_page=100", "--paginate", "--slurp")
    items = [job for page in pages for job in page["jobs"]]
    assert len(items) == pages[0]["total_count"]
    return items


def durations(run, attempt):
    seen = {}
    for job in jobs(run, attempt):
        match = re.search(r"Windows standard \(shard (\d+)/(\d+)\)$", job["name"])
        if not match or job["conclusion"] == "skipped":
            continue
        assert job["conclusion"] == "success"
        n, total = map(int,match.groups())
        start = time(job["steps"][0]["started_at"])
        assert n not in seen
        seen[n] = (int((time(job["completed_at"])-start).total_seconds()),
                   int((start-time(job["created_at"])).total_seconds()),job["id"])
    if seen:
        assert sorted(seen) == list(range(1, total+1))
        work,queue,job = max(seen.values())
        slow = [(key,value[0],value[2]) for key,value in seen.items() if value[0]>=600]
        print("run",run,"attempt",attempt,"jobs",total,"max seconds",work,"queue excluded",queue,
              "longest job ID",job,"600+ seconds",slow,flush=True)
    else:
        print("run",run,"no standard Windows jobs",flush=True)
    return seen


if sys.argv[1] == "jobs":
    previous = durations(53069751836,1)
    print("old named shards (seconds of work, queue, job ID)",
          {n:previous[n] for n in [51,44,41,58,34,98,64]})
    data = read("actions/workflows/desk-mcp-tests.yml/runs?status=success&event=pull_request&created=2027-01-01T07%3A44%3A43Z..2027-01-01T12%3A05%3A00Z&per_page=100")
    assert data["total_count"] == len(data["workflow_runs"]) > 0
    seen = set()
    total = []
    for run in sorted(data["workflow_runs"],key=lambda w:w["created_at"],reverse=True):
        key = (run["head_repository"]["id"],run["head_branch"])
        if key in seen:
            continue
        seen.add(key)
        rows = durations(run["id"],run["run_attempt"])
        if len(rows)==142:
            total.extend(rows.values())
    print("newest successful per distinct branch:",len(seen),"with 142 jobs:",len(total)//142,
          "jobs",len(total),"at least 600 s",sum(x[0]>=600 for x in total))
else:
    sample = [18396600386,18394713158,18393477622,18391673876]
    times = []
    linux = []
    target = "tests/desk/mcp/__tests__/runtime/local_recovery_part1.test.js"
    for run,artifact in zip([53123662488,53119434524,53118178911,53114847041], sample):
        w = read(f"actions/runs/{run}/attempts/2")
        assert w["conclusion"]=="success" and w["event"]=="push" and w["head_branch"]=="main"
        subprocess.run(["git","merge-base","--is-ancestor","b7d078e7cc4d17725e8b5e8140805ffcc24d0de1",w["head_sha"]],check=True,timeout=10)
        items=jobs(run,2)
        print("main",run,"attempt 2",w["head_sha"],"success")
        for pattern,count in [("Windows standard (shard ",142), ("Linux / desk MCP tests (shard ",41)]:
            matches=[j for j in items if pattern in j["name"] and j["conclusion"]=="success"]
            assert len(matches)==count
            print(pattern, len(matches), "successful")
        raw=read(f"actions/artifacts/{artifact}/zip",binary=True)
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            result=json.loads(z.read("results.json"))
        assert result["complete"] and result["platform"]=="win32"
        path="runtime/admission_isolation_faults_and_waves_part1.test.js"
        row,=[x for x in result["results"] if x["file"]==path]
        assert row["exitCode"]==0 and not row["timedOut"]
        times.append(row["ms"]/1000)
        print(artifact,path,times[-1],flush=True)
        artifacts = read(f"actions/runs/{run}/artifacts?per_page=100","--paginate","--slurp")
        ids = {a["name"]:a["id"] for p in artifacts for a in p["artifacts"]}
        sha=w["head_sha"]
        table=json.loads(subprocess.check_output(["git","show",sha+":tools/desk-build/config/coverage-shards.json"],timeout=15))
        files=subprocess.check_output(["git","ls-tree","-r","--name-only",sha,"--","tests/desk/mcp/__tests__/","evals/offline/__tests__/"],timeout=15,text=True).splitlines()
        candidates=set()
        for offline in [False,True]:
            weights=[0]*41
            names=[f for f in files if f.endswith(".test.js") and f.startswith("tests/desk/mcp/") or
                   offline and re.fullmatch(r"evals/offline/__tests__/(?:[^/]+\.test\.mjs|skill-evals/[^/]+\.cjs)",f)]
            def weight(f):
                return table["files"].get(f,table["defaultSeconds"])
            for name in sorted(names,key=lambda f:(-weight(f),f)):
                idx=weights.index(min(weights))
                if name==target:
                    candidates.add(idx+1)
                    break
                weights[idx]+=weight(name)
        for idx in sorted(candidates):
            aid=ids[f"desk-coverage-shard-{idx}-attempt-2"]
            raw=read(f"actions/artifacts/{aid}/zip",binary=True)
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                readings=json.loads(z.read("timings.json"))["file_seconds"]
            if target in readings:
                linux.append(readings[target])
                print(aid,target,linux[-1],flush=True)
                break
        else:
            raise RuntimeError((run,candidates,"no matching reading"))
    print("highest reported replacement, Windows median:",statistics.median(times))
    print("highest reported replacement, Linux median:",statistics.median(linux))
