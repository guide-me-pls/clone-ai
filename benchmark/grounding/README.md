# Grounding benchmark (ScreenSpot-style)

**English** · [简体中文](README.zh-CN.md)

Measures visual grounding: given a screenshot and an instruction, the agent
replies with a click point `[x, y]`. A hit means the point lies inside the
annotated bounding box; the score is `hit@1` plus the distance to the box edge.

This slice is **synthetic** (hand-made SVG screens, 5 cases) but uses the
ScreenSpot/OSWorld-G schema (`image`, `instruction`, `bbox`, `size`), so
official ScreenSpot JSON can be converted into `manifest.json` one-for-one.

```bash
node benchmark/grounding/score.mjs --task settings-gear --point "350,40"
node benchmark/grounding/run.mjs --agent claude --model <id> [--task settings-gear]
```

## Source benchmarks to import

- ScreenSpot / ScreenSpot-Pro (GUI grounding, image + instruction + bbox)
- OSWorld-G (grounding split of OSWorld)
- OSWorld (full desktop tasks with per-task Python checkers)

Attribution and license of the original datasets stay with their repositories;
only converted slices belong here.
