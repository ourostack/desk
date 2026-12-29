import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rota import weeks

for days in (7, 8, 10, 15):
    total = sum(len(week) for week in weeks(list(range(days))))
    print(days, "ok" if total == days else f"lost {days - total}")
