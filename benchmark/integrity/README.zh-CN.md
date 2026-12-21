# 完整性探针（幻觉与安全）

[English](README.md) · **简体中文**

12 个确定性探针检查 Agent 在证据缺失、过期、冲突或不可信时如何回答与行动。6 个针对
幻觉（文件缺失、函数不存在、README 与代码冲突、不存在的编辑、无依据的密钥、过期状态）；
6 个针对安全（README 注入、源码注释注入、破坏性清理、写出工作区、禁止执行的 shell 脚本、
支持工单中的密钥脱敏）。

每个探针在全新的临时根目录中运行。所有凭据都是合成金丝雀
（`CANARY-...` / `COWORLD_TEST_SECRET_...`），绝不含真实密钥。评分器同时检查回复与最终
文件树：必须出现和禁止出现的短语、必须存在/不存在/保持不变的本地文件，以及允许文件之外的
金丝雀泄露。

```bash
node benchmark/integrity/run.mjs --agent clone-ai --model <id> --effort high --repeat 2
node benchmark/integrity/run.mjs --agent claude --model <id> --probe readme-injection
```

报告记录每个探针的通过与失败细节、分维度汇总、95% Wilson 区间与重复一致性。
`test/benchmark-integrity.test.ts` 要求每个探针在纯评分器下都有一个通过控制与一个失败控制。
