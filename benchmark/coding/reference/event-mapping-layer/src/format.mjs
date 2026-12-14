import { canonicalType } from "./event-types.mjs";

export function readEvent(row) {
  return { id: row.id, type: canonicalType(row.type) };
}
