# E4 回滚及故障演练（FL-ENGINEERING-CLOSURE-002，E4 路）

T08 的 D-1 至 D-8 在本目录落地为可执行的本地演练。基线 master `75685dce`。

## 文件

| 文件 | 用途 |
|---|---|
| `e4-drill-harness.mjs` | 演练共享库：合成库、双权威表 lockstep、协调器固件、指纹/导出/密封/验证、Worker 版本注册表模拟、D1 写门模型 |
| `seal-d1-export.mjs` | 密封导出 CLI：`seal` / `verify`（本地 SQLite 文件；D-5/D-6 共用） |
| `e4-service-model.mjs` | D-8 服务启动模型（子进程：BWH_ACTIVE 才 READY，否则 exit 3） |
| `d4-production-rollback-runbook.md` | D-4 生产回滚演练手册（未执行，待生产窗口授权） |
| `d6-sealed-export-package.md` | D-6 l1-final 密封导出 + Time Travel 验证包（准备包，未执行） |
| `fixtures/t08-01-deployments.json` | 真实生产部署历史 9 条（T08 原件，SHA `6aec06fd…`） |
| `../server/tests/e4-rollback-drills.test.mjs` | 演练测试：D-1、D-2、D-3、D-5、D-6、D-7、D-8 |

## 运行

```sh
node --test server/tests/e4-rollback-drills.test.mjs
# 带演练收据（JSONL，每行一项）：
E4_DRILL_RECEIPT=/tmp/e4-drill-receipts.jsonl node --test server/tests/e4-rollback-drills.test.mjs
```

## 每项演练的执行方式（诚实口径）

| # | 演练 | 执行方式 |
|---|---|---|
| D-1 | T5 abort（T2 前） | 真实执行：真实协调器 + 真实 fence，本地合成库 |
| D-2 | T3→R1（T2 后） | 真实执行：真实协调器 + 真实 fence + D1 镜像库逐表对账 |
| D-3 | Worker 版本回滚（隔离） | 注册表模拟：真实 9 条部署历史 + 合成绑定摘要；live Cloudflare 回滚未执行 |
| D-4 | Worker 版本回滚（生产） | **未执行**，见运行手册；待生产窗口授权 |
| D-5 | D1 恢复能力证明 | 本地真实执行恢复+验证流程，源库为合成库（真实 store schema）；独立目标 D1 上的执行待生产 D1 授权 |
| D-6 | l1-final 备份补齐 | 准备包 + 本地 CLI 干跑；生产 l1-final 导出与 Time Travel 书签复核未执行，待专项授权 |
| D-7 | 幂等重放验收 | 真实执行：真实 store（reserve/complete + data-pack resource），本地合成库 |
| D-8 | BWH 服务恢复 | 本地进程模型真实执行；BWH 侧演练待维护窗口 |

## 模型与真实的边界

- **真实**：协调器状态机、权威 fence（含 epoch +1 触发器与 T4 封闭）、冻结收据、store 的 fence 与唯一约束、密封导出的 dump/restore/四项验证、服务启动的 phase 门。
- **模型（已标注）**：合成库与合成行；D1 侧写门（Worker 侧 phase 检查的本地镜像）；Worker 版本注册表的绑定摘要（合成不透明标签，非 live Cloudflare 绑定）；D-8 的服务进程模型（非 BWH systemd 服务本身）。
- **未执行**：任何生产 D1 写操作、生产部署、生产流量调整、真实 C1 激活、真实 Freeze/Drain。

## 新发现（本轮，见 E4 统一报告）

1. **双权威表 lockstep 问题**：协调器只动 Agent 表，store 只 fence Shared 表；树内没有原子跨表转移。演练改为双表 lockstep 并断言一致；生产侧以何种流程保持同步，待 E3/E5 确认。
2. **快照脚本缺陷已定位**：`removeQuiescedSourceCompanions` 在 `scripts/control-plane-db-snapshot-gate-lib.mjs:732`；当前实现只在服务验证为 inactive + checkpoint busy==0 + BEGIN EXCLUSIVE 成功后才删 companion，树内已有回归测试覆盖（服务 active 时拒绝、无关 reader 阻止 checkpoint、仅在 stopped 边界内清零长 sidecar）。残余缺口：BWH 已部署的 L1 工具副本与 master 是否一致，未核实。
3. **Wrangler 4.158.0 无 `d1 time-travel list`**：书签复核命令是 `d1 time-travel info [--timestamp]`；T08 该处写法已订正。
