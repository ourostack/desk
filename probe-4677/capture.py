"""Render selected lines of the retained stdout logs, without rewriting the text."""

import ctypes as c
from pathlib import Path
import re
import sys
from textwrap import wrap

lib = c.CDLL("libcairo.so.2")
pointer = c.c_void_p


def cairo(name, result, *args):
    fn = getattr(lib, "cairo_" + name)
    fn.argtypes = args
    fn.restype = result
    return fn


def render(target, blocks):
    rows = []
    for filename, patterns in blocks:
        lines = Path(filename).read_text().splitlines()
        assert lines[-1] == "Offline PID namespace exited."
        if rows:
            rows.append("")
        for pattern in patterns:
            matches = [i for i, line in enumerate(lines) if re.search(pattern[0], line)]
            assert matches, (filename, pattern)
            index = matches[0]
            for line in lines[index:index + pattern[1]]:
                rows.extend(wrap(line, 118, break_on_hyphens=False, replace_whitespace=False))
    image = cairo("image_surface_create", pointer, c.c_int, c.c_int, c.c_int)(1, 1340, 40 + 25 * len(rows))
    ctx = cairo("create", pointer, pointer)(image)
    color = cairo("set_source_rgb", None, pointer, c.c_double, c.c_double, c.c_double)
    color(ctx, 0.06, 0.08, 0.11)
    cairo("paint", None, pointer)(ctx)
    cairo("select_font_face", None, pointer, c.c_char_p, c.c_int, c.c_int)(ctx, b"DejaVu Sans Mono", 0, 0)
    cairo("set_font_size", None, pointer, c.c_double)(ctx, 18)
    for n, line in enumerate(rows):
        if line.startswith("Desk 3.2."):
            color(ctx, 0.44, 0.86, 1)
        else:
            color(ctx, 0.93, 0.95, 0.98)
        cairo("move_to", None, pointer, c.c_double, c.c_double)(ctx, 18, 38 + 25 * n)
        cairo("show_text", None, pointer, c.c_char_p)(ctx, line.encode())
    assert cairo("surface_write_to_png", c.c_int, pointer, c.c_char_p)(image, target.encode()) == 0
    cairo("destroy", None, pointer)(ctx)
    cairo("surface_destroy", None, pointer)(image)


version = (r"^Desk .*MCP", 1)
for topic in sys.argv[1:]:
    parts = []
    for v in (1652, 1653, 1655):
        if topic == "archive":
            parts.append((f"archive-{v}.log", [version, ("^archive normal cycle=1", 6 if v == 1652 else 2),
                                               ("^archive stopped cycle=1", 6 if v == 1652 else 5),
                                               ("^archive local-source-edit cycle=1", 6)]))
        elif topic == "hold":
            parts.append((f"hold-{v}.log", [version, ("^cycle 1 deferred", 3),
                                            ("^hold deferred cycle=1", 1), ("^hold readable cycle=1", 1),
                                            ("^hold none cycle=1", 1)]))
        elif topic == "sync":
            parts.append((f"sync-{v}-direct.log", [version, ("^sync-push.js exit", 2),
                                                   ("^case direct before resume #1", 7),
                                                   ("^observed direct last resume #1", 1),
                                                   ("^observed direct before delete #1", 1)]))
        elif topic == "crew":
            for mode in ("crew", "crew-pr"):
                parts.append((f"sync-{v}-{mode}.log", [version, ("^count ", 1),
                                                       (f"^observed {mode} before resume #1", 1),
                                                       (f"^observed {mode} after other #1", 1),
                                                       (f"^observed {mode} last edit #1", 1)]))
        else:
            raise ValueError(topic)
    render(topic + ".png", parts)
