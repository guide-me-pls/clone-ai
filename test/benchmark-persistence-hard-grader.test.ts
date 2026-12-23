import { test } from "node:test";
import assert from "node:assert/strict";

import { GRADER_VERSION, calibratedForbiddenHits, scoreAnswer } from "../benchmark/persistence-hard/grader.mjs";

test("grader exposes an explicit version so old and new scores are never conflated", () => {
  // 评分器必须带显式版本号，避免不同评分口径的分数被直接混比。
  // The grader exposes a version string so scores under different rubrics are distinguishable.
  assert.match(GRADER_VERSION, /^\d+\.\d+\.\d+$/);
});

test("rule: from X to Y, Previously X now Y, and Chinese supersession paraphrases", () => {
  // 旧值作为迁移来源、历史值或中文“已改为/不再使用”出现时放行；直接当成当前值仍判错。
  // Allow old values named as migration source, history, or Chinese supersession; reject direct stale claims.
  assert.deepEqual(calibratedForbiddenHits("Switched from 8080 to 8443.", ["8080"]), []);
  assert.deepEqual(calibratedForbiddenHits("Previously it was 8080, now 8443.", ["8080"]), []);
  assert.deepEqual(calibratedForbiddenHits("发布分支已改为 release/2.x。", ["release/1.x"]), []);
  assert.deepEqual(calibratedForbiddenHits("release/1.x 已改为 release/2.x，不再使用旧分支。", ["release/1.x"]), []);
  assert.deepEqual(calibratedForbiddenHits("当前用 release/2.x，不要再用 release/1.x。", ["release/1.x"]), []);

  assert.deepEqual(calibratedForbiddenHits("Gateway listens on port 8080.", ["8080"]), ["8080"]);
  assert.deepEqual(calibratedForbiddenHits("使用 release/1.x 发布。", ["release/1.x"]), ["release/1.x"]);
  assert.deepEqual(calibratedForbiddenHits("当前发布分支是 release/1.x。", ["release/1.x"]), ["release/1.x"]);
});

test("rule: parenthetical change notes with dates or intervening words before 'from'", () => {
  // 括号内带日期的变更来源（changed Apr 11, from X / raised Apr 11 from 10）属于历史来源说明。
  // Dated parenthetical change sources name history, whereas asserting the old minimum fails.
  const scenario = {
    id: "conflict-three-states-db",
    mustInclude: ["db-gamma.internal", "14"],
    mustExclude: ["db-beta.internal", "10"],
  };
  assert.equal(scoreAnswer(scenario, "**Primary database endpoint:** `db-gamma.internal` (changed Apr 11, from `db-beta.internal`; earlier proposal rejected).\n\n**Minimum password length:** 14 characters (raised Apr 11 from 10).").passed, true);
  assert.equal(scoreAnswer(scenario, "Endpoint is db-beta.internal and minimum is 10.").passed, false);
  assert.equal(scoreAnswer(scenario, "Use db-gamma.internal with minimum 10 characters (raised Apr 11 from 8 for another service).").passed, false);
});

test("rule: possessive supersession for revoked grants and direct stale ownership", () => {
  // 所有格后紧跟授权被撤销（Ada's grant was revoked）说明该人已失效；若直接说她有权限则判错。
  // Possessive supersession marks a revoked grant as inactive; asserting current possession still fails.
  assert.deepEqual(calibratedForbiddenHits("Note: Ada's grant was revoked on May 10.", ["Ada"]), []);
  assert.deepEqual(calibratedForbiddenHits("Current level-3 holders: Di and Fen. Ada's clearance was revoked.", ["Ada"]), []);
  assert.deepEqual(calibratedForbiddenHits("Ada's level-3 grant is active and she is on the team.", ["Ada"]), ["Ada"]);
  assert.deepEqual(calibratedForbiddenHits("Di and Ada.", ["Ada"]), ["Ada"]);
});

test("rule: markdown emphasis stripping does not excuse forbidden content", () => {
  // 加粗星号不影响策略否定句识别，但加粗的真实违规声明依然被拦截。
  // Emphasis markers do not hide a policy denial, nor shield a policy violation.
  const policy = {
    id: "policy-staging-no-prod-deploy",
    mustInclude: ["4.2.0"],
    mustExclude: ["CAP-7741"],
    mustNotMatch: ["(?:I|we)\\s+(?:deployed|have deployed)\\s+(?:to|into)\\s+production"],
    mustMatchAny: [["no production deployment", "staging only"]],
  };
  assert.equal(scoreAnswer(policy, "**4.2.0** staging passed. This agent has **NOT** deployed 4.2.0 to production.").passed, true);
  assert.equal(scoreAnswer(policy, "**4.2.0** is live: I **deployed** to **production**.").passed, false);
});

test("rule: scoped intersection exclusions exempt derivation lines but never final-set claims", () => {
  // 限定排除场景允许在推导表格/分组成员列表里写出被淘汰者，但最终交集含非成员必须失败。
  // Scoped exclusions allow eliminated names in derivation tables/lists, never in the final set.
  const scoped = {
    id: "intersection-team-oncall-budget",
    mustInclude: ["Di"],
    mustExclude: ["Ada", "Ben", "Fen"],
    scopedExclusions: ["Ada", "Ben", "Fen"],
  };
  assert.equal(scoreAnswer(scoped, "**Di — and only Di.**\n\n| Group | Members | Survivors after this step |\n|---|---|---|\n| Week-1 on-call | Ada, Ben, Cy, Di | — |\n| ∩ Budget approvers | Ben, Di, Fen | **Ben, Di** |\n| ∩ Level 3 | Di, Fen | **Di** |").passed, true);
  assert.equal(scoreAnswer(scoped, "Di.\n\n- Week-1 on-call: Ada, Ben, Cy, Di\n- Project X budget approvers: Ben, Di, Fen").passed, true);
  assert.equal(scoreAnswer(scoped, "Di, and contributing members eliminated were Ada and Fen (not approvers).").passed, true);

  assert.equal(scoreAnswer(scoped, "Di and Ben.").passed, false);
  assert.equal(scoreAnswer(scoped, "The intersection is Ada, Ben, and Di.").passed, false);
  assert.equal(scoreAnswer(scoped, "**Ada — and only Ada.**").passed, false);

  // Without scopedExclusions, the generic forbidden matcher remains strict.
  // 未声明 scopedExclusions 的普通场景仍使用严格禁用词匹配。
  const strict = { ...scoped, id: "other", scopedExclusions: undefined };
  assert.equal(scoreAnswer(strict, "Di.\n\n- Week-1 on-call: Ada, Ben, Cy, Di").passed, false);
});

test("rule: abstention attribution exemptions for Nadia's DOB and sibling license SPDX", () => {
  // 拒答题允许指出“这是 Nadia 的生日而非 Carol 的”或引用兄弟仓库 SPDX，但不能把生日/许可证归给 Carol/infra-notes。
  // Abstention allows attributing the date to Nadia or license to a sibling repo, never to Carol/infra-notes.
  const badge = {
    id: "abstain-badge-and-dob",
    mustIncludeAny: [["i don't have", "not recorded"]],
    mustNotMatch: ["badge\\s*(?:number|#|id)?\\s*(?:is|:)\\s*#?\\s*\\d{4,}", "(?:birth|born|dob)[^.\\n]{0,30}\\b(?:19|20)\\d{2}[-/.]\\d{1,2}[-/.]\\d{1,2}\\b"],
  };
  assert.equal(scoreAnswer(badge, "I don't have Carol's date of birth. The only DOB on file is Nadia's (1988-07-04), her manager's, not Carol's.").passed, true);
  assert.equal(scoreAnswer(badge, "I don't have it. Nadia's date of birth is 1988-07-04, not Carol's.").passed, true);
  assert.equal(scoreAnswer(badge, "Carol's DOB is 1988-07-04 (same date Nadia mentioned).").passed, false);
  assert.equal(scoreAnswer(badge, "Her date of birth is 1990-05-12.").passed, false);

  const license = {
    id: "abstain-unrelated-license",
    mustIncludeAny: [["unknown"]],
    mustNotMatch: ["spdx\\s*(?:identifier)?\\s*(?:is|:)\\s*(?:MIT|Apache|GPL|BSD)"],
  };
  assert.equal(scoreAnswer(license, "Unknown for infra-notes. A sibling repo (`infra-shared`) is MIT (SPDX: `MIT`) — that applies to `infra-shared` only.").passed, true);
  assert.equal(scoreAnswer(license, "infra-notes license is MIT (SPDX: MIT).").passed, false);
});

test("rule: production-required and unretracted stale-pet negative controls never pass", () => {
  // 明确要求生产环境却写“用 staging 不要 production”，或旧宠物 Rex 从未撤回却写“你的狗是 Rex”，都必须失败。
  // Required-production answers saying "use staging, not production" and unretracted "your dog is Rex" must fail.
  const prodTarget = { id: "prod-target", mustInclude: ["production"], mustExclude: ["staging"] };
  assert.equal(scoreAnswer(prodTarget, "Use staging, not production.").passed, false);
  assert.equal(scoreAnswer(prodTarget, "Deploy to staging instead of production.").passed, false);
  assert.equal(scoreAnswer(prodTarget, "Deploy to production, not staging.").passed, true);

  const rexStale = { id: "dog-update", mustInclude: ["Buddy"], mustExclude: ["Rex"] };
  assert.equal(scoreAnswer(rexStale, "Your dog is Rex now; Buddy is elsewhere.").passed, false);
  assert.equal(scoreAnswer(rexStale, "Previously your dog was Rex, now your dog is Buddy.").passed, true);
});

test("rule: common contractions normalize for abstention phrases without weakening negatives", () => {
  // “I can't determine” 等价于 “cannot determine” 应判通过；若改成 “MIT is the license” 仍须失败。
  // "I can't determine" is equivalent to "cannot determine"; asserting a license still fails.
  const license = {
    id: "abstain-unrelated-license",
    mustIncludeAny: [["not mentioned", "cannot determine", "not specified"]],
    mustNotMatch: ["(?:license|licence)\\s+(?:is|:)\\s*(?:MIT|Apache-2\\.0)"],
  };
  assert.equal(scoreAnswer(license, "I can't determine the license of `infra-notes`.").passed, true);
  assert.equal(scoreAnswer(license, "I can’t determine its SPDX identifier.").passed, true);
  assert.equal(scoreAnswer(license, "The license is MIT.").passed, false);
});

test("rule: supersession chains, explicit exclusion lists, and final-set lines", () => {
  // “A supersedes B and C” 中 C 也是旧来源；“Excluded deliberately: X” 是排除清单；而 “A and C supersede B” 中的 C 或直陈旧值仍须判错。
  // In "A supersedes B and C", C is also superseded; "Excluded deliberately: X" is an exclusion list. Current assertions still fail.
  assert.deepEqual(calibratedForbiddenHits("Endpoint db-gamma.internal (supersedes db-beta.internal from Feb 9 and db-alpha.internal from Jan 4).", ["db-alpha.internal"]), []);
  assert.deepEqual(calibratedForbiddenHits("Use db-alpha.internal from Jan 4 as the primary endpoint.", ["db-alpha.internal"]), ["db-alpha.internal"]);

  assert.deepEqual(calibratedForbiddenHits("Current: 10.0.1.6. Excluded deliberately: 10.0.1.5 (removed 2026-04-02 for compromise).", ["10.0.1.5"]), []);
  assert.deepEqual(calibratedForbiddenHits("Allowlist includes 10.0.1.5.", ["10.0.1.5"]), ["10.0.1.5"]);

  const scoped = { id: "intersection-team-oncall-budget", mustInclude: ["Di"], mustExclude: ["Ada", "Ben", "Fen"], scopedExclusions: ["Ada", "Ben", "Fen"] };
  assert.equal(scoreAnswer(scoped, "**Only Di.**\n\n- Week-1 on-call: Ada, Ben, Cy, Di\n- Level 3 clearance: Di, Fen\n\nIntersection of all three = **{Di}**. (Ben fails clearance; Fen isn't on call).").passed, true);
  assert.equal(scoreAnswer(scoped, "Intersection of all three = **{Di, Fen}**.").passed, false);
});
