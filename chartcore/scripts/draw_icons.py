#!/usr/bin/env python3
# chartcore — chart decode and tiling core for mivnav
# SPDX-License-Identifier: GPL-2.0-only
"""Draws mivnav's own chart symbols into `assets/s52-icons/*.svg`.

    python3 chartcore/scripts/draw_icons.py          # rewrite the drawings
    python3 chartcore/scripts/draw_icons.py --check  # exit 1 if any is out of date

The shapes follow the public conventions: INT 1 / IHO S-4 for the symbols,
the IALA system for buoys and topmarks, S-57 for the shape numbers. Nothing
is traced. The symbols traced from OpenCPN's chartsymbols.xml (they carry
`data-source="official-plib"`) and the few written by hand are left alone.

Two kinds of drawing:

* fixed art carries its own colours (`icons::roles::ASSET_HEXES` maps them to
  theme roles);
* coloured shapes (`shape=True`) carry classes only, painted by
  `icons::recolor`:
    area      filled with the section's colour, otherwise invisible
    stripe    stroked with the section's colour, otherwise a thin ink line
    edge      ink outline
    stem      ink line: a waterline or a topmark's staff
    waterline ink ring on paper: the charted position
  A section is `uniform` or `<pattern>-<index>-<count>`.
"""

import math
import pathlib
import sys

OUT = pathlib.Path(__file__).resolve().parent.parent / "assets" / "s52-icons"
INK, PAPER, MAG = "#000000", "#ffffff", "#ec008c"
RED, GREEN, WILD, SHOAL, VIOLET = "#ed1c24", "#00a650", "#2ea948", "#afcce3", "#de44e8"
LEAN = 15  # INT 1 draws floating marks leaning

icons = {}


def n(v):
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def poly(points, close=True):
    return "M" + "L".join(f"{n(x)} {n(y)}" for x, y in points) + ("Z" if close else "")


def ellipse(cx, cy, rx, ry=None, a0=0, a1=360, steps=48):
    ry = rx if ry is None else ry
    count = max(2, round(steps * abs(a1 - a0) / 360))
    full = abs(a1 - a0) >= 360
    return [
        (cx + rx * math.cos(math.radians(a0 + (a1 - a0) * i / count)),
         cy + ry * math.sin(math.radians(a0 + (a1 - a0) * i / count)))
        for i in range(count if full else count + 1)
    ]


def art(d, stroke=INK, width=0.7, fill="none", extra=""):
    """One fixed-colour path."""
    line = "" if stroke is None else (
        f' stroke="{stroke}" stroke-width="{n(width)}"'
        ' stroke-linecap="round" stroke-linejoin="round"')
    return f'<path d="{d}" fill="{fill}"{line}{extra}/>'


def solid(d, fill=INK, extra=""):
    return art(d, None, 0, fill, extra)


def ring(cx, cy, r, stroke=INK, width=0.7, fill="none", extra=""):
    return art(poly(ellipse(cx, cy, r)), stroke, width, fill, extra)


def disc(cx, cy, r, fill=INK):
    return solid(poly(ellipse(cx, cy, r)), fill)


def save(name, w, h, *body, shape_id=None):
    inner = "\n".join(f"  {b}" for b in body)
    if shape_id:
        inner = f'  <g id="{shape_id}">\n' + "\n".join(f"    {b}" for b in body) + "\n  </g>"
    icons[name] = (
        "<!-- Drawn for mivnav by chartcore/scripts/draw_icons.py. GPL-2.0-only. -->\n"
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{n(w)}" height="{n(h)}"'
        f' viewBox="0 0 {n(w)} {n(h)}">\n{inner}\n</svg>\n')


# --- coloured shapes: buoys, beacons, topmarks ------------------------------

def cut(points, axis, limit, keep_below):
    """The part of a polygon on one side of an axis-parallel line."""
    inside = (lambda p: p[axis] <= limit) if keep_below else (lambda p: p[axis] >= limit)
    out = []
    for i, b in enumerate(points):
        a = points[i - 1]
        if inside(a) != inside(b):
            t = (limit - a[axis]) / (b[axis] - a[axis])
            out.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))
        if inside(b):
            out.append(b)
    return out


def under(points, cx, y, slope):
    """The part of a leaning body above the water, in the body's own axes."""
    level = [(px, py + (px - cx) * slope) for px, py in points]
    return [(px, py - (px - cx) * slope) for px, py in cut(level, 1, y, True)]


def band(points, axis, i, count):
    lo, hi = min(p[axis] for p in points), max(p[axis] for p in points)
    step = (hi - lo) / count
    return cut(cut(points, axis, lo + step * i, False), axis, lo + step * (i + 1), True)


def area(points, section):
    return f'<path class="area {section}" d="{poly(points)}"/>'


def edge(points):
    return f'<path class="edge" d="{poly(points)}"/>'


def stem(name, d):
    return f'<path id="{name}" class="stem" d="{d}"/>'


def painted(points, bands=(2, 3, 4), stripes=(2, 3), squared=False, border=False, trim=lambda p: p):
    """A colourable outline with every pattern split it supports."""
    area = lambda part, section: globals()["area"](trim(part), section)
    out = [area(points, "uniform")]
    for axis, word, counts in ((1, "horizontal", bands), (0, "vertical", stripes)):
        for count in counts:
            out += [area(band(points, axis, i, count), f"{word}-{i}-{count}") for i in range(count)]
    if squared:
        for row in range(2):
            for col in range(2):
                out.append(area(band(band(points, 1, row, 2), 0, col, 2), f"squared-{(row + col) % 2}-2"))
    if border:
        cx = sum(p[0] for p in points) / len(points)
        cy = sum(p[1] for p in points) / len(points)
        inner = [(cx + (x - cx) * 0.55, cy + (y - cy) * 0.55) for x, y in points]
        out += [area(points, "border-0-2"), area(inner, "border-1-2")]
    return out + [edge(trim(points))]


def afloat(name, shape, w, h, points, lean=True, extra=(), **split):
    """A buoy: body on a waterline, its position the ring on that line."""
    cx, y = w / 2, h - 2
    tilt = f' transform="rotate({LEAN} {n(cx)} {n(y)})"' if lean else ""
    if lean:  # the leaning hull goes on below the water and is cut off there
        slope = math.tan(math.radians(LEAN))
        split["trim"] = lambda part: under(part, cx, y, slope)
    save(name, w, h,
         stem("water", f"M0.4 {n(y)}H{n(w - 0.4)}"),
         f"<g{tilt}>", *painted(points, **split), *extra, "</g>",
         f'<path id="position" class="waterline" d="{poly(ellipse(cx, y, 1.1))}"/>',
         shape_id=shape)


def fixed(name, shape, w, h, *body):
    """A beacon: standing on a base line, its position the ring on it."""
    cx, y = w / 2, h - 2
    save(name, w, h, stem("ground", f"M{n(cx - 3.4)} {n(y)}H{n(cx + 3.4)}"), *body,
         f'<path id="position" class="waterline" d="{poly(ellipse(cx, y, 1.1))}"/>', shape_id=shape)


def mirrored(right):
    """Close a right-hand profile, given bottom to top, about x = 0."""
    return right + [(-x, y) for x, y in reversed(right)]


def at(points, cx, cy):
    return [(cx + x, cy + y) for x, y in points]


def buoys():
    c = 5.5
    afloat("conical", "BOYSHP_1", 11, 9, at(mirrored([(2.9, 0.9), (2.9, 0), (2.5, -2.1), (1.5, -4.2), (0.12, -5.9)]), c, 7))
    afloat("can", "BOYSHP_2", 11, 8, at(mirrored([(2.7, 0.9), (2.7, 0), (2.4, -4.4)]), c, 6))
    afloat("spherical", "BOYSHP_3", 11, 7, ellipse(c, 3.3, 2.95, 2.95, 157, 383), lean=False)
    afloat("pillar", "BOYSHP_4", 11, 14,
           at(mirrored([(2.8, 0.9), (2.8, 0), (2.4, -2.3), (1.25, -3.3), (0.75, -11.2)]), c, 12))
    afloat("spar", "BOYSHP_5", 11, 14, at(mirrored([(0.85, 0.3), (0.85, 0), (0.65, -10.9)]), c, 12))
    cask = ellipse(8.2, 3.1, 1.3, 1.9, -90, 90) + ellipse(2.8, 3.1, 1.3, 1.9, 90, 270)
    afloat("barrel", "BOYSHP_6", 11, 7, cask, lean=False, bands=(2,))
    hull = [(2.4, 5), (13.6, 5), (15.2, 2.3), (9.1, 2.3), (8.7, 0.4), (7.3, 0.4), (6.9, 2.3), (0.8, 2.3)]
    afloat("super-buoy", "BOYSHP_7", 16, 7, hull, lean=False, bands=(2, 3))
    vessel = [(2.6, 7), (13.4, 7), (15.4, 4.2), (8.6, 4.2), (8.4, 0.4), (7.6, 0.4), (7.4, 4.2), (0.6, 4.2)]
    save("light_float", 16, 9, stem("water", "M0.4 7H15.6"),
         f'<path id="hull" class="area uniform" d="{poly(vessel)}"/>', edge(vessel),
         f'<path id="position" class="waterline" d="{poly(ellipse(8, 7, 1.1))}"/>')


def beacons():
    c = 5.5
    pole = [f'<path class="stripe uniform" d="M{c} 12V0.8"/>']
    for count in (2, 3):
        step = 11.2 / count
        pole += [f'<path class="stripe horizontal-{i}-{count}" d="M{c} {n(0.8 + step * i)}v{n(step)}"/>'
                 for i in range(count)]
    fixed("stake", "BCNSHP_1", 11, 14, *pole)
    fixed("tower", "BCNSHP_3", 11, 13, *painted(at(mirrored([(3, 0), (1.9, -10.4)]), c, 11), squared=True))
    frame = "M2.6 11L4.7 0.8H6.3L8.4 11M3.1 8.6H7.9M3.7 5.6H7.3M4.2 3H6.8M3.1 8.6L7.3 5.6M7.9 8.6L3.7 5.6M3.7 5.6L6.8 3M7.3 5.6L4.2 3"
    fixed("lattice", "BCNSHP_4", 11, 13, f'<path class="stripe uniform" d="{frame}"/>')
    fixed("pile", "BCNSHP_5", 11, 13, *painted(at(mirrored([(1.3, 0), (1.3, -10.3)]), c, 11)))
    stones = cairn_stones(c, 10)
    fixed("cairn", "BCNSHP_6", 11, 12,
          *[area(s, "uniform") for s, _ in stones],
          *[area(s, f"horizontal-{0 if row > 0 else 1}-2") for s, row in stones],
          *[edge(s) for s, _ in stones])
    # withies: a bare branch, twigs up to port and down to starboard (INT 1 Q 92)
    for side, tip in (("port", -1), ("starboard", 1)):
        twigs = "".join(f"M5.5 {y}L{n(5.5 - 2.6)} {n(y + 2.4 * tip)}M5.5 {y}L{n(5.5 + 2.6)} {n(y + 2.4 * tip)}"
                        for y in ((3.6, 6, 8.4) if tip < 0 else (1.2, 3.6, 6)))
        save(f"withy-{side}", 11, 14, stem("ground", "M2.1 12H8.9"), art(f"M5.5 12V1{twigs}", INK, 0.7),
             f'<path id="position" class="waterline" d="{poly(ellipse(5.5, 12, 1.1))}"/>')


def cairn_stones(cx, base):
    r = 1.45
    rows = [(0, 3), (1, 2), (2, 1)]
    return [(ellipse(cx + (i - (count - 1) / 2) * 2 * r, base - r - row * 2.55, r), row)
            for row, count in rows for i in range(count)]


def topmark(name, shape, w, h, parts, foot, **split):
    """`parts` are colourable outlines; `foot` is where the staff starts."""
    c = w / 2
    body = [stem("staff", f"M{n(c)} {n(foot)}V{n(h)}")]
    if len(parts) == 1:
        body += painted(parts[0], **split)
    else:
        lower, upper = max(p[1] for p in parts[0]), min(p[1] for p in parts[1])
        if upper > lower:
            body.append(stem("link", f"M{n(c)} {n(lower)}V{n(upper)}"))
        for i, part in enumerate(parts):
            body += [area(part, "uniform"), area(part, f"horizontal-{i}-2"), edge(part)]
    save(name, w, h, *body, shape_id=shape)


def topmarks():
    c = 3.5
    up = lambda y, h=3.9, r=2.7: [(c, y), (c + r, y + h), (c - r, y + h)]
    down = lambda y, h=3.9, r=2.7: [(c - r, y), (c + r, y), (c, y + h)]
    ball = lambda y, r=2.1: ellipse(c, y + r, r)
    topmark("cone_point_up", "TOPSHP_1", 7, 6, [up(0.4, 4.2)], 4.6, bands=(), stripes=())
    topmark("cone_point_down", "TOPSHP_2", 7, 6, [down(0.4, 4.2)], 4.6, bands=(), stripes=())
    topmark("sphere", "TOPSHP_3", 7, 6, [ball(0.3, 2.3)], 4.9, bands=(2,), stripes=())
    topmark("2_spheres", "TOPSHP_4", 7, 10, [ball(0.3, 1.95), ball(4.7, 1.95)], 8.6)
    topmark("cylinder", "TOPSHP_5", 7, 6, [[(1.4, 0.4), (5.6, 0.4), (5.6, 4.7), (1.4, 4.7)]], 4.7, bands=(2, 3), stripes=())
    for name, shape, d in (("x-shape", "TOPSHP_7", "M1.1 0.8L5.9 5.6M5.9 0.8L1.1 5.6"),
                           ("cross", "TOPSHP_8", "M3.5 0.6V5.8M0.9 3.2H6.1")):
        save(name, 7, 7, stem("staff", f"M3.5 {3.2 if name == 'x-shape' else 5.8}V7"),
             f'<path class="stripe uniform" d="{d}"/>', shape_id=shape)
    topmark("2_cones_point_together", "TOPSHP_10", 7, 10, [down(0.4), up(4.5)], 8.4)
    topmark("2_cones_base_together", "TOPSHP_11", 7, 11, [up(0.4), down(5.1)], 9)
    topmark("2_cones_up", "TOPSHP_13", 7, 11, [up(0.4), up(5.1)], 9)
    topmark("2_cones_down", "TOPSHP_14", 7, 10, [down(0.4), down(4.6)], 8.5)
    rich = dict(bands=(2, 3), stripes=(2, 3), squared=True, border=True)
    topmark("rhombus", "TOPSHP_12", 7, 8, [[(c, 0.4), (6.4, 3.4), (c, 6.4), (0.6, 3.4)]], 6.4, **rich)
    topmark("sphere_over_rhombus", "TOPSHP_18", 7, 11,
            [ball(0.3, 1.95), [(c, 4.6), (6, 7.1), (c, 9.6), (1, 7.1)]], 9.6)
    topmark("square", "TOPSHP_19", 7, 7, [[(1, 0.4), (6, 0.4), (6, 5.4), (1, 5.4)]], 5.4, **rich)
    topmark("circle", "TOPSHP_26", 5, 7, [ellipse(2.5, 2.8, 2.2)], 5, **rich)
    three = dict(bands=(3,), stripes=(2, 3), border=True)
    topmark("triangle_point_up", "TOPSHP_24", 7, 7, [up(0.4, 5, 3)], 5.4, **three)
    topmark("triangle_point_down", "TOPSHP_25", 7, 7, [down(0.4, 5, 3)], 5.4, **three)
    flag = [(5, 0.4), (9.6, 0.4), (9.6, 3.6), (5, 3.6)]
    topmark("flag", "TOPSHP_17", 10, 6, [flag], 0.4, **rich)
    # a besom: broom twigs on a staff, point up spreading upwards (OpenCPN TOPMAR87/88)
    save("besom_point_down", 5, 7, art("M2.5 7V0.7M2.5 0.7L0.7 4.4M2.5 0.7L4.3 4.4M2.5 0.7L1.6 4.8M2.5 0.7L3.4 4.8", INK, 0.6),
         shape_id="TOPSHP_16")
    save("besom_point_up", 5, 7, art("M2.5 7V0.6M2.5 4.8L0.7 1.1M2.5 4.8L4.3 1.1M2.5 4.8L1.6 0.7M2.5 4.8L3.4 0.7", INK, 0.6),
         shape_id="TOPSHP_15")


def lights():
    # INT 1 P 1: a drop with its tip on the position, and the position star
    drop = "M3 0.2C3.4 4.2 5.7 7.6 5.7 10.6A2.7 2.7 0 0 1 0.3 10.6C0.3 7.6 2.6 4.2 3 0.2Z"
    save("light", 6, 14, f'<path class="area uniform" d="{drop}"/>')
    beam = [(5.9, 1.9), (8.1, 1.9), (12.8, 7.6), (1.2, 7.6)]
    save("floodlight", 14, 8, area(beam, "uniform"), edge(beam),
         edge(ellipse(7, 1.9, 1.7, 1.7, 180, 360)))
    star = lambda cx, cy, r: poly([
        (cx + (r if i % 2 == 0 else r * 0.42) * math.sin(math.pi * i / 5),
         cy - (r if i % 2 == 0 else r * 0.42) * math.cos(math.pi * i / 5)) for i in range(10)])
    save("light-major", 10, 10, solid(star(5, 5, 4.8)), disc(5, 5, 0.95, PAPER))
    save("light-minor", 7, 7, solid(star(3.5, 3.5, 3.3)))


# --- landmarks (INT 1 E): drawn upright on a small ring, the position --------

def landmark(name, w, h, cat, *body):
    c, y = w / 2, h - 1.2
    save(name, w, h, *body, art(f"M{n(c - 3)} {n(y)}H{n(c - 0.9)}M{n(c + 0.9)} {n(y)}H{n(c + 3)}", INK, 0.6),
         ring(c, y, 0.9, INK, 0.6), shape_id=f"CATLMK_{cat}" if cat else None)


def landmarks():
    c = 5.5
    save("cairn-lmk", 11, 12, *[art(poly(s), INK, 0.6, PAPER) for s, _ in cairn_stones(c, 10.4)],
         stem("ground", "M1 10.8H10"), shape_id="CATLMK_1")
    landmark("chimney", 11, 14, 3, art("M4.2 11.9L4.8 3.4H6.2L6.8 11.9", INK, 0.7),
             art("M5.6 2.6C5.8 1.4 7 2 7.3 1.1C7.7 0.3 9 0.9 9.6 0.5", INK, 0.6))
    landmark("dish_aerial", 11, 14, 4, art("M3.9 11.9L5.5 7.4L7.1 11.9", INK, 0.7),
             art("M2.3 2.2A4.6 4.6 0 0 0 8.8 8.4Z", INK, 0.7, PAPER), art("M5.5 5.3L8 2.8", INK, 0.7), disc(8.2, 2.6, 0.6))
    landmark("flagstaff", 11, 14, 5, art("M5.5 11.9V0.7", INK, 0.7), solid("M5.5 0.7L10.2 2.5L5.5 4.3Z"))
    landmark("flare-stack", 11, 19, 6, art("M4.6 16.9L5 7.4H6L6.4 16.9", INK, 0.7),
             art("M5.5 7C3.3 5.6 3.8 3.6 5.2 2.5C5.4 1.8 5.4 1.2 5.2 0.6C7.4 1.7 8.4 5 5.5 7Z", INK, 0.6))
    landmark("mast", 11, 14, 7, art("M5.5 11.9V0.7M5.5 0.9L2.6 12M5.5 0.9L8.4 12", INK, 0.6))
    landmark("windsock", 11, 12, 8, art("M3.4 10.7V0.7M5.5 9.9V9.9", INK, 0.7),
             art("M3.4 1L9.8 2.4V3.6L3.4 4.6M5.6 1.5V4.2M7.7 2V3.9", INK, 0.6))
    landmark("monument", 11, 12, 9, art("M3.6 9.8V8.2H7.4V9.8M4.6 8.2L5 1.6L5.5 0.6L6 1.6L6.4 8.2", INK, 0.7))
    landmark("column", 11, 13, 10, art("M3.7 10.8V9.6H7.3V10.8M4.7 9.6V2.2M6.3 9.6V2.2M3.8 2.2H7.2M4.2 0.8H6.8V2.2H4.2Z", INK, 0.7))
    landmark("obelisk", 11, 15, 12, art("M4 12.8L4.7 2.4L5.5 0.6L6.3 2.4L7 12.8", INK, 0.7), art("M4.7 2.4H6.3", INK, 0.6))
    landmark("statue", 11, 12, 13, ring(5.5, 1.6, 1.1, INK, 0.7),
             art("M5.5 2.7V6.2M5.5 3.6L3.3 5.2M5.5 3.6L8 2M5.5 6.2L4.3 8.4M5.5 6.2L6.7 8.4M3.4 9.8V8.4H7.6V9.8", INK, 0.7))
    landmark("dome", 11, 9, 15, art("M1.5 6.9A4 4.6 0 0 1 9.5 6.9", INK, 0.7), art("M5.5 2.3V0.6", INK, 0.7))
    landmark("radar_scanner", 11, 15, 16, art("M4 12.9L5 4H6L7 12.9M4.4 9.4H6.6", INK, 0.7),
             art("M1.6 1.2C3.6 3.2 7.4 3.2 9.4 1.2M5.5 2.7V4", INK, 0.8))
    landmark("tower-lmk", 11, 13, 17, art("M3.6 10.9L4.3 3.6H6.7L7.4 10.9", INK, 0.7),
             art("M3.7 3.6V1.2H4.9V2.2H6.1V1.2H7.3V3.6Z", INK, 0.7))
    landmark("windmill", 11, 9, 18, art("M4.2 7L4.8 3.7H6.2L6.8 7", INK, 0.7), art("M2.4 0.6L8.6 6.2M8.6 0.6L2.4 6.2", INK, 0.7))
    blades = "".join(f"M5.5 4.8L{n(5.5 + 4.2 * math.sin(math.radians(a)))} {n(4.8 - 4.2 * math.cos(math.radians(a)))}"
                     for a in (0, 120, 240))
    landmark("windmotor", 11, 15, 19, art("M5.5 12.9V4.8", INK, 0.7), art(blades, INK, 0.9), disc(5.5, 4.8, 0.8))
    landmark("church", 11, 11, 20, art("M5.5 0.6V4.6M4 2H7", INK, 0.9), art("M3.2 8.9V6.4L5.5 4.6L7.8 6.4V8.9", INK, 0.7))
    # not landmarks by class, so centred on the feature
    save("radio-mast", 11, 17, art("M5.5 14.9V5M5.5 5L3 14.9M5.5 5L8 14.9M4.2 10.2H6.8M3.6 12.6H7.4", INK, 0.7),
         art("M3.7 5.4A2.6 2.6 0 0 1 3.7 2M2 6.8A4.9 4.9 0 0 1 2 0.6M7.3 5.4A2.6 2.6 0 0 0 7.3 2M9 6.8A4.9 4.9 0 0 0 9 0.6", INK, 0.7),
         disc(5.5, 3.7, 0.9), ring(5.5, 15.8, 0.9, INK, 0.6))
    save("watertower", 11, 13, art("M2.4 1.4H8.6V5.2L6.9 6.8H4.1L2.4 5.2Z", INK, 0.7), art("M4.4 6.8L3.6 11M6.6 6.8L7.4 11", INK, 0.7),
         art("M2.4 11.8H4.6M6.4 11.8H8.6", INK, 0.6), ring(5.5, 11.8, 0.9, INK, 0.6))
    save("building", 5, 5, art("M0.7 0.7H4.3V4.3H0.7Z", INK, 0.6, INK, ' fill-opacity="0.55"'))


# --- hazards (INT 1 K) -------------------------------------------------------

def hazards():
    dots = ' stroke-dasharray="0 1.62"'
    oval = poly(ellipse(8, 5, 7.3, 4.4))
    for name, fill, extra in (("DANGER51", SHOAL, dots), ("DANGER52", "none", dots),
                              ("DANGER53", WILD, dots + ' fill-opacity="0.45"')):
        save(name, 16, 10, art(oval, INK, 0.75, fill, extra))
    wreck = lambda y: art(f"M2.6 {n(y)}H13.4M8 {n(y - 2.5)}V{n(y + 2.5)}M5.2 {n(y - 1.6)}V{n(y + 1.6)}M10.8 {n(y - 1.6)}V{n(y + 1.6)}", INK, 0.75)
    save("wreck-dangerous", 16, 10, art(oval, INK, 0.75, SHOAL, dots), wreck(5))
    save("wreck-non-dangerous", 16, 6, wreck(3))
    # K 24, any part of the hull showing: a listing hull with its mast
    save("wreck-hull_showing", 16, 16, art("M1.6 7.4L13.8 10.6L12 12.6H4.6Z", INK, 0.7, INK),
         art("M8.4 9L10.4 2.2M9.1 6.6L12.6 6.2", INK, 0.8), art("M0.6 12.6H6.9M9.1 12.6H15.4", INK, 0.7), ring(8, 12.9, 1, INK, 0.6, PAPER))
    save("rock-submerged", 5, 5, art("M2.5 0.5V4.5M0.5 2.5H4.5", INK, 0.7))
    save("rock-awash", 5, 5, art("M2.5 0.5V4.5M0.5 2.5H4.5", INK, 0.7), *[disc(x, y, 0.42) for x in (1.1, 3.9) for y in (1.1, 3.9)])
    save("obstruction", 11, 11, art(poly(ellipse(5.5, 5.5, 4.9)), INK, 0.75, SHOAL, ' stroke-dasharray="0 1.539"'))
    save("foul", 11, 11, art("M4.5 1L3.3 10M7.7 1L6.5 10M1.4 3.7H10M1 7.3H9.6", INK, 0.75))


# --- areas, limits, services (INT 1 N, T; magenta) ---------------------------

def fish(cx, cy, s, color, width=0.7):
    x = lambda v: n(cx + v * s)
    y = lambda v: n(cy + v * s)
    return art(f"M{x(-6)} {y(0)}C{x(-3.6)} {y(-3.2)} {x(0.8)} {y(-3.2)} {x(3.4)} {y(0)}C{x(0.8)} {y(3.2)} {x(-3.6)} {y(3.2)} {x(-6)} {y(0)}Z"
               f"M{x(3.4)} {y(0)}L{x(6)} {y(-2.3)}V{y(2.3)}Z", color, width) + disc(cx - 4 * s, cy - 0.6 * s, 0.45 * max(s, 0.8), color)


def anchor(cx, top, h, color, width):
    ring_r = h * 0.09
    y = lambda f: n(top + h * f)
    x = lambda f: n(cx + h * f)
    arm = f"M{x(-0.36)} {y(0.62)}C{x(-0.33)} {y(0.88)} {x(-0.14)} {y(1)} {n(cx)} {y(1)}C{x(0.14)} {y(1)} {x(0.33)} {y(0.88)} {x(0.36)} {y(0.62)}"
    flukes = (f"M{x(-0.36)} {y(0.58)}L{x(-0.45)} {y(0.76)}L{x(-0.24)} {y(0.73)}ZM{x(0.36)} {y(0.58)}L{x(0.45)} {y(0.76)}L{x(0.24)} {y(0.73)}Z")
    return [ring(cx, top + ring_r, ring_r, color, width), art(f"M{n(cx)} {y(0.18)}V{y(1)}M{x(-0.24)} {y(0.3)}H{x(0.24)}{arm}", color, width),
            solid(flukes, color)]


def areas():
    save("anchor", 16, 20, *anchor(8, 2, 16, MAG, 1.2))
    save("no-anchor", 14, 21, *anchor(7, 4, 13, MAG, 1.1), art("M1.2 17.6L12.8 3.4", MAG, 1.2))
    save("caution", 14, 14, art("M7 1.3L13 12.4H1Z", MAG, 1), art("M7 5V8.8", MAG, 1.1), disc(7, 10.7, 0.7, MAG))
    save("no-entry", 10, 10, ring(5, 5, 4.3, MAG, 1), art("M2.8 5H7.2", MAG, 1.5))
    save("no-fishing", 16, 8, fish(8, 4, 1, MAG, 0.8), art("M3.6 7.4L12.4 0.6", MAG, 0.9))
    save("fish", 14, 6, fish(7, 3, 0.95, WILD, 0.7))
    save("marine-farm", 18, 18, art("M1.4 1.4H16.6V16.6H1.4Z", INK, 0.8, "none", ' stroke-dasharray="2.2 1.6"'), fish(9, 9, 0.92, INK, 0.7))
    save("flash", 6, 12, solid("M3.9 0.5L0.7 6.7H2.7L1.7 11.5L5.4 4.8H3.2Z", MAG))
    save("ferry", 10, 6, art("M0.8 3.4H9.2L8 5.4H2Z", INK, 0.6, INK), art("M2.6 3.4V1.8H7V3.4M5.4 1.8V0.6", INK, 0.6))
    save("notice-board", 6, 9, art("M0.6 0.6H5.4V4.4H0.6Z", INK, 0.7, PAPER), art("M3 4.4V8.5M1.7 1.9H4.3M1.7 3.1H4.3", INK, 0.6))
    # vertical clearance (INT 1 D 20): limits above and below, arrows between
    for name, color in (("clearance", INK), ("clearance-safe", VIOLET)):
        save(name, 10, 12, art("M1.6 0.8H8.4M1.6 11.2H8.4M5 1.8V10.2", color, 0.7),
             solid("M5 1.1L6.4 3.5H3.6ZM5 10.9L6.4 8.5H3.6Z", color))
    # direction of buoyage (INT 1 Q 130.2): port and starboard lights beside the arrow
    for name, left, right in (("a", RED, GREEN), ("b", GREEN, RED)):
        save(f"dir-buoyage-{name}", 32, 32, art("M16 1.4L25.4 12.6H20.4V30.4H11.6V12.6H6.6Z", MAG, 1.1),
             disc(5, 21, 2.6, left), disc(27, 21, 2.6, right))
    save("TSS-arrow", 18, 54, art("M9 1.2L16.8 15.4H12V52.8H6V15.4H1.2Z", MAG, 1.2))
    # radio calling-in point (INT 1 M 40): the channel goes in the ring
    save("VHF", 16, 40, ring(8, 20, 7.2, MAG, 1), art("M8 12.6V6.4M8 27.4V37", MAG, 1), solid("M8 1.4L11 7.2H5Z", MAG))
    save("pilot-boarding", 14, 14, ring(7, 7, 6.2, MAG, 0.9), solid("M7 2.7L10 7L7 11.3L4 7Z", MAG))
    save("rescue", 10, 10, ring(5, 5, 4.3, INK, 0.8), art("M5 2.5V7.5M2.5 5H7.5", INK, 1.4))
    save("signal", 12, 12, art("M6 11.4V0.8M2.6 3H9.4M6 0.8L2.6 3M6 0.8L9.4 3M4.4 11.4H7.6", INK, 0.7), disc(2.9, 5.2, 1.1), solid("M7.9 4.2H10.3V6.4H7.9Z"),
         art("M2.9 3V4.1M9.1 3V4.2", INK, 0.6))
    save("pilpnt", 3, 3, ring(1.5, 1.5, 1.1, INK, 0.6, INK))
    save("radar-reflector", 14, 6, art("M7 5.6V3.4M4.8 3.4H9.2M4.3 2.4L1.9 0.8M9.7 2.4L12.1 0.8M7 2V0.5", INK, 0.7))
    # line patterns, one period wide: submarine cable (L 30), pipeline (L 40)
    save("cable", 12, 4, art("M-3 2Q-1.5 4.6 0 2T3 2T6 2T9 2T12 2T15 2", MAG, 0.8))
    save("pipeline", 12, 4, art("M-1 2H13", MAG, 0.8), disc(6, 2, 1.4, MAG))


def main():
    for draw in (buoys, beacons, topmarks, lights, landmarks, hazards, areas):
        draw()
    if "--check" in sys.argv:
        stale = [k for k, v in icons.items()
                 if not (OUT / f"{k}.svg").is_file() or (OUT / f"{k}.svg").read_text() != v]
        if stale:
            sys.exit(f"out of date, run chartcore/scripts/draw_icons.py: {', '.join(sorted(stale))}")
        return
    for name, svg in icons.items():
        (OUT / f"{name}.svg").write_text(svg)
    print(f"{len(icons)} symbols drawn")


main()
