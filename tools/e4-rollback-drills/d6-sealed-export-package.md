# D-6｜l1-final 密封导出与 Time Travel 恢复验证包（准备包，未执行）

**任务书**：FL-ENGINEERING-CLOSURE-002，E4 路，T08 D-6
**基线**：master `75685dce1999179e8e82a4c70e5fd505023cc7e8`
**状态**：PREPARED — 脚本与命令已就绪并在本地合成库上干跑通过；**涉及真实生产 D1 的操作一律未执行**，须另行专项授权 + Cloudflare Token 才能执行。
**Wrangler 版本**：`4.158.0`（与 A–C 包钉死的版本一致；本轮 `npx -y wrangler@4.158.0 --version` 实测确认）

---

## 1. 本轮已确认的事实（实测）

1. **l1-final 现无密封全量导出**（T08 §2.5 结论，本轮未改变——导出本身就是待执行项）。
2. **Time Travel 书签未复核**（T08 §2.5：四条 REST 路径均 `Route not found`）。
3. **Wrangler 4.158.0 没有 `d1 time-travel list` 子命令**（本轮 `wrangler d1 time-travel --help` 实测）：
   - 只有 `time-travel info <database>` 与 `time-travel restore <database>`。
   - 书签复核的正确命令是 `time-travel info`（见 §3），不是 T08 报告里写的 `wrangler d1 time-travel list`。**T08 该处写法按本轮实测订正。**
   - `time-travel info` 接受 `--timestamp <Unix 秒 | RFC3339>` 与 `--json`，返回该时点的书签。
4. **密封导出 CLI 已在本地干跑通过**（D-6 测试）：`tools/e4-rollback-drills/seal-d1-export.mjs` 对本地合成库执行 seal → verify，四项全对（数据、DDL、触发器、权威回读）。

## 2. 缺口（执行前必须先关闭的）

| # | 缺口 | 关闭条件 |
|---|---|---|
| P-1 | l1-final 无密封全量导出 | §3 步骤 1–3 执行并封存，SHA 与逐表行数记录在案 |
| P-2 | Time Travel 书签未复核 | §3 步骤 4 执行：当前时点与 2026-11-19 时点的书签均可取，书签 ID 记录在案 |
| P-3 | 恢复能力证明未做 | D-5 的独立目标库四项验证（见 §3 步骤 5），须在授权的独立 D1 上执行，不能只在本地 SQLite 上做 |
| P-4 | 超 30 天保留口径 | Yi 2026-11-20 23:06 裁决：超 30 天的备份不保留、进行清理；导出文件超 30 天即删（Time Travel 窗口 30 天，Workers Paid 2026-12-03 续订） |

## 3. 执行步骤（获批后按序执行；每步留收据）

> 前置：Cloudflare Token（FlyLink-DevOps-Connector 或等效 D1 读写 Token）已按 `docs/INFRASTRUCTURE_ACCESS_RULE.md` 临时注入；命令在授权窗口内执行；全程只读 l1-final 除导出外不写。

**步骤 0 — 预检（无凭证可先做）**
- `wrangler --version` == `4.158.0`
- `wrangler d1 list --json` 中 `flylink-control-migration-l1-final` 在位，记录其 UUID（执行时以 live 回读为准，不硬编码）

**步骤 1 — 完整数据导出（只读导出，不写库）**
```sh
wrangler d1 export flylink-control-migration-l1-final --remote --output l1-final-export-YYYYMMDD.sql
```
- 导出完成后立即计算 `SHA-256` 与字节数，记录逐表行数（`wrangler d1 export` 的 SQL 含全部表；行数用本地 `sqlite3` 或密封脚本统计）。

**步骤 2 — 密封（本地，用本包 CLI 的思想；生产导出文件用同一口径）**
- 将导出文件与 `manifest.json`（SHA-256、字节数、逐表行数 + 行哈希、schema 哈希、触发器清单、authority/gate 回读值）一并封存；
- 封存位置与 Drive 上传回执记录在案；原始导出文件不改名、不二次编辑。

**步骤 3 — 密封核对**
- 下载回读封存文件，SHA 与行数与步骤 1/2 的记录一字不差。

**步骤 4 — Time Travel 书签复核（只读）**
```sh
wrangler d1 time-travel info flylink-control-migration-l1-final --json
wrangler d1 time-travel info flylink-control-migration-l1-final --timestamp 2026-11-19T00:00:00Z --json
```
- 两条命令均须返回书签（bookmark id）；记录两个书签 ID 与取回时间。
- 注意：`time-travel info` 只读回书签，不恢复数据。**`time-travel restore` 是写操作，本包不授权执行**；恢复演练须另行报批（D-5）。

**步骤 5 — 恢复能力证明（D-5，独立目标 D1）**
- 将步骤 2 的密封导出恢复到一个**独立目标 D1**（新建、非 l1-final、非 E4），四项全对：
  (a) 数据逐表行数 + 行哈希；(b) DDL 零差异；(c) 触发器逐字（数量与 SQL 文本）；(d) authority/gate 回读值。
- 证明完成后，独立目标库的处置（保留作证据或删除）按批复执行，不得擅自挪作他用。

## 4. 明确不做的事

- 不执行 `wrangler d1 time-travel restore`（写操作）。
- 不对 l1-final 做任何写操作（不建表、不删行、不改绑定）。
- 不把本地 `--readback` 或本地 SQLite 恢复结果当作远端 D1 证据。
- 不把“版本已回滚”写成“数据恢复完成”（T08 R-T08-6）。

## 5. 本地干跑证据（本轮已执行）

- `server/tests/e4-rollback-drills.test.mjs` D-6：CLI seal + verify 在本地合成库上通过，四项全对；包文档命令串一致性检查通过。
- 演练收据：见 `e4-rollback-work/drill-receipts.jsonl`（D-6 行）与 E4 统一报告。
