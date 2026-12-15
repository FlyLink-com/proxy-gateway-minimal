# D-4｜生产 Worker 版本回滚演练运行手册（未执行，待生产窗口授权）

**任务书**：FL-ENGINEERING-CLOSURE-002，E4 路，T08 D-4（对应 T03 A-3）
**基线**：master `75685dce1999179e8e82a4c70e5fd505023cc7e8`
**状态**：NOT EXECUTED — 本手册只做准备；生产窗口与执行授权须另行签发。本轮未做任何生产部署、未改任何生产绑定、未触生产流量。

---

## 1. 演练目标

在生产窗口内，把生产 Worker `flylink-control-plane` 的 100% 流量从当前版本指回已核实的回滚目标，验证回滚后绑定一字不差、边缘探针行为与演练前一致、D1 侧无新增写入；然后按批复决定是保持回滚态还是指回原版本（每一步都是独立部署调用，留收据）。

## 2. 演练前已核实的基线（T08 + 本轮）

| 项 | 值（执行时以 live 回读为准，不硬编码） |
|---|---|
| 生产 Worker | `flylink-control-plane` |
| 当前 100% 版本 | `7bec79b6-300e-4b19-a484-debacfcd50d6`（T08 2026-12-01 live 核对；最新部署 `4ee1a48a` 2026-11-30T07:59:23Z，备注 "Restore original sole 100% version after authorized C1 smoke probe"） |
| 回滚目标 | `7bec79b6-300e-4b19-a484-debacfcd50d6`（即当前 100% 版本本身；本次演练验证的是“回滚动作本身”，不是换版本） |
| 部署历史 | 共 9 条（`t08-raw/t08-01-deployments.json`，SHA `6aec06fd…`） |
| 候选版本 | 演练开始时须为 0%（候选版本均已移除，T08 §2.2）；如有非 0% 候选，先停住并交回 |

**注意**：本次演练的回滚目标就是当前 100% 版本——因为生产当前已处于回滚后的干净态。演练的实质是：部署一个标记版本到 100% 再指回，验证“指回”动作本身与绑定核对流程，而不是把生产换到另一个版本。标记版本的来源与内容须在窗口批复中明确（不得用未经批准的候选）。

## 3. 前置门（任一不满足即停住，不执行）

1. 生产窗口已签发（UTC 起止、操作人、回退联系人）。
2. Cloudflare Token 已按 `docs/INFRASTRUCTURE_ACCESS_RULE.md` 临时注入；命令白名单内只有本手册的只读 + 部署调用。
3. 演练前部署列表 + 回滚目标版本详情已存档（JSON 原文 + SHA）。
4. 边缘探针基线已取（演练前 5 分钟内的 `/healthz` 或等效探针结果）。
5. D1 侧写计数基线已取（只读回读，不得写）。
6. `C1_SOURCE_AUTHORITY` 冲突已裁决（Yi 2026-12-01 裁决为 `01a22b6f`；如绑定核对需选定该值，以裁决为准，不得用已 superseded 的 `01a225e2`）。

## 4. 执行步骤

```sh
# 0. 预检（只读）
wrangler versions list --name flylink-control-plane --json   # 部署列表存档
wrangler versions view <rollback-target-version-id> --json   # 版本详情存档（含绑定）

# 1. 部署标记版本到 100%（按窗口批复的标记版本；命令以 wrangler 实际子命令为准，执行前核对 --help）
#    记录新部署的 deployment id 与时间。

# 2. 回滚：把 100% 指回 7bec79b6（一次新的部署调用）
#    记录新部署的 deployment id 与时间。

# 3. 演练后核对（只读 + 探针）
wrangler versions list --name flylink-control-plane --json   # 最新部署的 100% 版本 == 7bec79b6
wrangler versions view 7bec79b6-300e-4b19-a484-debacfcd50d6 --json  # 绑定与演练前一字不差
#    边缘探针与演练前一致；D1 侧写计数与演练前一致（无新增写入）。
```

> Wrangler 的版本回滚没有独立的 `rollback` 原语：回滚 = 一次新的部署调用，把流量指回旧 version_id（T08 §2.1）。具体子命令以执行时 `wrangler versions --help` / `wrangler deploy --help` 为准，执行前在手册边上记录实际命令原文；不得凭记忆拼命令。

## 5. 通过标准

- 回滚部署后，最新部署记录的 100% 版本 ID == `7bec79b6-300e-4b19-a484-debacfcd50d6`。
- 回滚目标版本详情的绑定与演练前存档一字不差。
- 边缘探针行为与演练前一致。
- D1 侧无新增写入（写计数前后一致）。
- 演练前后部署列表 + 版本详情已存档（JSON 原文 + SHA）。

## 6. 失败停止

- 任一核对不符：停住，不再部署，保持当前流量指向，保存全部收据并交回。
- 回滚后探针异常：按同一手册把 100% 指回演练前版本（仍是部署调用），再交回。
- **Worker 回滚 ≠ 数据库回滚**：版本回滚只恢复流量指向，不恢复 D1 已写数据；演练通过不得写成“数据恢复完成”。

## 7. 本轮已做的准备（已执行）

- D-3：同一回滚逻辑在本地注册表上对真实 9 条部署历史做了模拟执行（`server/tests/e4-rollback-drills.test.mjs` D-3）：候选版本上 100% → 指回 `7bec79b6`，绑定引用不变，D1 写日志零新增。
- 部署历史 fixture：`tools/e4-rollback-drills/fixtures/t08-01-deployments.json`（SHA 与 T08 一字不差）。
