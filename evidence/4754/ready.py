#!/usr/bin/python3
import json
import hashlib
import os
import sys
import time
from pathlib import Path

if Path(sys.argv[0]).name == "gh":
    root = Path(os.environ["OBS"])
    args = sys.argv[1:]
    query = next(x for x in args if x.startswith("query="))
    state = json.loads((root / "answers").read_text())
    with (root / "requests").open("a") as out:
        print("list" if "search(" in query else "checks" if "contexts(" in query else "refs", file=out)
    if "search(" in query:
        nodes = state["pulls"] if "is:pr" in args[-1] else state["issues"]
        if "is:pr" in args[-1] and " body " not in query:
            for node in nodes:
                node.pop("body", None)
        print(json.dumps([{"data": {"search": {"issueCount": len(nodes), "nodes": nodes}}}]))
    elif "contexts(" in query:
        if "isRequired(pullRequestNumber:" not in query or state.get("fail"):
            sys.exit("checks unavailable")
        rows = state["checks"]
        if "--paginate" not in args or "after:$endCursor" not in query:
            rows = rows[:100]
        print(json.dumps([{"data": {"node": {"contexts": {"nodes": rows[i:i+100]}}}}
                          for i in range(0, len(rows), 100)]))
    else:
        import re
        nums = re.findall(r"issueOrPullRequest\(number:(\d+)\)", query)
        print(json.dumps({"data": {"a"+str(i): {"issueOrPullRequest": state["refs"][n],
                                               "releases": {"nodes": []}} for i, n in enumerate(nums)}}))
    sys.exit()

from observe import case, clean, git, mcp, run, seed, wait_for
from subprocess import Popen, STDOUT

(case / "bin/gh").symlink_to(Path(__file__).resolve())
repo = {"nameWithOwner": "example/project"}
empty = {"nodes": []}
base = dict(repository=repo, state="OPEN", createdAt="2025-01-01T00:00:00Z",
            labels=empty, comments=empty, timelineItems=empty)


def issue(n):
    return dict(base, __typename="Issue", title=f"Issue {n}", number=n, body="",
                url=f"https://github.com/example/project/issues/{n}", assignees={"totalCount": 0},
                closedByPullRequestsReferences=empty)


def pull(n, state="FAILURE", **overrides):
    result = dict(base, __typename="PullRequest", title=f"Pull {n}", number=n,
                  url=f"https://github.com/example/project/pull/{n}", headRefName="feature",
                  headRefOid="a"*40, isDraft=False, mergeable="MERGEABLE", queued=empty,
                  reviewThreads=empty, closingIssuesReferences=empty, autoMergeRequest={"enabledAt": "x"},
                  mergeQueueEntry=None, commits={"nodes": [{"commit": {"committedDate": "2025-01-01T00:00:00Z",
                    "statusCheckRollup": {"state": state, "id": f"example/project#{n}"}}}]})
    result.update(overrides)
    return result


def answer(**values):
    tmp = case / "pending"
    tmp.write_text(json.dumps(dict({"issues": [], "pulls": [], "refs": {}}, **values)))
    tmp.replace(case / "answers")


def card(body):
    return """---
schema_version: 1
title: Flower
status: processing
track: garden
created: 2025-01-01T00:00:00Z
initiated_by: agent
updated: 2025-01-01T00:00:00Z
---
## Outcome

Deliver.

## Steps

| Step | Depends on | Repo | State | Evidence |
|---|---|---|---|---|
| land | — | example/project | in review | """ + body + " |\n"


cloud = sys.argv[2] == "cloud"
desk, remote = seed("garden", {"README": "synthetic"} if cloud else
                    {"garden/flower/task.md": card("example/project#7")})
watch = case / "watch"
watch.touch()
config = dict(host="oak", desks=[dict(name="local", repo=str(remote), branch="main")],
              watch=[str(watch)], agent=["node", "-e", "0"], githubSeconds=0.6,
              settleSeconds=0.3, debounceSeconds=0.1, retrySeconds=1, retryMaxSeconds=3)
if cloud:
    config["issues"] = "org:example"
(case / "config.json").write_text(json.dumps(config))
cli = ["node", str(mcp / "src/runtime/run.mjs"), "work"]
args = ["--config", str(case / "config.json")]


def ready(label):
    output = json.loads(run(*cli, "ready", *args, "--json").stdout)
    print(label, clean(json.dumps(output)), flush=True)
    return output


if cloud:
    for label, targets, changes in [
        ("prompt-only", [1], {}), ("two issues", [1, 2], {}),
        ("recent push", [1], {"commits": {"nodes": [{"commit": {"committedDate":
           time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "statusCheckRollup": {"state": "FAILURE"}}}]}}),
        ("native too", [1], {"closingIssuesReferences": {"nodes": [issue(1)]}}),
        ("ordinary branch", [1], {"headRefName": "topic"}), ("no prompt", [], {}),
        ("closed target", [9], {})]:
        quoted = "> This is for " + " and ".join(issue(n)["url"] for n in targets)
        item = pull(11, autoMergeRequest=None, isDraft=True, headRefName="copilot/example", body=quoted)
        item.update(changes)
        opened = [issue(n) for n in targets if n != 9] or [issue(1)]
        if label == "native too":
            opened[0]["closedByPullRequestsReferences"] = {"nodes": [{"number": 11, "repository": repo}]}
        answer(issues=opened, pulls=[item])
        ready(label)
    sys.exit()


def rollup(required, status=False, **opts):
    answer(refs={"7": pull(7, "ERROR" if status else "FAILURE", **opts)},
           checks=[{"isRequired": required, **({"state": "ERROR"} if status else {"conclusion": "FAILURE"})},
                   {"isRequired": True, "conclusion": "SUCCESS"}, {"isRequired": True, "conclusion": "SUCCESS"},
                   {"isRequired": True, "conclusion": None}])


for status in [False, True]:
    for required in [False, True]:
        rollup(required, status)
        ready(("status " if status else "check ") + ("required" if required else "optional"))
rollup(False, autoMergeRequest=None)
ready("auto-merge off")
answer(refs={"7": pull(7)}, fail=True)
ready("unread")
answer(refs={"7": pull(7, reviewThreads={"nodes": [{"isResolved": False}]})}, fail=True)
ready("thread and unread")
answer(refs={"7": pull(7)}, checks=[{"isRequired": False, "conclusion": "FAILURE"}]*100 +
       [{"isRequired": True, "conclusion": "FAILURE"}])
ready("page two")
answer(refs={"7": pull(7)}, checks=[dict(isRequired=True, conclusion=s, checkSuite={
    "databaseId": i, "workflowRun": {"workflow": {"id": "job"}}}) for i, s in [(8, "SUCCESS"), (7, "FAILURE")]])
ready("superseded failure")
answer(refs={"7": pull(7, "PENDING")})
before = (case / "requests").read_text().count("checks")
ready("pending")
print("pending extra check reads:", (case / "requests").read_text().count("checks") - before)
rollup(False)
with (case / "events").open("w") as events:
    server = Popen([*cli, "serve", *args], stdout=events, stderr=STDOUT)
    try:
        def sample(label, count):
            offset = (case / "events").stat().st_size
            start = (case / "requests").read_text().count("refs")
            def tick():
                watch.touch()
                if label == "required fails":
                    return "ended local/garden/flower: exit 0" in (case / "events").read_text()[offset:]
                return server.poll() is not None or (case / "requests").read_text().count("refs") - start >= count
            wait_for(tick, 16)
            if label != "required fails":
                time.sleep(0.45)
            assert server.poll() is None
            log = (case / "events").read_text()[offset:]
            print(label, "reads", (case / "requests").read_text().count("refs") - start,
                  "starts", log.count("opened "), clean(log[:450]), flush=True)
        sample("only optional", 4)
        rollup(True)
        sample("required fails", 4)
        rollup(False)
        sample("optional remains", 6)
    finally:
        if server.poll() is None:
            server.terminate()
        print("serve exit", server.wait(timeout=10))
time.sleep(3.5)
own = "card-" + hashlib.sha256(b"local/garden/flower").hexdigest()[:12]
for evidence in ("example/project#7 and example/project#8", "example/project#7. Waits for example/project#7 to merge"):
    (desk / "garden/flower/task.md").write_text(card(evidence))
    git(desk, "commit", "-qam", "Adjust explicit references")
    git(desk, "push", "-q")
    answer(refs={"7": pull(7, headRefName=own), "8": pull(8, "SUCCESS", mergeable="CONFLICTING")},
           checks=[{"isRequired": False, "conclusion": "FAILURE"}])
    ready(evidence)
