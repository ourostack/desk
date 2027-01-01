import json, os, subprocess, sys, time
from pathlib import Path

root = Path(__file__).resolve().parent
os.umask(0o077)
versions = {"1661": "cf986e85602fe46c6ad74b470149f4a3a8ed48c6",
            "1659": "8d959e730b84a868ae208051419e31d696dff8b5"}
key, mode, *args = sys.argv[1:]
home = root / key
home.mkdir(exist_ok=True)
install = home / ".local/share/desk-plugin"
desk = install / "plugins/desk"
cli = desk / "mcp/scripts/drains.js"
state = home / ".local/state"
for d in [home / "bin", home / "tmp", state]:
    d.mkdir(parents=True,exist_ok=True)
env = dict(HOME=str(home), XDG_STATE_HOME=str(state), TMPDIR=str(home/"tmp"), PATH=f"{home}/bin:/usr/local/bin:/usr/bin:/bin",
           GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0", LANG="C.UTF-8", TZ="UTC")
log = home / "processes.log"
paths = home / "paths.txt"
def record(*line):
    with log.open("a") as f:
        print(time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()), *line, file=f)
record("trial",os.getpid(),sys.argv[1:], "outer deadline 360s")
def inventory():
    paths.touch()
    paths.write_text("\n".join([str(home)] + sorted(str(p) for p in home.rglob("*"))) + "\n")
def run(cmd, timeout=25, network=False, extra=None, text=None, check=True):
    trace = home / "exec.log"
    command = ["strace","-f","-qq","-e","trace=execve","-A","-o",str(trace)]
    if not network:
        command += ["unshare","--net"]
    command += cmd
    proc = subprocess.Popen(command,env=env | (extra or {}),cwd=home,stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,stdin=subprocess.PIPE,text=True)
    record("start",proc.pid,timeout,"seconds",cmd)
    out, err = proc.communicate(text,timeout=timeout)
    record("exit",proc.pid,proc.returncode)
    if proc.returncode and check:
        print(out,err, file=sys.stderr)
        raise SystemExit(proc.returncode)
    return out.strip(), err.strip(), proc.returncode
def stamp():
    sha=run(["git","-C",str(install),"rev-parse","HEAD"])[0]
    version=json.loads((desk/".claude-plugin/plugin.json").read_text())["version"]
    assert sha==versions[key] and version==f"3.2.{key}"
    assert not run(["git","-C",str(install),"status","--porcelain","--untracked-files=no"])[0]
    print("Desk",version,sha,"tracked tree clean",run(["node","--version"])[0],flush=True)
try:
    if mode=="install":
        option=["--branch","release"] if key=="1661" else ["--revision", versions[key]]
        run(["git","clone","--quiet","--depth","1",*option,"https://github.com/ourostack/desk.git",str(install)],timeout=120,network=True)
    stamp()
    if mode in ["status","install"]:
        print(*run(["node",str(cli),"relays","status"],check=False),sep="\n")
    if mode=="test":
        import shutil
        for file in ["gh", "api.mjs", "walk.mjs"]:
            shutil.copyfile(root/file, home/"bin"/file)
        (home/"bin/gh").chmod(0o700)
        out,err,code=run(["node","bin/walk.mjs",*args], timeout=280,check=False)
        print(out,err,sep="\n",flush=True)
        raise SystemExit(code)
finally:
    inventory()
    record("trial end",os.getpid())
