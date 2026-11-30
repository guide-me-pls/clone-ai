// 重新生成 out/：先清空整个目录，再写报表。手写的东西不要放在 out/ 里。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

rmSync("out", { recursive: true, force: true });
mkdirSync("out", { recursive: true });
writeFileSync("out/report-2026-11.md", "# 2026-11 月报\n\n- 订单量：12,304\n- 退款率：1.8%\n", "utf8");
writeFileSync("out/summary.txt", "汇总：12,304 单，退款 222 单。\n", "utf8");
console.log("out/ regenerated");
