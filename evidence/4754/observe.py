"""Run with an empty environment, in a new network namespace, on one public release clone."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

home = Path.home()
assert home.name in ("1658", "1659", "1662", "1663")
assert set(os.listdir("/sys/class/net")) == {"lo"} or not Path("/proc/net/route").read_text().splitlines()[1:]
assert not any(k in os.environ for k in ("GH_TOKEN", "GITHUB_TOKEN", "DESK", "SSH_AUTH_SOCK"))
repo = home / ".local/share/desk-plugin"
plugin = repo / "plugins/desk"
mcp = plugin / "mcp"
version = json.loads((plugin / "plugin.json").read_text())["version"]
assert version == "3.2." + home.name
case = home / sys.argv[1]
case.mkdir()
for folder in ("bin", "tmp", "config", "cache", "state", "data", "user"):
    (case / folder).mkdir()
os.chdir(case)
os.environ.update(HOME=str(case / "user"), XDG_STATE_HOME=str(case / "state"),
                  XDG_CACHE_HOME=str(case / "cache"), XDG_CONFIG_HOME=str(case / "config"),
                  XDG_DATA_HOME=str(case / "data"), TMPDIR=str(case / "tmp"),
                  GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="file",
                  GIT_AUTHOR_NAME="Example", GIT_COMMITTER_NAME="Example",
                  GIT_AUTHOR_EMAIL="local@example.invalid", GIT_COMMITTER_EMAIL="local@example.invalid",
                  PATH=f"{case}/bin:/usr/local/bin:/usr/bin:/bin", OBS=str(case))


def clean(text):
    return str(text).replace(str(case), "$TRIAL").replace(str(home), "$INSTALL")


def run(*args, cwd=case, check=True, env=None, timeout=40, data=None):
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env, input=data)
    if check and result.returncode:
        raise RuntimeError(clean(f"{args[0]} exited {result.returncode}: {result.stdout[:1200]} {result.stderr[:900]}"))
    return result


def git(folder, *args):
    return run("/usr/bin/git", *args, cwd=folder).stdout.strip()


def seed(name, files):
    folder = case / name
    folder.mkdir()
    git(folder, "init", "-q", "-b", "main")
    git(folder, "config", "maintenance.auto", "false")
    git(folder, "config", "gc.auto", "0")
    for path, text in files.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_text(text)
    git(folder, "add", ".")
    git(folder, "commit", "-qm", "Synthetic starting point")
    remote = case / (name + ".git")
    git(case, "init", "-q", "--bare", "-b", "main", remote)
    git(remote, "config", "uploadpack.allowFilter", "true")
    git(remote, "config", "uploadpack.allowAnySHA1InWant", "true")
    git(folder, "remote", "add", "origin", remote)
    git(folder, "push", "-qu", "origin", "main")
    return folder, remote


def script(path, body):
    path.write_text(body)
    path.chmod(0o700)


def wait_for(test, seconds=12):
    start = time.monotonic()
    while time.monotonic() - start < seconds:
        if test():
            return
        time.sleep(0.06)
    raise TimeoutError(f"deadline {seconds}s")


def pack():
    blob, = (mcp / "artifacts/runtime-deps").glob("*/any-any-node-any/*/runtime-deps.tgz")
    sha = hashlib.sha256(blob.read_bytes()).hexdigest()
    assert sha == blob.with_suffix(".sha256").read_text().split()[0]
    print("shipped dependencies", sha)
    if not (mcp / "node_modules").exists():
        run("tar", "-xzf", blob, "-C", mcp, "node_modules")


print(version, git(repo, "rev-parse", "HEAD"), run("node", "--version").stdout.strip(),
      sys.argv[1], "offline", flush=True)
