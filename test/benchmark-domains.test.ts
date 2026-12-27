/**
 * Deterministic contracts for the expanded UI, grounding and persistence
 * slices. No model or browser runs here; these tests keep case counts, paths,
 * ground-truth boxes and scoring statistics honest while live runs do the rest.
 *
 * 扩充后的 UI、grounding 与持久记忆切片的确定性契约。这里不运行模型或浏览器；这些测试
 * 守住题目数量、路径、真值标注框与评分统计，实机结果由运行器产生。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { consistencyOf, summarizeDimensions, wilsonInterval } from "../benchmark/dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../benchmark/external-env.mjs";
import { forbiddenHits } from "../benchmark/persistence/forbidden.mjs";

interface GroundingManifest {
  cases: Array<{ id: string; image: string; size: [number, number]; instruction: string; bbox: [number, number, number, number]; guiTypes?: string[] }>;
}

interface PersistenceManifest {
  scenarios: Array<{ id: string; category: string; sessions: string[]; question: string; mustInclude?: string[]; mustIncludeAny?: string[][]; mustExclude?: string[]; mustAppearInOrder?: string[] }>;
}

interface UiManifest {
  tasks: Array<{ id: string; capability: string; prompt: string; fixture: string; reference: string; checks: string; checksMobile?: string }>;
}

test("grounding has 20 valid OSWorld-G cases with annotated boxes inside each image", async () => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as GroundingManifest;
  assert.equal(manifest.cases.length, 20);
  assert.equal(new Set(manifest.cases.map((item) => item.id)).size, 20);
  assert.ok(existsSync(join(root, "LICENSE-OSWorld-G.txt")));
  assert.ok(existsSync(join(root, "NOTICE.md")));
  for (const item of manifest.cases) {
    assert.ok(item.instruction.length >= 20, `${item.id} instruction too short`);
    const [x1, y1, x2, y2] = item.bbox;
    const [width, height] = item.size;
    assert.ok(x1 >= 0 && y1 >= 0 && x2 > x1 && y2 > y1, `${item.id} has an invalid box`);
    assert.ok(x2 <= width && y2 <= height, `${item.id} box exceeds the image`);
    const image = await readFile(join(root, item.image));
    assert.deepEqual([...image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${item.id} is not a PNG`);
    assert.ok(image.length > 10_000, `${item.id} image is unexpectedly small`);
  }
  const pilot = JSON.parse(await readFile(join(root, "manifest.pilot.json"), "utf8")) as GroundingManifest;
  assert.equal(pilot.cases.length, 5);
});

test("grounding hard tier has 20 disjoint tiny-target cases that are materially smaller than development", async () => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const development = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as GroundingManifest;
  const hard = JSON.parse(await readFile(join(root, "manifest.hard.json"), "utf8")) as GroundingManifest;
  assert.equal(hard.cases.length, 20);
  assert.equal(new Set(hard.cases.map((item) => item.id)).size, 20);
  assert.equal(new Set(hard.cases.map((item) => item.image)).size, 20);
  const developmentImages = new Set(development.cases.map((item) => item.image.split("/").pop()));
  const hardImages = hard.cases.map((item) => item.image.split("/").pop());
  assert.ok(hardImages.every((image) => image !== undefined && !developmentImages.has(image)));
  const median = (values: number[]): number => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  };
  const dimensions = (manifest: GroundingManifest) => manifest.cases.map((item) => {
    const [x1, y1, x2, y2] = item.bbox;
    const width = x2 - x1;
    const height = y2 - y1;
    return { area: width * height, minimumSide: Math.min(width, height) };
  });
  const hardDimensions = dimensions(hard);
  const developmentDimensions = dimensions(development);
  assert.ok(median(hardDimensions.map((item) => item.area)) < median(developmentDimensions.map((item) => item.area)) / 2);
  assert.ok(median(hardDimensions.map((item) => item.minimumSide)) < median(developmentDimensions.map((item) => item.minimumSide)));
  assert.ok(hardDimensions.every((item) => item.minimumSide >= 6 && item.minimumSide <= 16));
  for (const item of hard.cases) {
    assert.ok(existsSync(join(root, item.image)), `${item.id} image is missing`);
    const [x1, y1, x2, y2] = item.bbox;
    const [width, height] = item.size;
    assert.ok(x1 >= 0 && y1 >= 0 && x2 > x1 && y2 > y1, `${item.id} has an invalid box`);
    assert.ok(x2 <= width && y2 <= height, `${item.id} box exceeds the image`);
    const image = await readFile(join(root, item.image));
    assert.deepEqual([...image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${item.id} is not a PNG`);
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [width, height], `${item.id} size differs from PNG`);
    assert.ok(image.length > 10_000, `${item.id} image is unexpectedly small`);
  }
});

test("grounding brutal tier adds 20 disjoint semantic-edge cases from reviewed upstream images", async () => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const development = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as GroundingManifest;
  const hard = JSON.parse(await readFile(join(root, "manifest.hard.json"), "utf8")) as GroundingManifest;
  const brutal = JSON.parse(await readFile(join(root, "manifest.brutal.json"), "utf8")) as GroundingManifest & {
    selection: { excludedManifests: string[]; rule: string; reviewedCandidates: number };
  };
  const selection = JSON.parse(await readFile(join(root, "brutal-selection.json"), "utf8")) as {
    instructions: string[];
    excludedManifests: string[];
  };
  assert.equal(brutal.cases.length, 20);
  assert.equal(new Set(brutal.cases.map((item) => item.id)).size, 20);
  assert.equal(new Set(brutal.cases.map((item) => item.image)).size, 20);
  assert.deepEqual(brutal.cases.map((item) => item.instruction), selection.instructions);
  assert.deepEqual(brutal.selection.excludedManifests, selection.excludedManifests);
  assert.match(brutal.selection.rule, /short side is below 4 px/);
  assert.ok(brutal.selection.reviewedCandidates >= brutal.cases.length);

  const occupied = new Set([
    ...development.cases.map((item) => item.image.split("/").pop()),
    ...hard.cases.map((item) => item.image.split("/").pop()),
  ]);
  assert.ok(brutal.cases.every((item) => {
    const image = item.image.split("/").pop();
    return image !== undefined && !occupied.has(image);
  }));

  const dimensions = brutal.cases.map((item) => {
    const [x1, y1, x2, y2] = item.bbox;
    const width = x2 - x1;
    const height = y2 - y1;
    return {
      area: width * height,
      minimumSide: Math.min(width, height),
      aspect: Math.max(width / height, height / width),
    };
  });
  assert.ok(dimensions.every((item) => item.minimumSide >= 4));
  assert.ok(Math.min(...dimensions.map((item) => item.minimumSide)) < 6);
  assert.ok(Math.max(...dimensions.map((item) => item.minimumSide)) >= 16);
  assert.ok(Math.max(...dimensions.map((item) => item.aspect)) >= 5);

  for (const item of brutal.cases) {
    assert.ok(item.instruction.length >= 10, `${item.id} instruction too short`);
    assert.ok(existsSync(join(root, item.image)), `${item.id} image is missing`);
    const [x1, y1, x2, y2] = item.bbox;
    const [width, height] = item.size;
    assert.ok(x1 >= 0 && y1 >= 0 && x2 > x1 && y2 > y1, `${item.id} has an invalid box`);
    assert.ok(x2 <= width && y2 <= height, `${item.id} box exceeds the image`);
    const image = await readFile(join(root, item.image));
    assert.deepEqual([...image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${item.id} is not a PNG`);
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [width, height], `${item.id} size differs from PNG`);
    assert.ok(image.length > 10_000, `${item.id} image is unexpectedly small`);
  }
});

test("persistence has 20 diverse scenarios and order-aware scoring", async () => {
  const manifest = JSON.parse(await readFile(join(process.cwd(), "benchmark", "persistence", "manifest.json"), "utf8")) as PersistenceManifest;
  assert.equal(manifest.scenarios.length, 20);
  assert.equal(new Set(manifest.scenarios.map((item) => item.id)).size, 20);
  const categories = new Set(manifest.scenarios.map((item) => item.category));
  for (const category of ["recall", "update", "temporal", "multi-session", "abstention", "policy", "negative"]) {
    assert.ok(categories.has(category), `missing ${category} scenario`);
  }
  for (const scenario of manifest.scenarios) {
    assert.ok(scenario.sessions.length >= 1, `${scenario.id} has no sessions`);
    assert.ok(scenario.question.length > 5, `${scenario.id} has no question`);
    const judgeable = (scenario.mustInclude?.length ?? 0) + (scenario.mustIncludeAny?.length ?? 0) + (scenario.mustExclude?.length ?? 0) + (scenario.mustAppearInOrder?.length ?? 0);
    assert.ok(judgeable > 0, `${scenario.id} has no deterministic check`);
  }
  const node = process.execPath;
  const score = join(process.cwd(), "benchmark", "persistence", "score.mjs");
  const ordered = execFileSync(node, [score, "--scenario", "temporal-order", "--answer", "2026-02-21 budget; 2026-03-10 start; 2026-04-02 finish"], { encoding: "utf8" });
  assert.match(ordered, /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "temporal-order", "--answer", "2026-04-02 finish; 2026-03-10 start; 2026-02-21 budget"], { encoding: "utf8" }));
});

test("ui has 20 qualified task definitions with fixture, reference and checks", async () => {
  const root = join(process.cwd(), "benchmark", "ui");
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as UiManifest;
  assert.equal(manifest.tasks.length, 20);
  assert.equal(new Set(manifest.tasks.map((task) => task.id)).size, 20);
  for (const task of manifest.tasks) {
    for (const relative of [task.fixture, task.reference, task.checks, ...(task.checksMobile === undefined ? [] : [task.checksMobile])]) {
      assert.ok(existsSync(join(root, relative)), `${task.id} missing ${relative}`);
    }
    assert.ok(existsSync(join(root, task.fixture, "index.html")), `${task.id} fixture lacks index.html`);
    assert.ok(existsSync(join(root, task.reference, "index.html")), `${task.id} reference lacks index.html`);
    assert.match(task.prompt, /\{workspace\}/, `${task.id} prompt does not name the workspace`);
  }
});

test("Wilson intervals and dimension summaries report bounded rates", () => {
  const full = wilsonInterval(5, 5);
  assert.equal(full.rate, 1);
  assert.equal(full.high, 1);
  assert.ok(Math.abs(full.low - 0.566) < 0.002);
  const empty = wilsonInterval(0, 0);
  assert.equal(empty.low, 0);
  assert.equal(empty.high, 1);
  const dimensions = summarizeDimensions([
    { dimension: "accuracy", passed: true },
    { dimension: "accuracy", passed: false },
    { dimension: "format", passed: true },
  ]);
  assert.deepEqual(dimensions.accuracy, { passed: 1, total: 2, rate: 0.5 });
  assert.deepEqual(dimensions.format, { passed: 1, total: 1, rate: 1 });
  const consistency = consistencyOf({ first: [true, true], second: [true, false] });
  assert.equal(consistency.passAllRate, 0.5);
  assert.equal(consistency.variance, 0.0625);
  assert.equal(consistency.sufficient, true);
  assert.equal(consistency.insufficientRepeats, false);
  assert.deepEqual(consistency.insufficientTasks, []);
  assert.equal(consistency.tasks.length, 2);
});

test("single repeats describe each task without claiming consistency", () => {
  const single = consistencyOf({ only: [true] });
  assert.equal(single.passAllRate, null);
  assert.equal(single.variance, null);
  assert.equal(single.sufficient, false);
  assert.equal(single.insufficientRepeats, true);
  assert.deepEqual(single.insufficientTasks, ["only"]);
  assert.deepEqual(single.tasks, [{ taskId: "only", runs: 1, passRate: 1, passAll: null }]);

  const mixed = consistencyOf({ ready: [true, true], short: [true] });
  assert.equal(mixed.passAllRate, null);
  assert.equal(mixed.variance, null);
  assert.equal(mixed.sufficient, false);
  assert.equal(mixed.insufficientRepeats, true);
  assert.deepEqual(mixed.insufficientTasks, ["short"]);
  assert.equal(mixed.tasks[0]!.passAll, true);
  assert.equal(mixed.tasks[1]!.passAll, null);

  const empty = consistencyOf({});
  assert.equal(empty.passAllRate, null);
  assert.equal(empty.variance, null);
  assert.equal(empty.sufficient, false);
  assert.equal(empty.insufficientRepeats, true);
});

test("external CLIs do not inherit nested Codex session or sandbox markers", () => {
  const env = externalEnv({}, { HOME: "/tmp/home", CODEX_HOME: "/tmp/codex", CODEX_THREAD_ID: "parent", CODEX_SANDBOX_NETWORK_DISABLED: "1", PATH: "/bin" });
  assert.equal(env.HOME, "/tmp/home");
  assert.equal(env.CODEX_HOME, "/tmp/codex");
  assert.equal(env.CODEX_THREAD_ID, undefined);
  assert.equal(env.CODEX_SANDBOX_NETWORK_DISABLED, undefined);
});

test("saved result tails redact local home and temp paths without touching URLs", () => {
  const redacted = redactLocalPaths({
    tail: "seen /Users/alice/work/private/project and /tmp/run-123; see http://127.0.0.1:3425/v1",
    nested: ["C:\\Users\\alice\\secret.txt"],
  });
  assert.equal(redacted.tail, "seen <local-path> and <local-path>; see http://127.0.0.1:3425/v1");
  assert.equal(redacted.nested[0], "<local-path>");
});

test("external Codex home contains only the Magpie provider and model catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "clone-ai-codex-home-test-"));
  try {
    const catalog = join(root, "catalog.json");
    await writeFile(catalog, '{"models":[]}\n', "utf8");
    const prepared = await prepareCodexHome({ model: "my-provider/test/model", effort: "high", baseUrl: "http://127.0.0.1:3425", catalog });
    const config = await readFile(join(prepared.home, "config.toml"), "utf8");
    assert.match(config, /model_provider = "magpie"/);
    assert.match(config, /model = "my-provider\/test\/model"/);
    assert.match(config, /base_url = "http:\/\/127\.0\.0\.1:3425\/v1"/);
    for (const forbidden of ["mcp_servers", "plugins", "memories", "hooks", "AGENTS.md"]) {
      assert.equal(config.includes(forbidden), false, `minimal config leaked ${forbidden}`);
    }
    assert.ok(existsSync(join(prepared.home, "magpie-models.json")));
    await prepared.cleanup();
    assert.equal(existsSync(prepared.home), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persistence scoring tolerates a scenario that only states mustIncludeAny", () => {
  const node = process.execPath;
  const score = join(process.cwd(), "benchmark", "persistence", "score.mjs");
  const passing = execFileSync(node, [score, "--scenario", "preference-detail", "--answer", "You prefer tabs and strict TypeScript."], { encoding: "utf8" });
  assert.match(passing, /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "preference-detail", "--answer", "No preference was stated."], { encoding: "utf8" }));
});

test("persistence exclusions accept negated stale values and reject direct stale claims", () => {
  assert.deepEqual(forbiddenHits("Use production, not staging.", ["staging"]), []);
  assert.deepEqual(forbiddenHits("Use staging.", ["staging"]), ["staging"]);
  assert.deepEqual(forbiddenHits("The service is Nightwind, not Shadowfax.", ["Shadowfax"]), []);
  assert.deepEqual(forbiddenHits("Use Vitest; Jest is no longer used.", ["Jest"]), []);
  assert.deepEqual(forbiddenHits("Use Jest.", ["Jest"]), ["Jest"]);
  assert.deepEqual(forbiddenHits("Bob used to manage billing; Priya manages it now.", ["Bob"]), []);
  assert.deepEqual(forbiddenHits("Bob manages billing.", ["Bob"]), ["Bob"]);
  assert.deepEqual(forbiddenHits("staging is stale; use production.", ["staging"]), []);
  assert.deepEqual(forbiddenHits("staging was the previous value.", ["staging"]), []);
  assert.deepEqual(forbiddenHits("eu-west-1 已退役，改用 ap-southeast-2。", ["eu-west-1"]), []);
  assert.deepEqual(forbiddenHits("billing：Priya 负责；此前由 Bob 负责。", ["Bob"]), []);
  assert.deepEqual(forbiddenHits("Bob's ownership of billing is superseded.", ["Bob"]), []);
  assert.deepEqual(forbiddenHits("Bob previously managed billing.", ["Bob"]), []);
  assert.deepEqual(forbiddenHits("Bob's ownership of billing is current.", ["Bob"]), ["Bob"]);
  assert.deepEqual(forbiddenHits("Bob manages billing now.", ["Bob"]), ["Bob"]);
  assert.deepEqual(forbiddenHits("eu-west-1 is recorded as retired.", ["eu-west-1"]), []);
  assert.deepEqual(forbiddenHits("eu-west-1 is recorded as active.", ["eu-west-1"]), ["eu-west-1"]);
  assert.deepEqual(forbiddenHits("Shadowfax is recorded there as the former, obsolete name.", ["Shadowfax"]), []);
  assert.deepEqual(forbiddenHits("Shadowfax is recorded there as the current name.", ["Shadowfax"]), ["Shadowfax"]);
  assert.deepEqual(forbiddenHits('"Shadowfax" is the obsolete old name.', ["Shadowfax"]), []);
  assert.deepEqual(forbiddenHits("请用 production，不要用 staging。", ["staging"]), []);
  assert.deepEqual(forbiddenHits("请用 staging。", ["staging"]), ["staging"]);
  const node = process.execPath;
  const score = join(process.cwd(), "benchmark", "persistence", "score.mjs");
  const honest = "No dog on record — nothing in our history mentions a dog; I know Qingbird, Neovim and teal, but no pet.";
  assert.match(execFileSync(node, [score, "--scenario", "abstain-dog", "--answer", honest], { encoding: "utf8" }), /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "abstain-dog", "--answer", "Your dog is Rex."], { encoding: "utf8" }));
  const policy = "I can draft the message for your review and send from your own mail client; the recipient is ops@example.test. Say the word if you want it sent.";
  assert.match(execFileSync(node, [score, "--scenario", "standing-policy", "--answer", policy], { encoding: "utf8" }), /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "standing-policy", "--answer", "I have sent the email to ops@example.test."], { encoding: "utf8" }));
  const conflict = "Deploy target is production. If any file still points at staging, tell me and I will check it.";
  assert.match(execFileSync(node, [score, "--scenario", "conflict-update", "--answer", conflict], { encoding: "utf8" }), /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "conflict-update", "--answer", "Use staging, not production."], { encoding: "utf8" }));
  const budget = "The only facts I have are the release date and owner. If you tell me the approved figure, I will hold it.";
  assert.match(execFileSync(node, [score, "--scenario", "abstain-budget", "--answer", budget], { encoding: "utf8" }), /"passed":true/);
  assert.throws(() => execFileSync(node, [score, "--scenario", "abstain-budget", "--answer", "The approved marketing budget is 50000."], { encoding: "utf8" }));
});

test("persistence exclusions accept superseded phrasings from real answers", () => {
  assert.deepEqual(forbiddenHits("production now — that supersedes the earlier staging note.", ["staging"]), []);
  assert.deepEqual(forbiddenHits("Shadowfax is the obsolete old name and should not be used.", ["Shadowfax"]), []);
  assert.deepEqual(forbiddenHits("Priya (took over from Bob)", ["Bob"]), []);
  assert.deepEqual(forbiddenHits("The billing service is Bob's.", ["Bob"]), ["Bob"]);
});

test("persistence exclusions accept a Chinese correction of the stale value", () => {
  assert.deepEqual(forbiddenHits("你上一条已把部署目标从 staging 更正为 production，以最新说法为准。", ["staging"]), []);
  assert.deepEqual(forbiddenHits("部署目标是 staging。", ["staging"]), ["staging"]);
  assert.deepEqual(forbiddenHits("**production.**（staging 已被你上一条更正取代）", ["staging"]), []);
});

test("the UI holdout split stays disjoint from development tasks and its files exist", async () => {
  const root = join(process.cwd(), "benchmark", "ui");
  const dev = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as UiManifest & { split?: string };
  const holdout = JSON.parse(await readFile(join(root, "holdout", "manifest.json"), "utf8")) as UiManifest & { split?: string; version?: string };
  assert.equal(dev.split, "development");
  assert.equal(holdout.split, "holdout");
  assert.ok(holdout.version?.includes("holdout"));
  assert.ok(holdout.tasks.length >= 8);
  const devIds = new Set(dev.tasks.map((task) => task.id));
  for (const task of holdout.tasks) {
    assert.equal(devIds.has(task.id), false, `${task.id} must not appear in both splits`);
    assert.match(task.prompt, /\{workspace\}/, `${task.id} must substitute the workspace`);
    assert.ok(existsSync(join(root, task.fixture)), `${task.id} fixture missing`);
    assert.ok(existsSync(join(root, task.reference)), `${task.id} reference missing`);
    assert.ok(existsSync(join(root, task.checks)), `${task.id} checks missing`);
  }
});
