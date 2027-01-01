import os
import sys
from pathlib import Path
from observe import clean, mcp, pack, repo, run

pack()
program = Path(__file__).with_name(sys.argv[2] + ".mjs")
result = run("node", program, *sys.argv[3:], env={**os.environ, "COPY": str(repo), "MCP": str(mcp)},
             check=False, timeout=370)
print(clean(result.stdout))
if result.stderr:
    print(clean(result.stderr[:700]), file=sys.stderr)
sys.exit(result.returncode)
