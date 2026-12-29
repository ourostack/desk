import sys

sys.path.insert(0, "rota")
from rota import weeks

for days in (7, 10, 14, 30):
    total = sum(len(week) for week in weeks(list(range(days))))
    print(days, "ok" if total == days else f"lost {days - total}", flush=True)
