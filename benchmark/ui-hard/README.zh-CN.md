# UI 困难留出套件（`benchmark/ui-hard`）

**简体中文** · [English](README.md)

面向浏览器 UI「构建并验证」评测的 18 题困难留出层，放在独立目录中，不改动
`benchmark/ui` 及其 manifest，回应 issue #90 / #35 中提出的基准饱和问题。

每道题都提供精简的初始 `index.html`（`fixtures/<id>/`）、参考实现
（`reference/<id>/`）和 Chrome 检查脚本（`checks/<id>.mjs`；响应式题目另有
`.tablet.mjs` 与 `.mobile.mjs`）。`run.mjs` 把 fixture 复制到全新临时工作区，
运行一个 Agent CLI（`clone-ai`、`pi`、`codex` 或 `claude`），随后由 `check.mjs`
启动本地静态服务器并用无头 Chrome `--dump-dom` 执行真实 DOM 检查。

覆盖的困难维度：

- roving `tabindex` 列表框：首尾循环、Home/End、首字母跳转、焦点与选中分离
- 嵌套模态框：焦点陷阱、仅关闭最上层 Esc、焦点归还
- 防抖异步搜索：过期响应竞态保护、清空输入取消请求
- ARIA combobox：`aria-activedescendant`、箭头边界收敛、Esc 语义
- CSS Grid 响应式断点：1280 / 800 / 375px 下 12 / 6 / 1 列布局
- HTML/XSS 消毒：清除 svg/math、实体编码混淆的 `javascript:` URL、属性白名单
- 基于 `DataTransfer` 的 HTML5 拖拽
- 10,000 行列表的窗口化虚拟滚动
- `localStorage` v1 -> v2 与更旧键的 schema 迁移、损坏 JSON 回退
- 撤销/重做栈、分支清空与快捷键
- 条件分支多步表单校验
- 吸顶头部与滚动监听（scroll spy）、自定义右键菜单键盘操作、快捷键作用域冲突
- 重复保存时的 ARIA live 播报、乐观更新失败回滚隔离
- 三态 `indeterminate` 复选树、带钳制的双滑块范围选择

## 无模型资格验证

每个初始 fixture 必须失败，每个参考实现必须全部通过：

```bash
node benchmark/ui-hard/verify.mjs
```

## 运行 Agent

```bash
node benchmark/ui-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/ui-hard
node benchmark/ui-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/ui-hard
```

提示词刻意避开会触发 Clone AI 后台源码工单路由（`proposeSourceDelivery`）的措辞，
使 `clone-ai` 与外部 CLI 一样在基准工作区中执行交互式 Agent 回合。默认 Chrome
路径可通过环境变量 `CHROME_PATH` 覆盖。
