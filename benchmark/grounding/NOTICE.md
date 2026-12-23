# Third-party data notice

The screenshots under `images/osworld-g/`, `images/osworld-g-hard/` and
`images/osworld-g-brutal/`, and the instructions and bounding boxes in
`manifest.json`, `manifest.hard.json` and `manifest.brutal.json`, are
development, hard and brutal-tier slices of **OSWorld-G**
(<https://github.com/xlang-ai/OSWorld-G>), pinned at commit
`daa6bd8e0e629f0917ad2984df930bf0bd967540`.

OSWorld-G is distributed under the Apache License 2.0. A copy of the upstream
license is kept in [`LICENSE-OSWorld-G.txt`](LICENSE-OSWorld-G.txt). Case ids in
`manifest.json` match the upstream annotations; `bbox` is converted from the
upstream `[x, y, width, height]` box to inclusive `[x1, y1, x2, y2]` image
pixels and rounded to one decimal place.

The hard tier uses 20 other screenshots from the same commit and contains no
case or image from `manifest.json`. `manifest.pilot.json` keeps the five
original hand-drawn SVG cases for schema smoke tests; it is not part of either
20-case score.

The brutal tier uses 20 more screenshots from the same commit, disjoint from
both other slices. Its `brutal-selection.json` records the reviewed instruction
set; `build-brutal.mjs` selects the smallest valid upstream annotation per
instruction and rejects boxes with a short side below 4 px.
