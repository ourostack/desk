"""Render the exact comparison stdout to PNG using the system Cairo library."""
import ctypes as c
import sys

lib = c.CDLL("libcairo.so.2")
ptr, num, integer = c.c_void_p, c.c_double, c.c_int


def cairo(name, result, *args):
    fn = getattr(lib, "cairo_" + name)
    fn.restype, fn.argtypes = result, args
    return fn


lines = sys.stdin.read().splitlines()
surface = cairo("image_surface_create", ptr, integer, integer, integer)(
    0, 64 + 12 * max(map(len, lines)), 56 + 25 * len(lines)
)
ctx = cairo("create", ptr, ptr)(surface)
color = cairo("set_source_rgb", None, ptr, num, num, num)
color(ctx, .05, .08, .12)
cairo("paint", None, ptr)(ctx)
cairo("select_font_face", None, ptr, c.c_char_p, integer, integer)(ctx, b"DejaVu Sans Mono", 0, 0)
cairo("set_font_size", None, ptr, num)(ctx, 18)
for i, line in enumerate(lines):
    color(ctx, *((.50, .90, .85) if i == 0 or not lines[i - 1] else (.91, .93, .95)))
    cairo("move_to", None, ptr, num, num)(ctx, 32, 43 + 25 * i)
    cairo("show_text", None, ptr, c.c_char_p)(ctx, line.encode())
assert cairo("status", integer, ptr)(ctx) == 0
assert cairo("surface_write_to_png", integer, ptr, c.c_char_p)(surface, b"comparison.png") == 0
cairo("destroy", None, ptr)(ctx)
cairo("surface_destroy", None, ptr)(surface)
