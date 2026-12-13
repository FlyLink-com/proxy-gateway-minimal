# migrations-staging-explicit-only/（FL-SUPPORT-CENTER-002，B-03 路径 A）

状态：**已随 PR #1097 合并入主干（`a86c77eb`），未应用到任何环境。**
位置：`workers/control-plane/migrations-staging-explicit-only/`。

## 为什么是这个目录

- 裁决 B-03 选路径 A：建立独立 `migrations-staging-explicit-only/`，只允许经批准的
  迁移文件，不复制本地 fixtures，保留 `policy.json` 防护，0015 进入显式迁移清单，
  改配置与安全策略须独立审查，不得简单指向完整本地 `migrations/` 目录。
- `workers/control-plane/wrangler.staging.jsonc` 的 `migrations_dir` 指向本目录，
  `tools/c2-worker-config-policy/policy.json` 的 `requiredBindings` 把同一值钉死，
  两者一致；`node tools/c2-worker-config-policy/check.mjs` 校验通过（2026-12-12
  在主干 `c814dfc2` 复核：PASS，3 份 in-scope 配置 conform）。
- 本目录只含下表显式清单的迁移 + 本 README；没有本地 fixtures，
  没有复制 `migrations/` 的任何文件。

## 显式清单（本目录只允许以下文件）

| 文件 | SHA-256 | 字节 | 行 | 状态 |
|---|---|---|---|---|
| `0015_support_requests_slice.sql` | `329e27f939d62a03b3f67aed3c0fd6d899c5d22ccae5dede1ffc16c54df9b283` | 8221 | 158 | 已合并，未应用 |
| `0023_support_ticket_fields_slice.sql` | `dc7f831bfdc3c958491356a11e99e411dabe3ddc1ba05d95d60c38073d92ab53` | 2669 | 46 | Support 升级：tickets 加 title/platform/urgency/contact_email 四列 + urgency 索引；合并代码不自动应用，投 Staging/生产须另行批准 |
| `0024_support_related_order_slice.sql` | `c96aaec767b5e8a812433190d10dd34c4b99614cfaedc5544950d49756df8f91` | 2784 | 46 | Support 订单关联：tickets 加 related_order_id/related_order_kind 两列 + 2 条部分索引；合并代码不自动应用，投生产已由 Yi 于 2026-12-12 批准（指导中心+支持弹窗轮） |
| `0025_support_admin_short_reply_slice.sql` | `552c34232faa71d10a7ffdb5821af7e5da2758c693091ffd514acadf1261de61` | 6495 | 119 | Admin 短回复：messages body CHECK 6–1200 放宽为 1–1200（重建 messages+attachments+outbox，0022 先例）；用户侧 6–1200 仍由应用层校验；合并代码不自动应用，投生产随 Yi 2026-12-13 工单两修部署，先投迁移再部署 Worker |
| `0026_giftcard_theme_slice.sql` | `f7c9a7e68cfa265352641c4053c105b363d47e9c48224ca9cec1bf68708c7e21` | 7325 | 142 | 礼品卡主题 v1：批次表加主题/包装/动画/特效/音效 id+version 十列 + 快照 JSON + 发布锁定列，存量回填 tech-future v1；合并代码不自动应用，投生产随 Yi 2026-12-13 礼品卡主题后端部署，先投迁移再灰度 Worker |

- 清单外任何文件进入本目录即违规：Staging 应用前须核对目录内容与本清单一字不差
  （含 SHA-256）。改动 0015 / 0023 / 0024 / 0025 / 0026 任何字节（含文件头注释）必须同 PR 更新本表。
- 0023 内容：`platform_support_tickets` 加四列（title 6–100 可空、platform 枚举
  windows/macos/android/ios/other 可空、urgency 枚举 general/urgent/critical
  非空默认 general、contact_email ≤254 可空）+ 1 条 urgency 索引；不改 0015、
  不新增分类、附件不在本片。Worker 代码兼容未投 0023 的旧表结构（读投影默认值、
  无新字段数据的创建照常、带非默认新字段的创建 503 `support_schema_not_ready`
  明确失败不静默丢数据）；推荐顺序仍是先投 0023、再部署 Worker、最后前端发新字段。
  `ALTER TABLE ADD COLUMN` 无 IF NOT EXISTS，每库只能应用一次。
- 0024 内容：`platform_support_tickets` 加两列（related_order_id 1–128 可空、
  related_order_kind 枚举 commerce/recharge 可空）+ 2 条部分索引（related_order_id、
  account_id+related_order_id）；不改 0015/0023、不加 FK（订单表属 money 切片，
  工单须在订单保留期后存活）。归属由应用层在创建时校验：订单行必须存在且
  account_id 与创建者一致，否则拒绝且不落单；不存在与他人订单同返
  400 `related_order_not_found`（无跨账户存在性 oracle）。Worker 代码兼容未投
  0024 的旧表结构（读投影 null、无关联的创建照常、带关联的创建 503
  `support_schema_not_ready` 明确失败不静默丢关联）；推荐顺序仍是先投 0024、
  再部署 Worker、最后前端发 relatedOrderId。`ALTER TABLE ADD COLUMN` 无
  IF NOT EXISTS，每库只能应用一次。
- 0025 内容：`platform_support_messages` body CHECK 由 6–1200 放宽为 1–1200，
  使 Admin 客服回复/内部备注 1–5 字（如「你好」）可落库；用户建单/补充仍由
  应用层 `validateMessageText` 保持 6–1200。SQLite 不能原地改 CHECK，按 0022
  先例重建 messages 及引用它的 attachments/outbox（FK 指向 _v2、子表先删、
  改名回位、索引重建），行逐字复制；重跑整文件仍保行。推荐顺序：先投 0025、
  再部署接受短回复的 Worker（旧 Worker 在放宽后的 CHECK 下照常工作）。
- 0026 内容：`platform_giftcards` 加十二列（theme/packaging/animation/effects/sound
  各 id+version、theme_snapshot_json、theme_locked_at），存量批次回填默认
  tech-future/tech-hologram v1 快照、已发布批次 theme_locked_at=published_at；
  BEFORE INSERT 守卫校验三组目录配对且快照与镜像列逐字段一致，不可变守卫扩展到
  全部主题列+快照（theme_locked_at 只许 NULL→published_at 一次）。旧 Worker 在
  加宽表上靠列默认值照常工作；新 Worker 读新列，必须先投 0026 再灰度。
  `ALTER TABLE ADD COLUMN` 无 IF NOT EXISTS，每库只能应用一次。
- 0015 内容：6 张表（tickets / messages / events / attachments / outbox /
  rate_limits）+ 13 条显式 `CREATE INDEX`（含 1 条部分唯一索引）+
  2 条 `UNIQUE` 约束（`messages(ticket_id, seq)`、`outbox.dedup_key`）+
  0 触发器、0 条 `FOREIGN KEY` 子句（7 处行内 `REFERENCES`）、0 条 `INSERT`。
  DDL 来源为 Phase 0 文档 01 §5，另加 Phase 1 设计同步的
  `close_reason` / `close_reason_detail` 两列（见 0015 文件头）。

## 本地验证（只读内存库，未连任何远程库）

- 2026-12-11 用 Python `sqlite3` `:memory:` 库两次执行 0015 全文：建表/索引成功，
  重跑无害；7 项约束探针（坏 category、坏 status、坏 close_reason、重复 seq、
  短 body、坏 scope、坏 purpose）均被正确拒绝；正向插入（含 `close_reason='duplicate'`、
  两行 `r2_key IS NULL` 附件）成功。
- Worker migration 测试（`workers/control-plane/test/migration.test.mjs`，经
  `test/helpers.mjs` 读取本目录 0015）2026-12-12 在主干 `c814dfc2` 复跑 4/4 通过。
- 注意：本地 SQLite 默认 `PRAGMA foreign_keys = 0`，行内 `REFERENCES` 不强制执行；
  应用层须先查父工单存在（01 文档 §5 末尾已注）。

## 未做的事

- 未在 Staging D1 应用 0015；未在任何远程库建表；未碰生产库。
- Staging 实际应用是 Staging 写入，须先完成 B-02、B-03 核验并取得批准
  （裁决 §四），不在本目录落地范围内；配置与清单就绪不等于已应用。
- 未改 `wrangler.staging.jsonc`、`policy.json`、`check.mjs`：三者现状已一致，
  本轮只核验、不动配置与安全策略。
