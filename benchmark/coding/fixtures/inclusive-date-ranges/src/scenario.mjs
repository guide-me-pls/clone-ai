import { coalesceDays } from "./ranges.mjs";

export function inspectRanges(input) {
  return { combined: coalesceDays(input), input };
}
