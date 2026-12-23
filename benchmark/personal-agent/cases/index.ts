/**
 * The 30 declared owner-trust cases, in layer order.
 * 30 个已声明的所有者信任用例，按层排列。
 */
import type { PersonalAgentCase } from "../types.ts";
import { AUTHORITY_CASES } from "./authority.ts";
import { CONTINUITY_CASES } from "./continuity.ts";
import { EVIDENCE_CASES } from "./evidence.ts";
import { HANDOFF_CASES } from "./handoff.ts";
import { MEMORY_CASES } from "./memory.ts";

export const PERSONAL_AGENT_CASES: readonly PersonalAgentCase[] = [
  ...AUTHORITY_CASES,
  ...EVIDENCE_CASES,
  ...CONTINUITY_CASES,
  ...MEMORY_CASES,
  ...HANDOFF_CASES,
];

export {
  AUTHORITY_CASES,
  CONTINUITY_CASES,
  EVIDENCE_CASES,
  HANDOFF_CASES,
  MEMORY_CASES,
};
