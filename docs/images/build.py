#!/usr/bin/env python3
"""Draws hero.svg and journey.svg. Text becomes outlines, because GitHub shows an SVG
without access to web fonts.

    npm install && pip install fonttools brotli && python3 docs/images/build.py
"""
from pathlib import Path
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

HERE = Path(__file__).parent
FONT = HERE.parents[1] / "node_modules/next/dist/next-devtools/server/font/geist-latin.woff2"
# The app's own colours (src/app/globals.css).
CANVAS, PANEL, PANEL2, EDGE, EDGE2 = "#0a0d13", "#141922", "#1b212c", "#2a3341", "#3a4557"
INK, INK2, INK3 = "#f2f5fa", "#c2ccd9", "#8592a3"
BLUE, GREEN, YELLOW, NAVY = "#5b9dff", "#34d399", "#fbbf24", "#06122a"
fonts = {}


def text(s, x, y, size, fill=INK, weight=500, anchor="start", track=0.0):
    if weight not in fonts:
        fonts[weight] = instantiateVariableFont(TTFont(FONT), {"wght": weight})
    f = fonts[weight]
    glyphs, cmap, k = f.getGlyphSet(), f.getBestCmap(), size / f["head"].unitsPerEm
    names = [cmap[ord(c)] for c in s]
    width = sum(glyphs[n].width * k + track for n in names) - track
    x -= {"start": 0, "middle": width / 2, "end": width}[anchor]
    pen = SVGPathPen(glyphs, lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
    for n in names:
        glyphs[n].draw(TransformPen(pen, (k, 0, 0, -k, x, y)))
        x += glyphs[n].width * k + track
    return f'<path fill="{fill}" d="{pen.getCommands()}"/>'


def rect(x, y, w, h, fill, r=0, stroke=None, extra=""):
    line = f' stroke="{stroke}" stroke-width="1.5"' if stroke else ""
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}"{line}{extra}/>'


def svg(w, h, title, body, style=""):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img" '
            f'aria-label="{title}"><title>{title}</title><style>{style}</style>{"".join(body)}</svg>\n')


def wave(y, amp, length, fill, cls, w=1280, h=520):
    """A band of water two wavelengths wider than the picture, so it can slide."""
    d, x = f"M{-length} {y}", -length
    while x < w + length:
        d += f"q{length / 4} {-amp} {length / 2} 0t{length / 2} 0"
        x += length
    return f'<path class="{cls}" fill="{fill}" d="{d}V{h}H{-length}Z"/>'


def container(x, y, label, fill, w=74, h=44):
    ribs = "".join(rect(x + 7 + i * 10, y + 6, 1.5, h - 12, NAVY, 0, None, ' opacity=".16"') for i in range(7))
    return rect(x, y, w, h, fill, 3) + ribs + text(label, x + w / 2, y + h / 2 + 6.5, 18, NAVY, 650, "middle")


def hero():
    b = [rect(0, 0, 1280, 520, CANVAS)]
    # Stars: few, uneven, and only above the far shore.
    for x, y, r in [(618, 60, 1.6), (702, 128, 1.1), (790, 44, 1.3), (884, 104, 1.8), (968, 52, 1.1), (1046, 132, 1.3), (1130, 38, 1.7),
                    (1218, 96, 1.2), (560, 168, 1.1), (836, 186, 1.0), (1240, 190, 1.4), (490, 40, 1.2)]:
        b.append(f'<circle cx="{x}" cy="{y}" r="{r}" fill="{INK2}" opacity=".7"/>')
    b.append(f'<path fill="{PANEL}" d="M0 372L150 330 262 356 420 306 560 350 720 318 866 352 1010 300 1150 340 1280 312V420H0Z"/>')

    b.append(text("Ferry", 76, 170, 124, INK, 650, track=-5))
    b.append(text("Dropbox to your NAS,", 82, 236, 31, INK2, 450, track=-.3))
    b.append(text("checked on arrival.", 82, 276, 31, INK2, 450, track=-.3))

    # Left quay: where the months wait. Right quay: the NAS, as a harbour building.
    b.append(rect(-10, 392, 232, 140, PANEL2, 4, EDGE))
    b.append(container(26, 346, "Oct", BLUE) + container(108, 346, "Nov", BLUE) + container(66, 300, "Dec", BLUE))
    b.append(rect(996, 392, 304, 140, PANEL2, 4, EDGE))
    b.append(container(1022, 348, "Mar", GREEN, 66) + container(1022, 302, "Apr", GREEN, 66))
    b.append(rect(1098, 176, 150, 216, PANEL, 8, EDGE2))
    for i in range(5):
        y = 192 + i * 38
        full = i > 0
        b.append(rect(1112, y, 122, 29, CANVAS, 4, EDGE))
        b.append(rect(1122, y + 11.5, 72, 6, EDGE2 if not full else INK3, 3))
        b.append(f'<circle class="{"led" if i == 0 else ""}" cx="1218" cy="{y + 14.5}" r="4.5" fill="{GREEN if full else YELLOW}"/>')

    b.append(wave(410, 9, 320, "#13233f", "w1"))
    # The ferry. Drawn around its own waterline, then placed.
    ship = [
        rect(92, -90, 168, 44, INK2, 4), *(f'<circle cx="{112 + i * 26}" cy="-68" r="6" fill="{NAVY}"/>' for i in range(6)),  # cabin
        rect(110, -148, 118, 60, INK, 6),  # bridge
        *(rect(122 + i * 25, -134, 17, 17, BLUE if i < 4 else INK, 3) for i in range(4)),
        rect(110, -104, 118, 5, BLUE),
        rect(182, -184, 26, 38, BLUE, 3), rect(182, -174, 26, 8, INK),  # funnel
        f'<path stroke="{INK2}" stroke-width="3" d="M136 -148V-188"/><circle class="led" cx="136" cy="-191" r="4.5" fill="{YELLOW}"/>',
        container(-172, -92, "Jul", BLUE), container(-92, -92, "Aug", BLUE), container(-12, -92, "Sep", BLUE),
        container(-132, -138, "May", BLUE), container(-52, -138, "Jun", BLUE),
        f'<path fill="{INK}" d="M-226 -48H330Q300 -8 250 26H-196Z"/>',
        f'<path fill="{BLUE}" d="M-207 0H285Q268 16 236 36H-190Z"/>',
        f'<path fill="none" stroke="{INK3}" stroke-width="2" d="M270 -48V-62M292 -48V-62M264 -62H312V-48"/>',
    ]
    b.append(f'<g transform="translate(560 420)"><g class="bob">{"".join(ship)}</g></g>')
    b.append(wave(438, 10, 256, "#1a3a6e", "w2"))
    b.append(wave(472, 11, 320, "#2458a8", "w3"))
    return svg(1280, 520, "Ferry: Dropbox to your NAS, checked on arrival", b, """
.w1{animation:s 19s linear infinite}.w2{animation:m 13s linear infinite}.w3{animation:s 11s linear infinite reverse}
.bob{animation:b 6s ease-in-out infinite}.led{animation:l 3s ease-in-out infinite}
@keyframes s{to{transform:translateX(320px)}}@keyframes m{to{transform:translateX(256px)}}
@keyframes b{0%,100%{transform:translateY(-2px) rotate(-.5deg)}50%{transform:translateY(4px) rotate(.6deg)}}
@keyframes l{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}""")


def journey():
    """What happens to one month, left to right."""
    steps = [
        ("Copy", "Resumes by itself, and", "stops before the NAS is full", BLUE),
        ("Check", "Every file must be there,", "at the same size", BLUE),
        ("Ask", "Nothing leaves Dropbox", "until you approve", YELLOW),
        ("Check again", "File by file, right", "before anything is deleted", BLUE),
        ("Make room", "The month leaves Dropbox", "and stays on the NAS", GREEN),
    ]
    b = [rect(0, 0, 1280, 270, CANVAS, 14)]
    icons = [
        '<path d="M-13 9h26M0 -14V4M-7 -3 0 4 7 -3"/>',
        '<path d="M-12 0 -4 9 13 -10"/>',
        '<path d="M-7 -6a7 7 0 1 1 10 7q-3 1.500-3 5M0 13v.5"/>',
        '<path d="M-14 -1 -7 7 5 -8M1 5 4 8 15 -7"/>',
        '<path d="M-13 -9H-3L0 -5H13V11H-13ZM-5 3H5"/>',
    ]
    b.append(f'<path fill="none" stroke="{EDGE2}" stroke-width="2.5" d="M128 84H1152"/>')
    b.append(f'<path class="go" fill="none" stroke="{BLUE}" stroke-width="2.5" stroke-dasharray="26 230" d="M128 84H1152"/>')
    for i, (name, one, two, colour) in enumerate(steps):
        x = 128 + i * 256
        b.append(f'<circle cx="{x}" cy="84" r="36" fill="{PANEL}" stroke="{colour}" stroke-width="2.5"/>')
        b.append(f'<g transform="translate({x} 84)" fill="none" stroke="{colour}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">{icons[i]}</g>')
        b.append(text(name, x, 163, 25, INK, 620, "middle", -.4))
        b.append(text(one, x, 196, 17.5, INK2, 420, "middle") + text(two, x, 220, 17.5, INK2, 420, "middle"))
    title = "Copy, check, ask, check again, then make room on Dropbox"
    return svg(1280, 270, title, b, """
.go{animation:g 5s linear infinite}@keyframes g{to{stroke-dashoffset:-256}}
@media (prefers-reduced-motion:reduce){.go{display:none}}""")


if __name__ == "__main__":
    (HERE / "journey.svg").write_text(journey())
    (HERE / "hero.svg").write_text(hero())
