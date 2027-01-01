import json
import os
import selectors
import subprocess
import time
from observe import case, clean, git, mcp, seed


def desk(name):
    return seed(name, {"_meta/ari.md": "# Test only\n", "_archive/.keep": "",
                       ".gitignore": ".state/\nlocal-proof\n", "notes.md": "# Flowers\nBlue petals.\n"})


class Client:
    def __init__(self, root, *options, **extra):
        self.root = root
        self.child = subprocess.Popen(["node", mcp / "bootstrap.cjs", "--root", root, *options],
                                      cwd=root, env={**os.environ, **extra}, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=(case / "stderr").open("a"),
                                      text=True, bufsize=1)
        self.seq = 0
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.child.stdout, selectors.EVENT_READ)

    def __enter__(self):
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                "clientInfo": {"name": "observer", "version": "1"}})
        self.send({"method": "notifications/initialized"})
        self.tools = self.rpc("tools/list", {})["tools"]
        return self

    def send(self, msg):
        self.child.stdin.write(json.dumps({"jsonrpc": "2.0", **msg}) + "\n")
        self.child.stdin.flush()

    def rpc(self, method, params):
        self.seq += 1
        self.send({"id": self.seq, "method": method, "params": params})
        end = time.monotonic() + 55
        while self.selector.select(max(0, end-time.monotonic())):
            data = self.child.stdout.readline()
            if not data:
                raise RuntimeError(clean((case / "stderr").read_text()[-800:]))
            msg = json.loads(data)
            if msg.get("id") == self.seq:
                if "error" in msg:
                    raise RuntimeError(clean(msg["error"]))
                return msg["result"]
        raise TimeoutError(method)

    def call(self, name, **args):
        assert name in ("desk_status", "task_create", "task_update", "task_archive", "desk_recall", "desk_search")
        result = self.rpc("tools/call", {"name": name, "arguments": args})
        return "\n".join(item["text"] for item in result["content"] if item["type"] == "text")

    def status(self, **args):
        return self.call("desk_status", **args)

    def __exit__(self, *_):
        self.child.stdin.close()
        self.selector.close()
        self.child.wait(timeout=25)
        if self.child.returncode:
            raise RuntimeError(clean((case / "stderr").read_text()[-800:]))


if __name__ == "__main__":
    root, _ = desk("example")
    with Client(root, DESK_MCP_IDLE_MS="1500") as c:
        def children():
            pid=c.child.pid
            with open(f"/proc/{pid}/task/{pid}/children") as f:
                return f.read().split()
        for trial in range(2):
            for i in range(20):
                status = json.loads(c.status(detail=True))
                if status.get("sync") and status.get("factory"):
                    break
                time.sleep(0.5)
            print("request", trial+1, "ready", status.get("state"), "full detail", bool(status.get("sync")),
                  "server children", len(children()), "proxy running", c.child.poll() is None)
            time.sleep(4)
            print("after idle", "server children", len(children()), "proxy running", c.child.poll() is None)
    print("server exit", c.child.returncode)
