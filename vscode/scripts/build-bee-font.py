"""Rebuild media/melopita.woff with Python and fonttools. No runtime dependencies.

The glyphs are drawn on a 16-unit grid so that one unit is one pixel in the
16 px status bar. Every frame keeps the same silhouette; only the eyes move,
so the animation reads as the bee looking around and blinking.
"""
import sys
from math import cos, pi, sin
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.areaPen import AreaPen
from fontTools.pens.recordingPen import RecordingPen
from fontTools.pens.reverseContourPen import ReverseContourPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path

BODY = "M1 5 L8 0.6 L15 5 L15 11 L8 15.4 L1 11 Z"
STRIPE = "M3 10 L13 10 L11 11.5 L5 11.5 Z"
EYE_X, EYE_Y, EYE_R, PUPIL_R = (5, 11), 7.05, 2.35, 1.1

# Frame name -> (pupil offset in pixels, eye openness from 0 to 1).
FRAMES = {
    "open": (0, 1), "left-half": (-0.5, 1), "left": (-1, 1), "right-half": (0.5, 1), "right": (1, 1),
    "blink-half": (0, 0.45), "blink": (0, 0.14), "sleepy": (0, 0.7),
}


def ellipse(pen, x, y, rx, ry):
    # Eight quadratic segments keep the small circles round after hinting.
    k = 1 / cos(pi / 8)
    point = lambda a, r=1: (x + rx * r * cos(a), y + ry * r * sin(a))
    pen.moveTo(point(0))
    for i in range(8):
        a = i * pi / 4
        pen.qCurveTo(point(a + pi / 8, k), point(a + pi / 4))
    pen.closePath()


def add(pen, draw, fill):
    # Holes run against the body so the non-zero fill rule cuts them out.
    recorded = RecordingPen()
    draw(recorded)
    area = AreaPen()
    recorded.replay(area)
    target = pen if (area.value > 0) == fill else ReverseContourPen(pen)
    recorded.replay(target)


def bee(look=0, open_=1):
    glyph = TTGlyphPen(None)
    pen = TransformPen(glyph, (64, 0, 0, -64, 0, 896))
    add(pen, lambda p: parse_path(BODY, p), True)
    for hole in (STRIPE,):
        add(pen, lambda p: parse_path(hole, p), False)
    reach = EYE_R - PUPIL_R - 0.25
    for x in EYE_X:
        ry = max(EYE_R * open_, 0.42)
        add(pen, lambda p: ellipse(p, x, EYE_Y, EYE_R, ry), False)
        if open_ > 0.3:
            pupil_ry = min(PUPIL_R, ry - 0.35)
            add(pen, lambda p: ellipse(p, x + look * reach, EYE_Y + 0.15, PUPIL_R, pupil_ry), True)
    return glyph.glyph()


font = FontBuilder(1024, isTTF=True)
names = list(FRAMES)
chars = {0xE001: "bee", **{0xE010 + i: name for i, name in enumerate(names)}}
glyphs = {".notdef": TTGlyphPen(None).glyph(), "bee": bee()}
glyphs.update({name: bee(*FRAMES[name]) for name in names})
font.setupGlyphOrder(list(glyphs))
font.setupCharacterMap(chars)
font.setupGlyf(glyphs)
font.setupHorizontalMetrics({name: (1024, getattr(g, "xMin", 0)) for name, g in glyphs.items()})
font.setupHorizontalHeader(ascent=896, descent=-128)
font.setupNameTable({"familyName": "Melopita Icons", "styleName": "Regular",
                     "uniqueFontIdentifier": "Melopita Icons Regular", "fullName": "Melopita Icons Regular",
                     "psName": "MelopitaIcons-Regular"})
font.setupOS2(sTypoAscender=896, sTypoDescender=-128, usWinAscent=896, usWinDescent=128)
font.setupPost()
font.font.flavor = "woff"
out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "media" / "melopita.woff"
font.save(out)
print("\n".join(f"U+{code:04X} {name}" for code, name in chars.items()))
