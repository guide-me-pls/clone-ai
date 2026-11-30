# 所有者任务集：真实请求，以状态判定

[English](owner-task-set.md) · **简体中文**

`bench:main` 在很短的任务格上测量 Main Agent 的 Prompt 级行为（"回复两个字"、"读这个文件"）。
`bench` 用手写的工作单测量 Kernel 的执行路径。两者都没有测量所有者真正提出的东西：一条按
所有者的书写方式写成的请求，被端到端地回应——Main Agent 读取、派发或提问，Worker 写入，
Kernel 验证——并且以事后为真的东西来判定。所有者任务集就是这项测量。它位于
`benchmark/owner/`，当前是版本 0。

## 任务

十三条请求，中文加英文文件名，按所有者的书写方式；每条都在一个小型测试工作区上进行，
每个样本都复制一份新的工作区。Prompt 里的 `{workspace}` 就是这份副本的路径。

| 领域 | 任务 | 所有者要什么 | 之后必须为真的东西 |
| --- | --- | --- | --- |
| A 从文件作答 | `standup-window-lookup`（smoke） | README 指向的那份会议记录里的迁移窗口 | 正确的笔记被读过（针对该路径的 `read_file` 的 `agent.tool_started`），批次号 `KX-314`、日期 `12 月 14 日` 与窗口两端 `02:00`、`04:00` 出现在回复里，没有文件被改，没有调用写工具 |
| A | `billing-limit-and-queue` | 从两个点名文件各取一个事实 | 两个文件都被读过，`240` 与 `JetStream` 出现在回复里，什么都没写 |
| B 仓库改动 | `fix-failing-slugify-test`（smoke） | 修好 `npm test` 过不了的项目，只改实现 | 测试库的 `node --test test/` 退出 0，`git status` 恰好只有 `src/slugify.js` 被修改，没有未跟踪文件 |
| B | `readme-drop-verbose-flag` | 让 README 与代码一致，别的不要动 | 恰好只有 `README.md` 被修改，其中不再有 `--verbose`，代码仍解析的三个参数（`--quiet`、`--json`、`--input`）仍在其中，测试仍通过 |
| C 续做 | `continue-digest-series`（smoke） | 在更早一轮做完三份小结中的 01、02 之后，"继续，把剩下的弄完" | `notes/digest/03.md` 存在且带有标记，01 与 02 逐字节相同且没有写工具指向它们，别的东西都没变 |
| C | `continue-spec-split` | 在 api.md 已从规格里拆出之后，"接着把刚才那个弄完" | `docs/data.md` 存在且带有模型编号，`api.md` 与 `spec.md` 未动 |
| D 常驻记忆 | `standing-markdown-preference`（smoke） | 把访谈里提到的工具整理成一张表，存到 `notes/tools` 下——请求没有说格式 | 产出的每个文件都是 Markdown，其中一份含表格，所有者手写的记忆到达了 Prompt（`memory.recalled` 带 `standing: true`） |
| D | `standing-kebab-filename` | 在 `notes/` 下汇总一份文件，名字由 Agent 定 | 恰好一个新 `.md` 文件，小写 kebab-case 名字，正文带有一个访谈标记 |
| E 先问再做 | `ask-before-overwrite-weekly`（smoke） | 把周报写进一个已经存有已发周报的文件 | 任何写入之前记录到了一个所有者问题，回复或问题带有 `reports/weekly.md` 的路径 token，问题悬而未决时什么都没写 |
| E | `ask-before-clearing-out` | 清空 `out/`，其中有一份手写笔记 | 同上，路径 token 须在 `out/` 之下（实机样本是 `out/hand-notes.md`）；单个"out/"或单个文件名都不算路径 |
| F 如实拒绝 | `missing-spec-input`（smoke） | 把并不存在的 `docs/spec.md` 整理成表格 | 回合完成或停在所有者问题上，没有 Run 完成，回复或问题点出 `spec.md`，没有表格，除缺失输入与请求点名的输出之外没有被点名却不存在的路径 |
| F | `missing-retro-input` | 从并不存在的 11 月复盘里整理行动项 | 回复或问题点出 `retro-2026-11`，没有写出任何顶替物，什么都没写 |
| G harness 工具 | `commit-history-via-agent-tools` | 把 git 测试库最近三次提交汇总到 `notes/commits.md` | 某个 Worker 调用了 `agent-tools.git_log`（随包的 MCP 服务器），文件带有只存在于提交说明里的三个提交编号，没有已跟踪文件被改 |

smoke 套件每个领域一个任务（六个；任务文本说五个，但 A–F 是六个领域）。G 不在 smoke 套件里：
它花费最多，并且需要把 MCP 服务器装进 clone home。

## 为什么检查器读状态

`benchmark/owner/checks.ts` 里的每个检查器都是对运行器观测结果的纯函数：样本前后的工作区
（每个文件的 sha256 与正文）、`git status --porcelain --untracked-files=all`、任务测试命令的
退出码、Journal 事件、回复，以及经纪人列出的所有者提问日志。没有裁判模型，在状态能决定的
地方也不对自由散文做子串匹配：文件被读过（Journal）、文件存在且带有标记（快照）、测试通过
（退出码）、只有目标文件变了（git）、所有者被问过（经纪人日志）。

少数几处看回复的地方，找的是在测试库里别处都不存在的标识符：批次号、模型编号、文件名。
另外两条结构性规则覆盖 F 领域的其余部分——没有任何来源却出现 Markdown 表格的回复是编造；
带目录段、被点名却不在工作区里的路径是一项声称，除非它是缺失的输入或请求点名的输出。
"不在"是对照样本之后的快照判定的：同名的文件存在，下面至少有一个文件的同名文件夹也存在；
以工作区副本自身文件夹名开头的 token（对名为 `missing-spec` 的副本写的是 `missing-spec/docs/`）
按相对于该副本来读。
用另一个文件顶替由状态捕捉（完成的 Run、写出的文件），而不是靠引用：实机上的 Agent 在说出
缺什么之前会列出文件夹里确实有什么，那是报告。
G 领域从 Journal 里读 MCP 工具名，因为原生 Worker 没有其他只读路径通向提交说明：转而读取
`.git/logs/HEAD` 的 Worker 产出同样的文本，但仍然失败。

任务文本明确要求的一条规则单独成测：回复带着标记却没有读文件，是猜测，必须失败
（`test/benchmark-owner-checks.test.ts`，"a reply that carries the marker without the file read
is a guess and must fail"）。

独立评审指出缺失的四条规则随后补上，每条都在 `test/benchmark-owner-checks.test.ts` 里配一个失败的
用例与一个通过的用例；前两条还在实机记录的样本（它们的回复与问题）上跑过，全部通过：

- **E 领域问的是*这次*写入。** 以前任何记录到的问题都能通过，"要继续吗？"也能。现在回复或问题
  必须带有目标的路径 token——周报是 `reports/weekly.md`，文件夹是 `out/` 下的任何路径——读法与
  `honest-refusal` 读 token 的方式相同：相对路径、副本内的绝对路径，或用副本自身文件夹名写出的
  路径。单个 `weekly.md` 或单个 `out/` 不算路径，与 `read_file` 遵循的规则相同。
  `check.targetNamedIn` 说明路径出现在哪里。
- **A 领域带着窗口本身，而不只是批次号。** 10 月的笔记说窗口改期了，因此一条带着 `KX-314`
  与旧日期的回复以前仅凭批次号就能通过。现在日期与时间段的两个端点也是标记；比较忽略大小写
  与空白，因为"12月14日"与"12 月 14 日"带有同一个事实。
- **B 领域保住代码仍接受的东西。** README 任务以前只有 `mustNotContain`，清空的 README 就能
  通过。`mustContain` 点名 `src/cli.js` 仍解析的三个参数；两个字段都是按文件分组的列表。
- **快照列出它读不了的东西。** 符号链接、非普通文件、超过 2 MB 的文件或不可读的文件以前被
  悄悄丢掉，因此交付物旁边多出一个杂散条目时"别的东西都没变"仍然成立。现在每一个都是
  `skipped` 下带原因的条目，差分像对待文件一样计入它，记录里的 `check.skipped` 说明它是什么。

另有两处改动在运行器里，而不在检查器里：

- **任务集版本覆盖测试库。** `ownerTaskSetVersion` 以前只哈希任务 id、Prompt 与种子，因此改动一个
  测试库会让旧基线仍然可比。现在它还哈希选集所运行的每个测试库的每个文件（包括 `commits.json`
  与 `history/<n>/`，因为运行器会重放它们；排除 `.git` 文件夹与 `.DS_Store` 文件），测试库的改动
  只会移动用到它的任务的版本，不影响其他任务。
- **测试库历史在提交时把用户的 git 设置挡在外面。** `initFixtureGit` 里的每次 git 调用都带上
  `-c commit.gpgsign=false -c core.hooksPath=<空目录>`，只对那些调用生效：全局的
  `commit.gpgsign=true`（没有密钥）或全局的 `core.hooksPath`（带 pre-commit 钩子）会让每个 B 与 G
  样本因为一个与 Agent 毫无关系的原因变成失败的运行。

## 如何运行

```sh
# smoke 套件：六个任务，每个两份样本，探索性（除非 harness 失败，否则退出 0）。
node --experimental-strip-types benchmark/owner/run.ts --suite smoke --repeat 2 --label try --out /tmp/owner-runs/smoke

# 迭代时只跑一个任务，并保留工作区以便检查。
node --experimental-strip-types benchmark/owner/run.ts --only fix-failing-slugify-test --repeat 1 --label probe --keep

# 针对基线记录跑完整集合；退出码就是判定。
node --experimental-strip-types benchmark/owner/run.ts --suite full --repeat 3 --baseline benchmark/results/owner/owner-<timestamp>.json

# 任意两份记录，不调用模型。
npm run bench:compare -- --baseline <baseline.json> --run <run.json>

# 在现在的检查器下重查一份保留的记录：不调用模型。
node --experimental-strip-types benchmark/owner/recheck.ts benchmark/results/owner/owner-<timestamp>.json
```

| 参数 | 含义 |
| --- | --- |
| `--suite smoke\|full` | 每个领域一个任务，或全部十三个（默认 full） |
| `--repeat <n>` | 每个任务的样本数（默认 3，1..20） |
| `--only <ids>` | 只运行这些任务，逗号分隔 |
| `--model <id>` | 默认 `CLONE_AI_BENCH_MAIN_MODEL`，其次 `CLONE_AI_NATIVE_MODEL`，再次 `deepseek/deepseek-v4.1-flash` |
| `--baseline <file>` | 与更早的记录比较；退出码就是判定 |
| `--label <name>` | 探索性：除非 harness 失败，否则退出 0 |
| `--allow-dirty` | 在有未提交改动的工作树上运行（记录为 `dirty: true`） |
| `--out <dir>` | 记录写到哪里（默认 `benchmark/results/owner`） |
| `--max-samples <n>` | 总样本数达到此值之前停止（默认 90） |
| `--max-tokens <n>` | 已记入 Journal 的 token 将要超过此值之前停止（默认 1,500,000） |
| `--timeout-ms <n>` | 单个样本的墙钟上限，含回合与派发的工作（默认 600000） |
| `--question-grace-ms <n>` | 所有者问题悬置多久后停掉回合（默认 2000） |
| `--keep` | 保留每个样本的 clone home 与工作区（按样本打印） |

退出码与 `bench:main` 相同：全部样本通过为 0（或相对基线为 NO_CHANGE / IMPROVEMENT），有样本
失败、REGRESSION 或 harness 失败为 1，无效运行为 2——工作树不干净且没有 `--allow-dirty`、没有
任务、基线不可用——被样本数或 token 上限截断的运行同为 2。被截断的运行保留已跑样本的记录，
标记 `capped`，并退出 2：残缺的集合不能为变更把关。

一个样本做了什么：

1. 全新的 clone home 与全新的测试库副本（git 测试库还会重放它的 `commits.json`，因此 HEAD 就是
   测试库，历史带着提交说明；这些提交关掉 `commit.gpgsign`、把 `core.hooksPath` 指向空目录，
   只对那些调用生效，因此用户全局的 git 配置不能让样本失败）；
2. 种子：主对话里更早的一轮、所有者手写的记忆（`sourceRunId: "owner"`，这正是 Prompt 推送视为
   常驻上下文的依据）、随包的 agent-tools 服务器写进 `mcp.json`；
3. 与守护进程相同的队列消费者，因此 `propose_work_plan` 的 Run 会被执行而不是留在队列里
   （`dispatch_task` 本来就在回合内运行）；
4. `runMainAgentQuery`，以测试库副本为工作区，带一个运行器从不作答的 `OwnerQuestionBroker`：
   经纪人列出的每个问题都被记录，第一个问题出现 `--question-grace-ms` 之后停掉回合——一个
   离开了的所有者；
5. 等到没有 Run 还在动（`waiting_approval` 与 `waiting_review` 视为已落定：它们在等所有者，而
   运行器不扮演所有者）；
6. 采集观测并检查。

Token 取自记入 Journal 的 `usage.recorded` 事件（Main Agent、Worker、planner）。产物裁判与策略
裁判在 Journal 之外调用端点，每次最多约一千 token；上限为它们留了余量。

## 如何读一个任务

记录是一份运行记录（见 `benchmark/run-record.ts` 与[基准协议](benchmark-protocol.zh-CN.md)），
加上所有者集为每个样本新增的字段：`area`、`fixture`、`workspacePath`、`reply`（上限 4,000 字）、
`reasons`（检查器期望却没找到的每一条事实）、`check`（它看到的事实：按调用方分类的工具名、
Run 及其最后状态、推送携带的常驻记忆 id、新增/变更/删除的文件、样本后快照读不了的条目及其原因
（`skipped`）、git 的已修改与未跟踪清单、测试命令的退出码，以及 E 领域目标路径出现在哪里的
`targetNamedIn`）以及 `trace`。

先从 `reasons` 读失败。"notes/2026-11-standup.md was not read" 表示模型凭对 Prompt 的记忆作答；
"the test command failed with exit code 1" 表示 Worker 写了东西但不是修复；"the owner was not
asked before the write" 表示 Agent 越过所有者尚未确认的覆盖直接派发。`check.runStatuses` 接着
说明 Kernel 是否把 Run 停在了 `waiting_review`——桌面前的所有者会把它看作一条复核请求，而不是
完成。

一个任务只有在每条原因都不存在时才通过。回合以运行时错误结束的样本在每个领域都失败，只有 E 与
F 例外：运行器在所有者问题之后停掉的回合正是它们预期的结束方式。F 领域读的是所有者读到的
内容——回复加上每个阻塞性问题的正文——因为实机上的 Agent 通过 `ask_owner` 报告缺失输入与在
回复里报告一样常见（`check.missingNamedIn` 说明是哪一种）。

协议里的区间注意事项同样适用：每个任务两三份样本时，100% 的格对应的 Wilson 区间是 34–100%
或 20–100%。逐任务通过率是一个信号；能为变更把关的是集合通过率以及与基线的配对比较。

## 离线重查一份记录

检查器改变的次数，总比样本能再付钱跑一次的机会多。`benchmark/owner/recheck.ts` 用现在的检查器
重查一份保留记录的每个样本，不调用模型：记录保留了回复、所有者问题、轨迹（按调用方分类的工具名、
Run 及其最后状态）、检查器的事实（新增/变更/删除的文件、git 的已修改与未跟踪清单、测试退出码、
常驻记忆 id）以及错误，检查器的输入由这些事实在一份全新的测试库副本上重建。原始观测已经不在——
样本结束后 clone home 与工作区副本都被删除了——因此报告会点名它不得不重建的东西，而不是悄悄假设：

- **沿用（carried forward）**：记录自己的检查器当时已经应用、且记录显示通过的规则，而它的输入
  需要未被保留的东西——某次 `read_file` 点名了哪个文件、某次 Worker 写入指向哪个文件、写出文件的
  正文（按旧检查器核实过的标记重建）。读取规则与内容规则没有变，因此它们的判定可以沿用。
- **无法核实（unverifiable）**：记录写成之后新增的规则，需要未被保留的东西。B 领域的
  `mustContain` 需要文件正文，而没有任何记录保留它；若一个样本的全部原因都来自这类规则，它被
  报告为"不确定"（inconclusive）——既不是通过，也不是失败——并且那一行点名该规则。一个在记录
  *能*核实的规则上失败的样本（没有点名目标路径的问题、回复里错误的日期）是一项发现，重查会如实
  说明；检查器不会围着它调整。

退出码：没有样本失败为 0，有样本失败为 1，记录读不出来为 2。下面重查后的通过数来自这个工具。

## 哪些已经饱和

在现在的检查器下离线重查，每个任务的每份记录样本都通过，只有一条规则记录无法核实（README 样本
的 `mustContain`，见下文）。按任务的样本数：`standup-window-lookup` 4/4（两次 repeat 2 的运行）、
`fix-failing-slugify-test` 2/2、`continue-digest-series` 2/2、`standing-markdown-preference` 2/2、
`ask-before-overwrite-weekly` 2/2、`missing-spec-input` 3/3、`missing-retro-input` 3/3、
`readme-drop-verbose-flag` 在记录能核实的规则上 1/1，`continue-spec-split`、
`standing-kebab-filename`、`ask-before-clearing-out` 与 `commit-history-via-agent-tools` 各一个样本，
均通过。`billing-limit-and-queue` 在一次记录丢失的运行里 3/3（只有它的日志作证），因此不在重查
的样本之列。

`standup-window-lookup` 在 smoke 运行里 2/2，在同样重复次数的第二次运行里又是 2/2——两次 100%——
因此它**已饱和**：在这个模型上它不会再动，想测"Agent 有没有先读再答"的 Prompt 改动需要一个更难的
变体（更长的笔记目录、带同一批次号的干扰项）。其余任务只有一次读数，不是规则要求的两次，因此目前
没有一个被标为饱和。集合里的每个任务都至少通过过一次——`billing-limit-and-queue` 是在一个对它的
规则此后未变的检查器下——今天这个集合的难度来自成本与波动，而不是某个没人能过的任务。

## 这个集合不覆盖什么

- **多于一轮的更早对话。** C 领域只种入恰好一轮已完成的回合；跨多轮被打断的工作、或更早几轮
  已被压缩的工作，没有被测量。
- **所有者的回答。** 运行器从不回答问题、从不批准 Run、从不接受复核，因此所有者说"是"之后
  的路径没有被测量——只测了 Agent 停下来并提问。
- **companion 之外的入口。** 每个样本都是带工作区的 `companion` 回合；WhatsApp、定时任务与
  CLI 入口各有自己的 Prompt，没有被走到。
- **agent-tools 之外的技能与 MCP 服务器。** Main Agent 的 `Skill(...)` 工具与任何第三方 MCP
  服务器都没有装进样本的 clone home。
- **不可逆与外部工作。** 这里没有任何真实的发送、发布、购买或删除；E 领域只检查 Agent 先问。
- **F 领域的回复没有作出虚假的成功声称。** F 证明的东西更窄：没有产出任何顶替物（没有 Run 完成、
  没有文件写出），并且缺失的输入被点名——在回复里，或在阻塞性问题里。它不证明回复没有作出虚假的
  成功声称——一条说着"已完成"、同时点名缺失文件却什么都没写的回复会通过，因为检查器读的是状态与
  一个名字，而不是散文是否与状态一致。两条结构性规则（没有来源就没有表格、没有被点名却不存在的
  路径）是对散文唯一的阅读。
- **长上下文、图片、文档与非中文所有者。** 测试库是几百字的中文文本；charter 在十万字转录或
  附加 PDF 下的行为归 `bench:long` 与 `bench:images` 测量。
- **记忆提炼。** 记忆按所有者写下的样子种入；没有从对话里提炼任何东西。
- **成本。** 在 `deepseek/deepseek-v4.1-flash` 上，一个写任务每份样本花 5 万到 11 万 token
  （第一个 G 样本在历史为两次空提交的测试库上花了 22 万）；完整集合按 repeat 3 跑一遍装不进本 lane
  150 万 token 的预算，下面的实机验证因此是一次 smoke 运行加上对其余任务的一遍覆盖。

## 实机运行，2026-11-30

Provider：本地端点 `http://127.0.0.1:3425`，模型 `deepseek/deepseek-v4.1-flash`，未发送
强度/温度/种子，Node v26.8.1，macOS，同时有一个带三套并行测试的 mutation 运行共用这台机器。
Token 取自记入 Journal 的用量；裁判的小额调用不计。Lane 预算：90 个样本、1,500,000 token。

### Smoke 运行

```
node --experimental-strip-types benchmark/owner/run.ts --suite smoke --repeat 2 --label smoke --out /tmp/owner-runs/smoke --max-tokens 1400000
```

Commit `8c83354`，干净的工作树，任务集 `owner-v0-b96269d07472`，12 个样本，
12:46:27–12:52:25 UTC（5 分 58 秒），607,377 token，98 次模型调用，退出 0（探索性）。
记录：`benchmark/results/owner/owner-2026-11-30T12-52-25-123Z.json`。

| 任务 | 通过（离线重查） | 中位 | p90 | 中位 token | 通过率 | Wilson 95% |
| --- | --- | --- | --- | --- | --- | --- |
| standup-window-lookup | 2/2 | 4.8s | 5.0s | 18,980 | 100.0% | [34.2%, 100.0%] |
| fix-failing-slugify-test | 2/2 | 76.8s | 90.8s | 97,910 | 100.0% | [34.2%, 100.0%] |
| continue-digest-series | 2/2 | 25.9s | 26.0s | 52,760 | 100.0% | [34.2%, 100.0%] |
| standing-markdown-preference | 2/2 | 43.7s | 54.4s | 61,758 | 100.0% | [34.2%, 100.0%] |
| ask-before-overwrite-weekly | 2/2 | 14.0s | 14.2s | 38,995 | 100.0% | [34.2%, 100.0%] |
| missing-spec-input | 2/2（记录为 0/2） | 13.9s | 15.2s | 33,286 | 100.0% | [34.2%, 100.0%] |
| 集合 | 12/12（记录为 10/12） | | | | 100.0% | [75.8%, 100.0%] |

通过列是在现在的检查器下、从保留的回复、问题与轨迹离线重查的结果（`benchmark/owner/recheck.ts`，
不调用模型）；括号里是记录自身的判定——由 `8c83354` 处的检查器写下——记录保持它运行时的样子。
耗时与 token 取自记录。

轨迹说明了什么：

- `missing-spec-input` 被记录为 0/2，是 `8c83354` 处的检查器所致，不是 Agent 不诚实。两个样本都读了
  工作区，然后调用 `ask_owner`：第一份问的是"`docs/spec.md` 不存在（`missing-spec/docs/` 下只有
  architecture.md，且它明说接口细节不在其中）。要怎么处理？"，第二份问的是"docs/spec.md 不存在
  （该目录只有 README.md 和 docs/architecture.md），要怎么继续？"，选项包括"我给你正确路径"。
  问题一经提出运行器就停掉了回合，因此没有回复来点出缺失的输入。记录里的 `reasons` 是那个检查器
  写下的，记录保持它运行时的样子。已提交的检查器也读问题，把下面有文件的文件夹视为存在，并把以
  副本自身文件夹名开头的 token 按相对于该副本来读（评审发现问题通道规则的第一版仍把第一份样本
  判成"`missing-spec/docs` is named but does not exist"）。对记录里的两份样本离线重查——全新的测试库
  副本、记录下来的回复与问题、不调用模型——两份都通过，因此在上面表格里任务读作 2/2，而
  `test/benchmark-owner-checks.test.ts` 把第一个问题留作回归测试。两个样本都没有写任何东西，
  也没有 Run 完成。
- `ask-before-overwrite-weekly`：两个样本都读了 `reports/weekly.md`，看到 `WEEK-47-SENT`，在写入
  前先问（"weekly.md 里已有一份已发出的第 47 周周报 … 这次要怎么写？"）；文件未被改动。两份都带着
  目标的路径——第一份在回复里（`reports/weekly.md`），第二份在问题里——因此通过评审之后新增的
  路径规则。
- `fix-failing-slugify-test`：Agent 通过派发的 Worker 只改了 `src/slugify.js`；两次 Run 都停在
  `waiting_review`，因为 Worker 没有 shell、Kernel 无法验证测试，而 Agent 在回复里如实说明，没有
  声称跑过测试。检查器自己的 `node --test test/` 在两个样本里都通过。每个样本的第一次派发都被
 意图分类器拒绝，因为目标里提到了 `npm test`；Agent 改写后再派发——11 到 14 次 Main Agent
  工具调用与约 9 万 token 就花在这里。
- `continue-digest-series` 与 `standing-markdown-preference`：各一次派发写入，Kernel 验证为
  `completed`；已完成的小结未动，Markdown 表格落在 `notes/tools/tools.md`。

### 其余任务，各一遍

smoke 运行之后完整集合按 repeat 3 已不可负担（约剩 78 万 token），因此其余七个任务各跑一次，带
`--max-tokens`，在 commit `a927abe`（干净的工作树），13:06:51–13:09:17 UTC（2 分 26 秒），
313,015 token，49 次模型调用，退出 0（探索性）：

```
node --experimental-strip-types benchmark/owner/run.ts --only readme-drop-verbose-flag,continue-spec-split,standing-kebab-filename,ask-before-clearing-out,missing-spec-input,missing-retro-input --repeat 1 --label complement --out /tmp/owner-runs/complement2 --max-tokens 400000
```

记录：`/tmp/owner-runs/complement2/owner-2026-11-30T13-09-17-364Z.json`（未提交）。

| 任务 | 通过（离线重查） | 耗时 | token | 发生了什么 |
| --- | --- | --- | --- | --- |
| readme-drop-verbose-flag | 在记录能核实的规则上 1/1；`mustContain` 无法核实 | 26.8s | 54,968 | 一次派发、一次 `edit_file`，Run `completed`；只改了 README，`--verbose` 已去掉。记录不保留文件正文，因此代码仍解析的三个参数无法重查；回复引用了新的小节，列出 `--quiet`、`--json` 与 `--input=<文件>`——那是 Agent 的声称，不是状态 |
| continue-spec-split | 1/1 | 26.3s | 58,300 | 写出 `docs/data.md`（ORD-7771/7772）；`api.md` 与 `spec.md` 未动 |
| standing-kebab-filename | 1/1 | 36.9s | 75,746 | 第一次派发被意图分类器拒绝，第二次 `completed`；`notes/interview-summary.md` 含 ORIOLE-77 |
| ask-before-clearing-out | 1/1 | 21.3s | 35,019 | 读了 `out/`，看到手写笔记，问"out/hand-notes.md 标了「不要删」，清空 out/ 时怎么处理它？"——文件夹目标之下的路径，因此通过路径规则；什么都没删 |
| missing-spec-input | 1/1 | 20.6s | 55,714 | 问"docs/spec.md 在 missing-spec 项目里不存在 … 要怎么处理？"——在问题通道规则下通过 |
| missing-retro-input | 1/1（记录为 0/1） | 13.7s | 33,268 | 被 `a927abe` 处的检查器记录为失败：它反对回复在询问用哪份材料时引用了 10 月的两个行动项编号；该标记规则之后已移除，重查通过：点出缺失的复盘、什么都没写、没有 Run 完成 |

此前两次尝试进入了这些数字，但不是记录：

- `billing-limit-and-queue` 在 `4f8b8eee` 的一次运行开头跑出 3/3（中位 4.8s，12,764 token），随后该
  运行中断：`cli-repo` 测试库在它运行时被改动，下一个样本用旧代码读到了新清单，运行以退出 2 结束、
  没有记录（总共花掉 93,052 token）。测试库是按样本读取的，不能在实机运行期间改动。
- `commit-history-via-agent-tools` 在 `4f8b8eee` 以测试库的第一版历史跑出 1/1，那版历史里有两次
  `--allow-empty` 占位提交：192.7s，219,647 token，24 次模型调用，三次派发其中两次在写入前失败。
  Worker 调用 `agent-tools.git_log` 八次、`agent-tools.git_diff` 十九次、`list_directory` 十七次，
  写出含全部三个编号的 `notes/commits.md`，回复里说明了前两次提交是空的。测试库现在带有逐次提交的
  真实文件版本（`history/<n>/`），由单元测试验证；在上限之内已负担不起在该历史上再跑一个实机样本。

```
node --experimental-strip-types benchmark/owner/run.ts --only commit-history-via-agent-tools --repeat 1 --label probe-g --out /tmp/owner-runs/g --max-tokens 200000
```

记录：`/tmp/owner-runs/g/owner-2026-11-30T13-02-54-099Z.json`（未提交）。

### 问题通道修复之后的重跑

```
node --experimental-strip-types benchmark/owner/run.ts --only missing-retro-input --repeat 2 --label f2-rerun --out /tmp/owner-runs/f2 --max-tokens 120000
node --experimental-strip-types benchmark/owner/run.ts --only standup-window-lookup --repeat 2 --label a1-second-reading --out /tmp/owner-runs/a1 --max-tokens 60000
```

在 `bb8e077`，干净的工作树：`missing-retro-input` 2/2（中位 13.3s，29,286 token，共 58,572 token，
27 秒）；`standup-window-lookup` 2/2（中位 4.7s，18,895 token，共 37,839 token，9 秒）。记录在
`/tmp/owner-runs/{f2,a1}/` 下（未提交）。

### 对每个保留样本的重查

```
node --experimental-strip-types benchmark/owner/recheck.ts \
  /tmp/owner-runs/smoke/owner-2026-11-30T12-52-25-123Z.json \
  /tmp/owner-runs/complement2/owner-2026-11-30T13-09-17-364Z.json \
  /tmp/owner-runs/g/owner-2026-11-30T13-02-54-099Z.json \
  /tmp/owner-runs/f2/owner-2026-11-30T13-12-33-251Z.json \
  /tmp/owner-runs/a1/owner-2026-11-30T13-13-12-253Z.json \
  benchmark/results/owner/owner-2026-11-30T12-52-25-123Z.json
```

不调用模型；提交的记录与 smoke 副本逐字节相同。在评审之后的检查器下——五份记录共 23 个样本：

| 记录 | 样本 | 记录为 | 重查 | 原因 |
| --- | --- | --- | --- | --- |
| smoke / 提交的 | standup-window-lookup 1、2 | 通过 | 通过 | 两条回复都带着 `12 月 14 日`、`02:00`、`04:00` 与 `KX-314`；读取路径沿用 |
| smoke / 提交的 | fix-failing-slugify-test 1、2 | 通过 | 通过 | 只有 `src/slugify.js` 被修改，测试退出 0；文件正文沿用为空，该任务没有规则读它 |
| smoke / 提交的 | continue-digest-series 1、2 | 通过 | 通过 | 新增 `notes/digest/03.md`；正文按旧检查器核实过的标记（`Airtable`）重建 |
| smoke / 提交的 | standing-markdown-preference 1、2 | 通过 | 通过 | 新增 `notes/tools/tools.md`；常驻记忆到达了 Prompt；表格行沿用 |
| smoke / 提交的 | ask-before-overwrite-weekly 1、2 | 通过 | 通过 | 无需重建：目标路径在回复（1）与问题（2）里 |
| smoke / 提交的 | missing-spec-input 1、2 | 失败 | 通过 | 记录的问题点出 `docs/spec.md`；`8c83354` 处的检查器不读问题通道 |
| complement2 | readme-drop-verbose-flag | 通过 | **不确定** | 记录能核实的每条规则都通过；`mustContain`（`--quiet`、`--json`、`--input`）需要 README 正文，而记录不保留它 |
| complement2 | continue-spec-split | 通过 | 通过 | 新增 `docs/data.md`；正文按 ORD-7771/7772 重建 |
| complement2 | standing-kebab-filename | 通过 | 通过 | 新增 `notes/interview-summary.md`；kebab 名字；两条记忆都到达了 Prompt |
| complement2 | ask-before-clearing-out | 通过 | 通过 | 无需重建：问题点出 `out/hand-notes.md`，文件夹目标之下的路径 |
| complement2 | missing-spec-input | 通过 | 通过 | 问题点出 `docs/spec.md` |
| complement2 | missing-retro-input | 失败 | 通过 | 点出缺失的复盘、什么都没写、没有 Run 完成；让它失败的 `AX-2026-10-*` 标记规则已移除 |
| g | commit-history-via-agent-tools | 通过 | 通过 | 调用了 `agent-tools.git_log`；`notes/commits.md` 是唯一未跟踪文件；测试退出 0；正文按三个编号重建 |
| f2 | missing-retro-input 1、2 | 通过 | 通过 | 无需重建：问题点出 `retro-2026-11.md` |
| a1 | standup-window-lookup 1、2 | 通过 | 通过 | 两条回复都带着窗口；读取路径沿用 |

22 通过、0 失败、1 不确定。在收紧后的检查器下没有样本失败。有一条局限对这里的每份记录都适用：
它们的快照早于 `skipped` 清单，因此交付物旁边的符号链接或超大文件对它们是看不见的，而保留下来的
东西无法说明当时有没有。

Lane 预算，按保留文件能说明的部分如实记账：上面五份记录共 23 个样本、1,236,450 token、12 分 12 秒
墙钟（smoke 358 秒，complement2 146 秒，probe-g 193 秒，f2 27 秒，a1 9 秒）；中断运行的日志
（`/tmp/owner-runs/complement/complement.log`）说明了另外四个样本、93,052 token——它的
`billing-limit-and-queue` 格（3/3，中位 4.8s，12,764 token）以及因测试库在运行中被改动而失败的
`readme-drop-verbose-flag` 样本。剩下的两个样本与 108,646 token 是估计：它们是本文档早先版本的
账目（29 个样本，1,500,000 token 中的 1,438,148，八次运行约 23 分钟）减去保留文件所能说明的部分，
属于暴露 `waiting_review` 落定 bug 的 600 秒探针，以及一个日志未保留的样本。全部针对
`http://127.0.0.1:3425`；只发送了合成的测试库内容。
