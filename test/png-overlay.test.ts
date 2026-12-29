import assert from "node:assert/strict";
import test from "node:test";

import { decodePng, drawPointerCrosshair, encodePng } from "../src/mcp/png-overlay.ts";

test("PNG overlay round-trips RGBA pixels and paints a red crosshair", () => {
  const width = 48;
  const height = 32;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      data[offset] = x * 5;
      data[offset + 1] = y * 7;
      data[offset + 2] = 80;
      data[offset + 3] = 255;
    }
  }
  const encoded = encodePng({ width, height, data });
  const decoded = decodePng(encoded);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Buffer.from(decoded.data), Buffer.from(data));

  drawPointerCrosshair(decoded, 24, 16);
  const center = (16 * width + 24) * 4;
  assert.deepEqual([...decoded.data.slice(center, center + 3)], [255, 32, 32]);
  const ring = (16 * width + 10) * 4;
  assert.deepEqual([...decoded.data.slice(ring, ring + 3)], [255, 32, 32]);
  const untouched = 4;
  assert.deepEqual([...decoded.data.slice(untouched, untouched + 3)], [5, 0, 80]);
});
