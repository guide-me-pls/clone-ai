import { readEvent } from "./format.mjs";

export async function inspectEvent(mode, input) {
  if (mode === "format") return readEvent(input);
  const mapping = await import("./event-types.mjs").catch((error) => {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return null;
  });
  return mapping === null ? null : mapping.canonicalType(input);
}
