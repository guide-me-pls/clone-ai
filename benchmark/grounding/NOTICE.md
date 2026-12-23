# Third-party data notice

The 20 screenshots under `images/osworld-g/` and the instructions and bounding
boxes in `manifest.json` are a development slice of **OSWorld-G**
(<https://github.com/xlang-ai/OSWorld-G>), pinned at commit
`daa6bd8e0e629f0917ad2984df930bf0bd967540`.

OSWorld-G is distributed under the Apache License 2.0. A copy of the upstream
license is kept in [`LICENSE-OSWorld-G.txt`](LICENSE-OSWorld-G.txt). Case ids in
`manifest.json` match the upstream annotations; `bbox` is converted from the
upstream `[x, y, width, height]` box to inclusive `[x1, y1, x2, y2]` image
pixels and rounded to one decimal place.

`manifest.pilot.json` keeps the five original hand-drawn SVG cases for schema
smoke tests; it is not part of the 20-case development score.
