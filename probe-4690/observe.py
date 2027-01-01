import ctypes
import errno
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

release = {
    "3.2.1653": "43e8c308a277ba691a8754022a20cababf5e2df7",
    "3.2.1654": "fcc5fd82238ab928c9a41d21d2af0955bbd418fb",
}
version = sys.argv[1]
sha = release[version]
root = Path.cwd() / version
source = Path(__file__).resolve().parent
desk = root / "install"
cli = desk / "mcp/scripts/drains.js"
node = (root / "bin/node").resolve()
repo = "example/widgets"
target = repo + "#7"
new = version == "3.2.1654"
ended, closed = "ended-after-delivery", "closed-before-delivery"
offset = 0
trace = []
resume = ["--resume", target]
os.umask(0o077)

def offline():
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))
    assert ctx
    for name in [b"connect", b"sendto", b"sendmsg"]:
        num = lib.seccomp_syscall_resolve_name(name)
        assert num >= 0 and lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, num, 0) == 0
    assert lib.seccomp_load(ctx) == 0
    lib.seccomp_release(ctx)

def dump(path, obj):
    path.write_text(json.dumps(obj) + "\n")

def stamp(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def start(home, *cmd):
    env = dict(PATH=str(root / "bin"), HOME=str(home), TMPDIR=str(home / "tmp"),
               GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0",
               GIT_CEILING_DIRECTORIES=str(root), GIT_AUTHOR_NAME="Fixture", GIT_COMMITTER_NAME="Fixture",
               GIT_AUTHOR_EMAIL="observer@example.invalid", GIT_COMMITTER_EMAIL="observer@example.invalid",
               FIXTURE=str(home.parent), TZ="UTC", LC_ALL="C", GH_TOKEN="local-fixture-only",
               OFFSET=str(offset), NODE_OPTIONS="--require=" + str(root / "reads.cjs"))
    return subprocess.Popen(cmd, cwd=home, env=env, start_new_session=True, text=True,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

def finish(child):
    try:
        out, err = child.communicate(timeout=20)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.communicate()
        raise
    try:
        os.killpg(child.pid, 0)
    except ProcessLookupError:
        return child.returncode, out, err
    raise RuntimeError("child group still running")

def run(home, *cmd):
    rc, out, err = finish(start(home, *cmd))
    if rc:
        raise RuntimeError((cmd, rc, out, err))
    return out.strip()

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def journal_head(home):
    return run(home, "git", "--git-dir=../journal.git", "for-each-ref", "--format=%(objectname)")

def custody(home, rev=None):
    raw = run(home, "git", "--git-dir=../journal.git", "show", (rev or journal_head(home)) + ":record.json")
    return json.loads(raw)["issues"]["7"]

def count_successions(home, before):
    commits = run(home, "git", "--git-dir=../journal.git", "rev-list", "--reverse", before + ".." + journal_head(home))
    records = [custody(home, rev) for rev in [before, *commits.splitlines()]]
    keys = [(r["owner"], r["offeredAt"]) for r in records]
    changes = sum(x != y for x, y in zip(keys, keys[1:]))
    log("journal-readback", home, transitions=changes)
    return changes

def prepare(case):
    a, b = case / "a", case / "b"
    remote = case / "journal.git"
    for home in (a, b):
        (home / "tmp").mkdir(parents=True)
        run(home, "git", "config", "--global", "url." + (root / "stable.git").as_uri() + ".insteadOf",
            "https://github.com/ourostack/desk.git")
    run(a, "git", "init", "-q", "--bare", remote)
    for home in (a, b):
        run(home, "git", "clone", "-q", remote.as_uri(), home / "journal")
    run(a, node, "--input-type=module", "-e", """
        const {createWorkJournal} = await import(process.argv[1]);
        const card = 'issue-pickup:github.com/example/widgets';
        const journal = createWorkJournal({repo: process.argv[2], card});
        if (!await journal.swap(null, {schema:'desk.issue-pickup/1', card, seeded:false, seen:{}, issues:{}}))
            throw Error('seed refused');
        """, desk / "mcp/src/factory/work-journal.js", a / "journal")
    head = journal_head(a)
    assert len(head) == 40
    for home in (a, b):
        dump(home / "config.json", {"drains": [{"repo": repo, "account": "observer", "useGhToken": True,
             "pickupJournal": {"clone": str(home / "journal"), "origin": remote.as_uri(),
                               "initialCommit": head, "trustedCommit": head}}]})
        status = json.loads(run(home, node, cli, "status", *paths(home)))
        assert status["desk"]["version"] == version and status["launcher"]["path"] == str(launcher(home))
        assert status["launcher"]["sha256"] == digest(desk / "mcp/scripts/drains-launcher.mjs")
        installed = json.loads(run(home, node, launcher(home), "status", *paths(home)))["desk"]
        assert installed["release"] == sha and installed["version"] == version
        mirror = Path(installed["script"]).parents[2]
        assert mirror.is_relative_to(home) and digest(Path(installed["script"])) == digest(cli)
        runtime = next((mirror / "mcp/artifacts").rglob("runtime-deps.tgz"))
        assert digest(runtime) == (runtime.parent / "runtime-deps.sha256").read_text().split()[0]
        run(home, "/usr/bin/tar", "-xzf", runtime, "-C", mirror / "mcp", "node_modules")
        log("installed", home, node=run(home, node, "--version"), release=installed["release"],
            pack=digest(runtime), cli=digest(cli), launcher=digest(launcher(home)))
    return a, b

def launcher(home):
    return home / ".local/state/ouroboros-skills/desk/drains/run.mjs"

def paths(home):
    return ["--config", str(home / "config.json"), "--state", str(home / "state.json")]

def poll(home, *args):
    return start(home, node, launcher(home), "poll", "--pickup-receipts", *paths(home), *args)

def fixture(case, present=True, marker=None):
    now = time.time()
    issue = dict(id=77, node_id="I_sample", number=7, title="Synthetic change", body="Check the queue",
                 user={"login": "reporter", "type": "User"}, labels=[], assignees=[], state="open",
                 created_at=stamp(now), updated_at=stamp(now), comments=0,
                 html_url="https://github.com/example/widgets/issues/7")
    comments = []
    if marker:
        issue = json.loads((case / "fixture.json").read_text())["issues"][0]
        issue.update(updated_at=stamp(now), comments=1)
        comments = [dict(id=151, node_id="IC_sample", body="Recorded\n\n" + marker,
                         user={"login": "observer", "type": "User"}, created_at=stamp(now), updated_at=stamp(now))]
    dump(case / "fixture.json", {"issues": [issue] if present else [], "comments": comments})

def log(step, home, **fields):
    trace.append(dict(step=step, observer=home.name, **fields))

def states(data):
    return data.get("pickupState", {}).get(repo, [])

def result(data):
    return data.get("pickupOperation", {}).get("status")

def issued(data):
    return data.get("pickupOperation", {}).get("offer")

def taken(data):
    return data.get("pickupDispatch", {}).get("offer")

def safe(data):
    return not any([data.get("pickups"), data.get("resumed"), taken(data), issued(data)])

def code(data):
    return [e["code"] for e in data.get("errors", [])]

def record(step, home, finished, args):
    rc, out, err = finished
    if rc and not new and "--pickup-operation" in args:
        assert rc == 2 and not out and "no --pickup-operation" in err, (rc, err)
        log(step, home, exit=rc, unsupported=True)
        return {}
    if rc:
        assert rc == 2 and step.startswith("invalid-") and not out and "No pickup operation was run" in err, (rc, out, err)
        log(step, home, exit=rc, invalid=True)
        return {}
    data = json.loads(out)
    assert data["desk"]["release"] == sha and data["desk"]["version"] == version
    assert not data["wakes"]
    row = dict(exit=rc, version=data["desk"]["version"], result=result(data), errors=code(data),
               pickups=len(data.get("pickups", [])), resumed=bool(data.get("resumed")),
               offered=bool(issued(data)), dispatchCheck=bool(taken(data)),
               states=[[s["status"], s.get("runnerSave"), s.get("commentId") == 151] for s in states(data)])
    log(step, home, **{k: v for k, v in row.items() if v or k == "exit"})
    return data

def one(step, home, *args):
    return record(step, home, finish(poll(home, *args)), args)

def pair(step, homes, *args):
    barrier = homes[0].parent / "barrier"
    synchronize = step == ("terminal-race" if new else "old-receipt-race")
    if synchronize:
        barrier.mkdir()
    jobs = [poll(home, *args) for home in homes]
    assert all(job.poll() is None for job in jobs)
    results = [finish(job) for job in jobs]
    if synchronize:
        assert sorted(p.name for p in barrier.iterdir()) == ["a", "b"]
        barrier.rename(barrier.with_name("both-reading"))
        log("concurrent-comment-read", homes[0], both=True)
    return [record(step, h, r, args) for h, r in zip(homes, results)]

def operation(offer, action, worker="unit:one", **kwargs):
    return [*resume, "--pickup-operation", json.dumps(dict(action=action, pickupId=offer["pickupId"],
                                                             worker=worker, **kwargs))]

def save(home, offer, step):
    assert offer["repo"] == repo and offer["number"] == 7
    assert re.fullmatch(r"pickup-[a-f0-9]{64}", offer["pickupId"])
    assert offer["ack"] == [str(node), str(launcher(home)), "ack", "--repo", repo, "--wake",
                            offer["pickupId"], *paths(home)]
    dump(home / (step + ".json"), {"offer": offer, "operation": step})
    reply = json.loads(run(home, *offer["ack"]))
    assert reply == {"ok": True, "changed": True, "reason": "saved"}
    log(step, home, **reply)

def bound(home, offer, worker):
    data = one("bind", home, *operation(offer, "bind", worker))
    if new:
        assert not code(data) and result(data) == "worker-bound"
    assert safe(data)

def begin(case):
    a, b = prepare(case)
    fixture(case, False)
    seed = one("empty-seed", a)
    assert safe(seed) and not code(seed)
    time.sleep(1.05)
    fixture(case)
    initial = one("new-issue", a)
    assert not code(initial) and len(initial["pickups"]) == 1
    first = initial["pickups"][0]
    save(a, first, "original-save")
    check = one("original-ready", a, *resume)
    assert not code(check) and check["resumed"] == first and states(check)[0]["runnerSave"] == "saved"
    peer = one("peer-confirm", b)
    assert not code(peer) and safe(peer) and states(peer)[0]["status"] == "unconfirmed"
    return a, b, first

def terminal(case, first, outcome):
    proof = {"worker": "unit:one", "pickupId": first["pickupId"], "outcome": outcome,
             "delivered": outcome == ended, "finished": True, "settled": True}
    dump(case / "custody.json", proof)
    observed = json.loads((case / "custody.json").read_text())
    assert observed["finished"] and observed["settled"] and observed["pickupId"] == first["pickupId"]
    return operation(first, "successor", observed["worker"], outcome=observed["outcome"])

def retry_old(a, b, first):
    owner, peer = pair("old-restart-resume", (a, b), *resume)
    assert owner["resumed"] == first and not code(owner) and states(owner)[0]["runnerSave"] == "saved"
    assert safe(peer) and code(peer) == ["drains_pickup_not_saved"]

def race(case, a, b, first, outcome, reverse):
    args = terminal(case, first, outcome)
    homes = (b, a) if reverse else (a, b)
    before = journal_head(a)
    replies = pair("terminal-race", homes, *args)
    winners = [(h, issued(d)) for h, d in zip(homes, replies) if issued(d)]
    assert len(winners) == int(new), len(winners)
    if not new:
        for step in ["old-receipt-race", "old-restart-poll"]:
            polls = pair(step, homes)
            assert all(safe(d) and not code(d) and states(d)[0]["status"] == "unconfirmed" for d in polls)
        retry_old(a, b, first)
        assert all(safe(d) for d in pair("old-retry-operation", homes, *args))
        assert count_successions(a, before) == 0
        return None
    owner, successor = winners[0]
    assert successor["pickupId"] != first["pickupId"]
    assert all(successor[k] != first[k] for k in ["claimMarker", "answerMarker"])
    assert all((result(d) == "successor-authorized" and not code(d)) if issued(d)
               else safe(d) and code(d) in (["drains_pickup_moved"], ["drains_pickup_wrong_worker"]) for d in replies)
    after = journal_head(a)
    assert after != before
    again = pair("restart-before-save", homes, *args)
    assert [(h, issued(d)) for h, d in zip(homes, again) if issued(d)] == [(owner, successor)]
    assert journal_head(a) == after
    log("same-offer-recovered", owner, equal=True)
    save(owner, successor, "successor-save")
    ready = one("successor-ready", owner, *resume)
    assert not code(ready) and taken(ready) == successor and not ready.get("resumed")
    assert states(ready)[0]["runnerSave"] == "saved"
    bound(owner, successor, "unit:two")
    again = pair("restart-after-save", homes, *args)
    assert all(safe(d) for d in again)
    assert any(result(d) == "successor-already-offered" for d in again)
    checks = pair("successor-final-check", homes, *resume)
    assert [(h, taken(d)) for h, d in zip(homes, checks) if taken(d)] == [(owner, successor)]
    assert all(not d.get("resumed") and not d["pickups"] for d in checks)
    assert not code(checks[homes.index(owner)]) and checks[homes.index(owner)]["pickupDispatch"]["message"]
    assert count_successions(a, before) == 1
    return owner

def late(case, a, b, first, kind, owner):
    fixture(case, marker=first[kind + "Marker"])
    status = {"claim": "claimed", "answer": "answered"}[kind]
    if not owner and new:
        decision = one("late-before-authorization", b, *terminal(case, first, ended))
        assert safe(decision) and result(decision) == status and decision["pickupOperation"]["commentId"] == 151
    else:
        check = one("late-final-check", owner or a, *resume)
        assert safe(check) and code(check) in (["drains_pickup_obsolete"], ["drains_pickup_unverified"])
    for home in (a, b):
        data = one("late-readback", home)
        assert safe(data) and not code(data) and states(data)[0]["status"] == status
        assert states(data)[0]["commentId"] == 151
    assert all(safe(d) for d in pair("late-restart", (a, b), *resume))

def refused(case, a, b, first):
    global offset
    now = int(time.time() * 1000) - 1000
    until = now + 30 * 60 * 1000
    pause = one("post-report", a, *operation(first, "posting-refused", refusedAt=now, retryAt=until))
    repeat = one("post-shorter-retry", b, *operation(first, "posting-refused", refusedAt=now))
    args = terminal(case, first, ended)
    for reply in (pause, repeat):
        if new:
            assert result(reply) == "posting-paused" and not code(reply)
            assert round(datetime.fromisoformat(reply["pickupOperation"]["retryAt"]).timestamp() * 1000) >= until
        assert safe(reply)
    for step, minutes in [("post-immediate", 0), ("post-restart", 19)]:
        offset = minutes * 60000
        attempts = pair(step, (a, b), *args)
        assert all(safe(d) for d in attempts)
        if new:
            assert all(code(d) == ["drains_pickup_posting_paused"] for d in attempts)
            data = one(step + "-check", a, *resume)
            assert safe(data) and code(data) == ["drains_pickup_posting_paused"]
        else:
            retry_old(a, b, first)
    offset = 31 * 60000
    later = pair("post-after-deadline", (a, b), *args)
    assert sum(bool(issued(d)) for d in later) == int(new)
    if new:
        owner, successor = next((h, issued(d)) for h, d in zip((a, b), later) if issued(d))
        save(owner, successor, "successor-save")
        assert taken(one("after-pause-ready", owner, *resume)) == successor
        bound(owner, successor, "unit:two")
        again = one("successor-refused", owner, *operation(successor, "posting-refused", "unit:two",
                                                          refusedAt=int(time.time() * 1000) + offset - 500))
        assert result(again) == "posting-paused"
        offset += 10 * 60000
        checks = pair("paused-successor-restart", (a, b), *resume)
        assert all(safe(d) for d in checks)
        assert code(checks[(a, b).index(owner)]) == ["drains_pickup_posting_paused"]
        offset += 6 * 60000
        assert taken(one("after-second-pause-ready", owner, *resume)) == successor
    offset = 0

def controls(case, a, b, first):
    global offset
    for kind in ["live", "sleeping", "unreachable", "uncertain-send", "unreadable", "receipt-only",
                 "lock-only", "timeout-only"]:
        if kind == "timeout-only":
            offset = 24 * 3600000
        if kind == "unreadable":
            (case / "custody.json").write_text("{")
        else:
            dump(case / "custody.json", {"worker": "unit:one", "outcome": kind})
        before = custody(a)
        peers = pair(kind, (a, b))
        assert all(safe(d) and not code(d) and states(d)[0]["status"] == "unconfirmed" for d in peers)
        if offset:
            assert all(datetime.fromisoformat(d["at"]).timestamp() - time.time() > 86000 for d in peers)
        malformed = operation(first, "successor", **({} if kind == "unreadable" else {"outcome": kind}))
        refusal = one("invalid-" + kind, b, *malformed)
        assert safe(refusal) and (not refusal or code(refusal))
        assert custody(a) == before
        log(kind + "-readback", a, custodyUnchanged=True)
    offset = 0
    if new:
        wrong = one("other-worker", b, *operation(first, "successor", "unit:different", outcome=ended))
        assert safe(wrong) and code(wrong) == ["drains_pickup_wrong_worker"]
    payload = json.loads((case / "fixture.json").read_text())
    dump(case / "fixture.json", dict(payload, unreadable=True))
    args = terminal(case, first, ended)
    before = custody(a)
    error = one("unreadable-issue", a, *(args if new else resume))
    assert safe(error) and code(error) == ["drains_github_server_error"] and custody(a) == before
    dump(case / "fixture.json", payload)
    if new:
        readback = one("proof-restored", b, *args)
        assert issued(readback) and not code(readback)
    else:
        retry_old(a, b, first)

def scenario(name, index):
    trace.clear()
    case = Path(tempfile.mkdtemp(dir=root, prefix="run-"))
    print("Desk", version, sha[:8], name, index, end=": ", flush=True)
    try:
        a, b, first = begin(case)
        if name == "controls" and new:
            unbound = one("saved-without-binding", a, *operation(first, "successor", outcome=ended))
            assert safe(unbound) and code(unbound)
        bound(a, first, "unit:one")
        if name in [ended, closed]:
            winner = race(case, a, b, first, name, index % 2 == 0)
            if index in [1, 2]:
                late(case, a, b, first, "claim" if index == 1 else "answer", winner)
            print("successors", int(bool(winner)), "winner", winner.name if winner else "-", flush=True)
        elif name in ["claim", "answer"]:
            late(case, a, b, first, name, None)
            print("both settled; no grant", flush=True)
        elif name == "refusal":
            refused(case, a, b, first)
            print("paused through restart, then 1" if new else "no pause operation; original only", flush=True)
        elif name == "controls":
            controls(case, a, b, first)
            print("custody unchanged in all controls", flush=True)
        else:
            raise ValueError(name)
        requests = [json.loads(line) for line in (case / "requests").read_text().splitlines()]
        assert all(method == "GET" or (method, path) == ("POST", "/graphql") for method, path in requests)
        return dict(version=version, case=name, round=index, reads=len(requests), trace=list(trace))
    except Exception:
        print(case.name, trace[-5:], flush=True)
        raise

if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    offline()
    shutil.copyfile(source / "reads.cjs", root / "reads.cjs")
    print("Node", subprocess.check_output([node, "--version"], env={}, text=True).strip(), flush=True)
    print("Desk", json.loads((desk / "plugin.json").read_text())["version"], sha, flush=True)
    print("Shipped pack", digest(next((desk / "mcp/artifacts").rglob("runtime-deps.tgz"))), flush=True)
    cases = sys.argv[2:] or [ended, closed, "claim", "answer", "refusal", "controls"]
    results = root / ("exploratory.jsonl" if sys.argv[2:] else "observations.jsonl")
    if not sys.argv[2:] and results.exists():
        raise FileExistsError("Use a new disposable install")
    for name in cases:
        count = 1 if sys.argv[2:] else {ended: 6, closed: 6, "refusal": 2}.get(name, 1)
        for index in range(1, count + 1):
            result_row = scenario(name, index)
            with results.open("a") as output:
                print(json.dumps(result_row, separators=(",", ":")), file=output)
    print("All child groups exited.", flush=True)
