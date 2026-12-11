# migrations-staging-explicit-only/ — DRAFT（FL-SUPPORT-CENTER-002，2026-12-11）

状态：**草稿目录，已提交为 PR #1097（Draft，未合并）、未应用到任何环境。**
位置：独立检出 `support-center-phase1/repo/workers/control-plane/migrations-staging-explicit-only/`。
基底：主干 `ea665bb205722ca6ce3cda57a099888e09ef8672`（PR #1097 分支基底；`1b1022c6` 为其祖先，即写草稿时的主干）。

## 为什么是这个目录

- 裁决 B-03 选路径 A：建立独立 `migrations-staging-explicit-only/`，只允许经批准的
  迁移文件，不复制本地 fixtures，保留 `policy.json` 防护，0015 进入显式迁移清单，
  改配置与安全策略须独立审查，不得简单指向完整本地 `migrations/` 目录。
- `workers/control-plane/wrangler.staging.jsonc:18` 的 `migrations_dir` 自
  `9823b98`（#974）起即指向本目录名；`STAGING_RELEASE.md:68-71` 明写该指向是
  有意的防护位（避免误用本地 fixtures），目录缺失不是废弃残留。
- 本目录在裁决前不存在；本轮只准备草稿，不代表 Staging 配置已修好——
  配置与 `policy.json` 的变更本身在
  `support-center-phase1/docs/b03-config-policy-change-list-2026-12-11.md`，
  须独立审查、另行授权后才实施。

## 显式清单（本目录只允许以下文件）

| 文件 | SHA-256 | 字节 | 行 | 状态 |
|---|---|---|---|---|
| `0015_support_requests_slice.sql` | `60088b2bcccd15d992a127e9d632c2e2985a5e083d4dc7a16e11bf313185e311` | 8207 | 157 | 草稿，未应用 |

- 清单外任何文件进入本目录即违规：Staging 应用前须核对目录内容与本清单一字不差。
- 不复制 `migrations/` 的任何文件、不复制本地 fixtures；0015 是唯一条目。
- 0015 内容：6 张表（tickets / messages / events / attachments / outbox /
  rate_limits）+ 13 条显式 `CREATE INDEX`（含 1 条部分唯一索引）+
  2 条 `UNIQUE` 约束（`messages(ticket_id, seq)`、`outbox.dedup_key`）+
  0 触发器、0 条 `FOREIGN KEY` 子句（7 处行内 `REFERENCES`）。
  DDL 来源为 Phase 0 文档 01 §5，另加 Phase 1 设计同步的
  `close_reason` / `close_reason_detail` 两列（见 0015 文件头）。

## 本地验证（只读内存库，未连任何远程库）

- 2026-12-11 用 Python `sqlite3` `:memory:` 库两次执行 0015 全文：建表/索引成功，
  重跑无害；7 项约束探针（坏 category、坏 status、坏 close_reason、重复 seq、
  短 body、坏 scope、坏 purpose）均被正确拒绝；正向插入（含 `close_reason='duplicate'`、
  两行 `r2_key IS NULL` 附件）成功。详见 D1 验收报告草稿 §3。
- 注意：本地 SQLite 默认 `PRAGMA foreign_keys = 0`，行内 `REFERENCES` 不强制执行；
  应用层须先查父工单存在（01 文档 §5 末尾已注）。

## 未做的事

- 已提交为 PR #1097（Draft，未合并）；未改 `wrangler.staging.jsonc`、`policy.json`、`check.mjs`；
- 未在 Staging D1 应用 0015；未在任何远程库建表；未碰生产库。
- Staging 实际应用须先完成 B-02、B-03 核验和批准（裁决 §四）。
