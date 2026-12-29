# 隔离工作区中的 Computer Use

[English](computer-use.md)

`computer-use` 是 Clone AI 的可选 MCP 集成，验证工作在独立的电脑空间里完成，不占用用户的
真实桌面。代理动作不会移动用户光标、发送宿主键盘事件、激活用户窗口，也不会在用户屏幕上绘制
标注。提供两种隔离后端：

- **隔离浏览器工作区（默认）**：拥有临时独立 profile 和固定视口的无头 Chrome 进程。它只
  在显式允许的 `http(s)` 来源上验证 web/UI 页面，不使用辅助功能、屏幕录制权限、用户
  Chrome 的 cookie/扩展/标签页，也不读写系统剪贴板。
- **远程 macOS guest**：通过 SSH 在所有者准备的专用 macOS VM 或远程 Mac 中带
  `--isolated-guest` 启动 Swift 助手。guest 拥有独立桌面、应用和权限，本机桌面完全不受
  影响。

## 运行时隔离闸门

只有 `mcp.json` 中的 `computer-use` 条目声明以下字段时才会生效：

```json
{ "isolation": "isolated" }
```

缺少该声明的旧共享桌面条目会保留在文件中，但被标记为 disabled，加载器同时返回配置错误。
重新安装为隔离后端之前，主 Agent 与 Worker 都不会拿到它的工具。

## 默认开启

电脑操作是这个 Agent 的主要能力，默认就是开启的，顶栏没有开关按钮：

- `mcp.json` 中存在声明了 `isolation: "isolated"` 的 `computer-use` 条目时，桌面伴生
  Daemon 启动时会直接把它设为 `enabled: true`，不需要点击任何开关；安装器也会写入
  已启用的条目。
- 没有该条目时不会虚构后端；`设置 → 工具与技能` 会列出目录状态与配置错误（如有），
  安装器命令见下文。
- 缺少 `isolation: "isolated"` 的旧共享桌面条目永远不会被启用，隔离闸门保持不变。
- 在 `设置 → 工具与技能` 中关闭 `computer-use` 只对当前 Daemon 生效，下次启动会按默认
  重新开启；设置页与该列表仍可用于查看安装状态和隔离错误。

隔离电脑操作正在运行时，对话上方仍会显示活动条（“独立空间电脑操作”）与“停止电脑操作”
按钮；它只表示正在运行什么，不是电脑操作开关。

## 隔离浏览器后端

先预览配置：

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --url http://127.0.0.1:8135/ --print
```

可重复传入（或逗号分隔）`--allowed-origin https://app.example.test` 增加允许来源；用
`--width` / `--height` 设置视口，`--chrome` 指定浏览器可执行文件，`--clone-home`
指定测试配置目录。去掉 `--print` 即安装：安装器把
`isolated-browser-computer-use.ts` 复制到 `<clone home>/mcp-servers/`，并写入带
`isolation: "isolated"` 的已启用 `computer-use` 条目。

浏览器后端提供像素级工作区工具：

| 工具 | 风险 | 用途 |
| --- | --- | --- |
| `computer-use.screenshot` | read | 截取隔离视口，返回 PNG 以及 URL、标题、尺寸 |
| `computer-use.snapshot` | read | 返回页面文本与带 `ref` 的可交互控件，不截图 |
| `computer-use.navigate` | write | 在允许来源内打开 `http(s)` URL |
| `computer-use.click` | write | 按 `ref` 或视口像素点击，可指定按钮与次数；返回指针反馈与带标记截图 |
| `computer-use.fill` | write | 按 `ref` 聚焦并替换输入框/文本域/可编辑区域的值 |
| `computer-use.type` | write | 向当前聚焦控件或指定 `ref` 输入文字 |
| `computer-use.key` | write | 发送受限按键及可选修饰键 |
| `computer-use.scroll` | write | 在视口像素位置滚动；返回指针反馈与带标记截图 |
| `computer-use.drag` | write | 在视口内拖拽；返回终点指针反馈与带标记截图 |
| `computer-use.wait` | read | 等待 0–3000 ms 并返回新截图 |
| `computer-use.wait_for` | read | 在隔离视口等待画面变化/稳定，或按 `visible/hidden/text/url` 等待 DOM 条件 |
| `computer-use.timeline` | read | 只以文本列出最近的因果动作状态变化，或用 `{stateId}` 回放一张保留的状态截图 |
| `computer-use.act` | write | 一次按序执行最多 12 个上述动作（含 `wait_for`） |

隔离浏览器默认采用 **`hybrid-delta`** 观测架构（`DEFAULT_ISOLATED_OBSERVATION`）。在已有 `snapshot` 基线时，会改变页面的动作仍返回新截图，并额外返回增量语义快照：只包含变化的页面文本与新增／移除／变化的控件、新的 ref 以及 URL／标题／焦点变化；不重复整页未变化内容和重复的 transition JSON。模型被明确告知使用新截图与增量回执验证，仅在需要未变化的整页上下文时才调用 `snapshot`。没有 snapshot 基线时不会隐式合成完整快照；截断快照、纯视觉或错误路径会安全回退。旧的 `hybrid`（`observation: "full"`）继续作为显式回退／A-B 基线；`adaptive`、`adaptive-snapshot`、`adaptive-delta`、`locator`、`compact` 与 `hybrid-notimeline` 只保留为 opt-in 实验 preset。

`click`、`type`、`key`、`scroll`、`drag`、`navigate` 和 `act` 都返回新截图，模型可在同一
回合确认可见结果。由于系统剪贴板与用户共享，`cmd/ctrl+c`、`v`、`x` 会被拒绝。每个 MCP
服务器独占一个 Chrome 进程与一个临时 profile，服务器关闭时 profile 随之删除。

浏览器后端也提供语义视角：`computer-use.snapshot` 返回紧凑的页面文本和交互控件
`ref`（不返回图片）。普通表单、标签页、弹窗和读取页面文字时先用 `snapshot`，再把
`ref` 放进 `click`/`fill`/`type`，可单独调用或放进同一个 `act` 批次。`ref` 只在当前
文档有效；跳转后、或元素被移除后会返回过期错误，此时重新 `snapshot` 或用像素工具兜底。
Canvas、红色视觉标注、拖拽和最终视觉核验仍使用 `screenshot` 与像素坐标；页面 DOM 中的
视觉标注不会因语义快照而消失，但需要视觉判断时应显式查看截图。

指针动作（`click`、`drag`、`scroll`）会返回一行 `Pointer feedback: {...}`，包含动作类型、
视口坐标以及该点下真实 DOM 命中目标（`tag`、可选 `role` 与最多 80 个可见标签字符；绝不读取
输入值）。返回的 PNG 会在同一点绘制红色准星，任何视觉模型都可据此校准下一步，不需要厂商
专用提示词。标记只画在返回图像上，绝不进入页面 DOM；`wait_for` 仍对未加标注的原始帧做
哈希。Canvas、WebGL、Shadow DOM 与跨域 iframe 可能只报告宿主元素或无标签。在 `act` 中，
每个指针结果都有自己的 `pointer` 对象，最终截图标记最后一个指针动作。

执行器仍会为 `timeline` 工具记录确定性的状态 `transition`。在显式 `full`/`hybrid` 模式下每个动作结果都携带它；默认 `hybrid-delta` 模式下，新截图与增量语义回执代替重复的 transition JSON，而 `timeline` 仍可查询完整因果历史：

- `beforeStateId` / `afterStateId`、`changed` 和来自 `url`、`title`、`text`、
  `controls`、`focus`、`visual` 的 `evidence`
- 紧凑的 `delta`（新增/移除的文本与控件、URL/标题/焦点变化、视觉标记），以及
  对会改变页面的动作在 `unchanged` 或仅视觉变化时给出的 `hint`

连续相同的语义与视觉状态复用同一个状态 ID。时间线仅驻内存，限制为 60 条事件、
24 条元数据状态和 6 张原始 PNG（最多 6,000,000 个 base64 字符）。
`computer-use.timeline` 只以文本列出最近事件；`computer-use.timeline
{"stateId":"s3"}` 回放一张保留的原始 PNG，不绘制落点准星，也不修改页面。它绝不记录
输入文字参数或表单值，因此只改变输入框渲染内容的 `type`/`fill` 只报告 `visual`。
图片被淘汰后回放会返回错误，但元数据仍保留在列表中。每个动作承担一次额外语义 DOM
读取与原始捕获探针（本地数十毫秒，不增加模型回合），时间线元数据本身不额外附加图片；
普通动作结果只带其正常截图（或默认 hybrid-delta 增量回执）。

`wait_for` 借鉴了 Skydive 类代理的本地等待与验证循环，但只留在隔离浏览器内部。它接受
`condition`、可选的 `timeoutMs`（100–10000，默认 3000）和 `stableMs`（0–2000，默认
200）：

- `changed`：当前视口不同于上一张返回的截图；在 `act` 批次中，比较基线是批次开始前的
  截图。
- `stable`：视口在 `stableMs` 内保持不变。
- `settled`：视口相对该基线发生变化，随后在 `stableMs` 内保持不变。
- `visible` / `hidden`：指定 `selector` 出现/可见或消失/隐藏。
- `text`：可选 `selector`（默认 `body`）的文本包含 `text`。
- `url`：当前 URL 包含 `urlContains`。

只有 `wait_for` 运行期间才会轮询浏览器自己的无头视口（约每 60 ms 一次），空闲时没有
连续采集。它不发送输入，也不使用任何宿主权限。超时是错误，但仍返回新截图；在 `act`
中还会阻止后续动作运行。悬停或焦点框也算可见变化，画面相同也不代表异步工作一定结束，
依赖该条件前应检查返回的截图。

例如在同一个批次里等待延迟出现的界面，再点击它：

```json
{"actions":[
  {"name":"click","x":300,"y":45},
  {"name":"wait_for","condition":"changed","timeoutMs":2000},
  {"name":"click","x":300,"y":120}
]}
```

该工作区在无头浏览器进程层面隔离，可以访问所有者显式允许来源下的 URL，页面代码仍按普通
网页方式运行。

## 远程 macOS guest 后端

原生 macOS 应用验证使用专用 macOS VM 或另一台 Mac 作为代理的电脑。构建助手后复制到该
guest，在其中授予“辅助功能”和“屏幕录制”权限，并配置本机到 guest 的无交互 SSH 密钥登录。
例如：

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --remote-host clone@mac-vm.local \
  --remote-helper /opt/clone/CloneAIComputerUse \
  --app-id com.apple.Calculator --app-id com.apple.TextEdit \
  --print
```

去掉 `--print` 即写入配置。安装器生成一个 `/usr/bin/ssh -T` stdio MCP 服务器，在 guest
内运行：

```sh
'/opt/clone/CloneAIComputerUse' 'com.apple.Calculator,com.apple.TextEdit' --isolated-guest
```

Swift 助手缺少 `--isolated-guest` 时拒绝正常启动；安装器没有 `--remote-host` 时也拒绝
`--app-id`。在 guest 内仍保留语义工具 `snapshot`、`press`、`set_text`、`screenshot`、
`click`、`scroll`、`press_key`、`highlight`、`act`，以及白名单、安全字段拒绝和前台检查；
这些限制现在只约束 guest 自己的桌面，绝不触碰安装器所在的本机桌面。

## 验证

```sh
node --experimental-strip-types --test \
  test/computer-use.test.ts test/isolated-browser-computer-use.test.ts test/mcp.test.ts
```

浏览器测试启动真实无头 Chrome 和回环夹具，检查独立进程/profile、PNG 截图、点击、输入、
滚动、来源拒绝、剪贴板拒绝、批量 `act`、延迟界面的 `wait_for`、超时即停、取消响应与
动画稳定检测、指针命中元数据、红色准星像素、原始帧等待隔离、逐动作因果 transition、
语义证据与纯视觉变化区分、有界状态回放、profile 清理与 stdio MCP 握手；Swift 测试编译
`computer-use.swift`，验证缺少 `--isolated-guest` 时启动失败，运行安全/取消自检，并验证
带该参数时的 MCP 握手。
