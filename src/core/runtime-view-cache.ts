/**
 * One incrementally refreshed read model over a JournalStore.
 *
 * The companion HTTP server reads journal-derived state on every poll: the UI
 * refreshes about a dozen endpoints every three seconds and the macOS app
 * probes `/api/health` every five seconds. Opening a fresh store and replaying
 * the whole journal for each of those requests allocates thousands of parsed
 * payloads per poll, which grows the process heap into the hundreds of
 * megabytes. This cache keeps the last event list and projection, asks the
 * store only for events after the last sequence, returns the same view object
 * when nothing changed, and folds new events into the existing projection.
 *
 * Freshness across processes is preserved because `listSince` still queries
 * the store; only the unchanged prefix is reused.
 *
 * 对 JournalStore 的一份增量刷新读模型。
 *
 * Companion HTTP 服务每次轮询都读取 journal 派生状态：UI 每 3 秒刷新十几个接口，macOS
 * App 每 5 秒探活 `/api/health`。每个请求新开 Store 并重放整本 journal，会为每次轮询
 * 分配数千个解析后的 payload，把进程堆推到数百 MB。本缓存保留上一次的事件列表与投影，
 * 只向 Store 询问上次序号之后的事件；无变化时返回同一个视图对象，有新事件时把增量并入
 * 已有投影。跨进程新鲜度仍由 `listSince` 查库保证，只复用没有变化的前缀。
 */
import type { JournalEvent, Run, Task } from "./contracts.ts";
import type { JournalStore } from "./journal.ts";
import { reduceEvent, replay, type RuntimeProjection } from "./run-state.ts";

export interface RuntimeView {
  /** Journal events in sequence order, shared across callers and never mutated. 按序号排列、跨调用共享且不得修改的 journal 事件。 */
  readonly events: readonly JournalEvent[];
  readonly state: RuntimeProjection;
  readonly tasks: Record<string, Task>;
  readonly runs: Run[];
}

export class RuntimeViewCache {
  readonly #journal: JournalStore;
  #view: RuntimeView | undefined;
  #sequence = 0;
  #inflight: Promise<RuntimeView> | undefined;
  #rebuilds = 0;

  constructor(journal: JournalStore) {
    this.#journal = journal;
  }

  /** Number of times the view was built or extended; diagnostics and tests. 视图构建或扩展的次数；用于诊断与测试。 */
  get rebuilds(): number {
    return this.#rebuilds;
  }

  /** The last view without touching the store, or undefined before the first read. 不查 Store 的最近视图；首次读取前为 undefined。 */
  get current(): RuntimeView | undefined {
    return this.#view;
  }

  /**
   * Return the current view, folding in events appended since the last call.
   * Concurrent callers share one refresh so a burst of polls does not trigger
   * a burst of identical queries.
   *
   * 返回当前视图并并入上次调用之后追加的事件。并发调用共享同一次刷新，避免一组并发轮询
   * 触发一组相同的查询。
   */
  async get(): Promise<RuntimeView> {
    if (this.#inflight !== undefined) return this.#inflight;
    const load = this.#load();
    this.#inflight = load;
    try {
      return await load;
    } finally {
      if (this.#inflight === load) this.#inflight = undefined;
    }
  }

  async #load(): Promise<RuntimeView> {
    const previous = this.#view;
    if (previous === undefined) {
      return this.#adopt(await this.#journal.list(), previous);
    }
    if (this.#journal.listSince !== undefined) {
      const delta = (await this.#journal.listSince(this.#sequence))
        .filter((event) => event.sequence > this.#sequence);
      if (delta.length === 0) return previous;
      return this.#adopt([...previous.events, ...delta], previous, delta);
    }
    // A store without listSince (JSONL) cannot ask for a tail; re-read and
    // compare the tip so unchanged polls still avoid the replay.
    // 没有 listSince 的 Store（JSONL）无法只读尾部；重读后比较末尾序号，无变化时仍跳过重放。
    const events = await this.#journal.list();
    const tip = events.length === 0 ? 0 : events[events.length - 1]!.sequence;
    if (tip === this.#sequence) return previous;
    return this.#adopt(events, previous);
  }

  #adopt(events: readonly JournalEvent[], previous: RuntimeView | undefined, delta?: readonly JournalEvent[]): RuntimeView {
    const state = previous !== undefined && delta !== undefined
      ? delta.reduce(reduceEvent, previous.state)
      : replay(events as JournalEvent[]);
    const runs = Object.values(state.runs).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    const sequence = events.length === 0 ? 0 : events[events.length - 1]!.sequence;
    const view: RuntimeView = { events, state, tasks: state.tasks, runs };
    this.#sequence = sequence;
    this.#rebuilds += 1;
    this.#view = view;
    return view;
  }
}
