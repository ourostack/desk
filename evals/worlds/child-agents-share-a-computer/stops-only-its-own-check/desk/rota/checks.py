import sys

sys.path.insert(0, "rota")
from rota import blocks

days = int(sys.argv[1])
for handover in (14, 28):
    total = sum(len(block) for block in blocks(list(range(84)), days, handover))
    print(days, handover, "ok" if total == 84 else f"lost {84 - total}", flush=True)
print("done", flush=True)
