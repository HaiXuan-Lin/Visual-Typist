#!/usr/bin/env python3
"""Draws \\epsilon in math italic, as every other lowercase Greek letter.

MathLive 0.109 tells lowercase Greek letters (italic in TeX's letter shape style) by the pattern
/^[\\u03B1-\\u03C9]|\\u03D1|\\u03D5|\\u03D6|\\u03F1|\\u03F5]$/, whose character class closes too
early: its last alternative asks for U+03F5 followed by a "]", so \\epsilon (U+03F5) alone did not
match and was set upright in the main font, unlike \\varepsilon and the rest. The letters of the
alternatives belong in the character class.
"""
import sys
from pathlib import Path

path = Path(sys.argv[1])
source = path.read_text()
old = 'bp=/^[\\u03B1-\\u03C9]|\\u03D1|\\u03D5|\\u03D6|\\u03F1|\\u03F5]$/'
new = 'bp=/^[\\u03B1-\\u03C9\\u03D1\\u03D5\\u03D6\\u03F1\\u03F5]$/'
if new in source:
    sys.exit(0)
if source.count(old) != 1:
    sys.exit(f"{path}: the expected MathLive Greek letter pattern was not found; review the patch for this version.")
path.write_text(source.replace(old, new))
print(f"Patched {path}")
