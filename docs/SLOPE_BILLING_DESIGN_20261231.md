# 斜率入账设计（2026-12-31，Yi 批准「开始走斜率入账吧」）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: slope_billing_design
  superseded_by: null
  last_verified_at: 2027-01-01
  production_authority: false
```

Risk: A（计量扣额路径 + migration）。本 PR 只施工影子账与灰度
开关，**不合并、不部署、不开灰度**；合并/部署/开影子/开强制
每一步另等 Yi 点头。

## 背景

动态成本倍率已部署（Worker v214）：锚 1.20，控制倍率 m_ctl
日本约 1.233 黄档，只内部统计、不扣用户。本设计把 m_ctl
斜率入账到用户流量：实际使用 × m_ctl 计入套餐额度。

## 核心决定：原始账永不膨胀

`platform_usage_samples` / `platform_usage_rollups` 保持原始
字节。观测倍率 m_obs = 节点出口 / 用户账、累计差额 D 都以
原始账为分母；若把汇总改成入账字节，m_obs 会被压向 1.0、
D 双重计算，控制律失效。入账字节只进新账本
`platform_slope_billing_ledger`（migration 0047），每条计量
样本至多一行（sample_id 唯一，继承样本幂等）：

- `shadow`：影子入账，用户扣额不变；
- `enforce`：差额（extra_bytes）计入配额；
- `reversal`：冲正行，extra 为负，原行不改不删。

配额判定（quotaView）、节点供给停用判定
（quotaExhaustedEntitlements）、订阅渲染停供门
（subscription-runtime usageForTenant，含
subscription-userinfo 按入账口径）、用量页 totalBytes
四处口径一致：原始周期用量 + 本周期 enforce/reversal
差额之和。shadow 行永不计入停供。
账本行按写入时的周期起点盖戳，跨周期不串账。

## 灰度开关（默认关）

- `SLOPE_BILLING_MODE=off|shadow|enforce`，未设/非法一律 off。
- `SLOPE_BILLING_ALLOWLIST`：enforce 只对名单内账号生效
  （逗号分隔 account id；`*` 为显式全量，空名单 = 谁都不
  强制）。名单外账号在 enforce 模式下继续记 shadow，
  对比报表保持完整。
- enforce 无真实控制倍率行（未对账/0045 前）时降级为锚
  1.20 的 shadow（multiplier_source=anchor_fallback），
  绝不按编造系数扣用户。
- enforce 只认新鲜 green/yellow 控制行：multiplier_status
  为 frozen/red、或 beijing_day 距样本北京日超过 2 天
  （含未来日期）时一律降级 shadow（按持有系数记报表、
  不扣额），公示文案同步说未生效。超红冻结不入账、
  先告警（Yi 口径）。
- 系数入账前量化到三位小数，公示与入账同精度：
  1.233 入账就公示 ×1.233，不出现公示 ×1.23 实扣
  ×1.233 的对不上。
- 0047 未应用时全链路降级为现状：计量只写原始账、配额只
  读原始账、Admin 报表 not_collected。斜率故障不许拖垮
  计量（账本表探针带缓存，部署窗口自愈）。

## 影子账先行与差额报表

建议顺序：部署（mode=off）→ 开 shadow 至少一个完整对账
周期 → 看差额报表 → Yi 点头后 allowlist 小流量 enforce →
再议全量。

报表：`GET /api/admin/platform/metering/slope-billing`
（ops.read/node.read，与倍率页同门），并随 ops-alerts/health
以 `slopeBilling` 搭车返回（relay 函数上限的既有绕法）。
按北京日 × kind 给 raw_gb（实际扣额基准）、billed_gb
（影子/强制入账量）、extra_gb、extra_ratio（差额率）、
样本数、账号数、平均系数；含 mode 与 allowlist_size。
shadow 行随样本 45 天保留期清理；enforce/reversal 是计费
事实，永不清理。

## 用户可见口径文案

套餐页（catalog offers 顶层 `slopeBilling`）与用量页
（/me/usage 顶层 `slopeBilling` + 每权益 rawTotalBytes /
slopeExtraBytes 拆分）明示系数与生效状态，前端渲染另行
施工。文案口径：

- 生效时：「流量系数 ×1.233。套餐流量按系数 ×1.233 计入
  额度：实际使用 1 GB 计 1.233 GB。系数随节点实际成本
  动态调整，调整会在用量页提前公示，已计入的流量不追溯
  重算。」（英版同步在 slopeBillingDisclosure。）
- 未生效（off/shadow）时明说：「公示系数 ×1.233 为节点
  成本参考值，尚未生效；当前按 ×1.00（1:1）计量。如未来
  启用，会提前公示生效时间与系数。」提前公示不等于已扣。

## 回滚

1. 关开关：`SLOPE_BILLING_MODE=off`，新样本立即回 ×1.0，
   无需部署、无需改数据。
2. 已入账差额两种处理，运营时二选一：
   - 不追溯（默认）：已 enforce 的差额留在本周期账上，
     下周期自然归零；文案已承诺不追溯重算，与此一致。
   - 冲正：`reverseSlopeBillingRows()` 按权益（可限定
     周期/行 id）写 reversal 行抵消，幂等、原行保留、
     可审计。Admin 冲正入口（写门 + fresh MFA）未在本 PR
     接线，开 enforce 前补齐或走受控脚本。

## 开 enforce 前的门（未做项）

- 前端套餐页/用量页渲染 slopeBilling 文案并真机目视；
- Admin 差额报表前端展示（数据已随 health 返回）；
- Admin 冲正入口接线（写门 + fresh MFA + 审计）；
- 其余展示口径复核（giftcard/admin 用量等只读展示是否
  同步入账口径，逐个确认，不默认改）；
- shadow 报表至少一个完整周期、差额率与预期（m_ctl−1）
  对得上，Yi 看过报表再点头开 allowlist；
- 部署顺序：D1 bookmark → 应用 0047 → 部署 Worker
  （mode 保持 off）→ 验 health slopeBilling=empty →
  再开 shadow。

## 验证

`test/slope-billing.test.mjs`：开关默认关/非法关、
名单语义、取整/三位小数量化与垃圾系数拒绝、文案
生效/未生效同精度、shadow 记账不扣额且原始账不变、
重放幂等、enforce 只扣名单内、无控制行降级锚影子、
frozen/red/过期控制行降级影子、off/0047 前降级、
冲正抵消且幂等、差额报表、Admin 门禁、shadow 清理
而 enforce 保留。订阅停供门在
`test/subscription-takeover.test.mjs`：raw 未超限、
enforce 差额推过限额即 quota_exhausted，shadow 不停供。
相邻：cost-multiplier + business-subscription-metering
21/21，metering-health + ops-alerts 38/38，
business-read-routes 14/14。

## 修订（2027-01-01）：基础/修正拆分——基础倍率永不停

Yi 定案（2027-01-01）：「基础倍率是不能停的」。生产 frozen
存量状态暴露了原不变量 3 的问题：整单降级影子把基础层
（锚 1.20）也停了。本修订把入账倍率拆成两层，逐字执行
Yi 定法：

- **基础层 = 锚 1.20**：enforce 下恒定真入账，在有新鲜
  对账判定的任何状态（绿/黄/红/frozen）都不冻结（测量
  缺失的 stale/insufficient 例外见下）；
- **修正层 = 控制倍率 − 锚**（当前 +0.028）：随判定走。
  绿：全量真入账，控制按既有斜率规则调整；黄：全量真
  入账，但控制律修正只许向锚收敛、不许扩大（cost-
  multiplier.mjs 黄档方向钳制）；红/frozen：修正层暂停
  加计、转 shadow 记账，基础层继续真入账；新对账回到
  黄档以内，修正层自动恢复加计（门控在最新对账行状态，
  不锁存）。

账本（migration 0051）：`platform_slope_billing_ledger`
加三列 `base_extra_bytes` / `correction_extra_bytes` /
`correction_state`（enforced/shadow/none）。拆分行仍是
一行/样本：kind='enforce'、`extra_bytes` 只含基础差额
（额度口径不变，enforcedExtraBytes 无需改），修正差额
记在 correction_extra_bytes 且 correction_state='shadow'，
**不进 extra_bytes、不进 enforce 累计**——红档期修正差额
不计入已入账差额。两个累计量不要混称：对账 D
（`cumulative_gap_bytes`，控制律积分）按构造不吸收任何
账本差额，其 frozen 日不累计行为按现行保持、本修订不动；
基础差额是真入账差额，正常计入 enforce 累计
（extra_bytes 之和）。历史行不回改：0051 前的行三列默认
0/0/'none'，归属为未拆分历史。

**不追补**：本修订上线前冻结期被停掉的基础部分不追补、
不冲正，账本不产生任何追补行；从上线日起算干净。上线时
生产仍是 frozen（2026-12-31 对账观测 1.4649、控制
1.2277）：上线后 frozen 状态下新样本立即按基础层真入账、
修正层继续影子，直到新对账判档变化——此迁移有定向测试
覆盖。

模式语义不变：off/shadow 行为零变化（shadow 行照旧记
全量 would-be，仅多记拆分归属列）；本修订只改 enforce 下
red/frozen 的行为。过期（stale）绿/黄行与
insufficient_sample 仍整单影子（无新鲜测量，基础层所依
据的对账行本身不可信时不入账——与 red/frozen 的区别是
red/frozen 是新鲜对账的判定结论，stale 是测量缺失）。

部署顺序：D1 bookmark → 应用 0051 → 部署 Worker →
Admin 前端（倍率卡文案：冻结时显示「基础入账中 · 修正
已冻结」）。回滚：promote 上一版 Worker 即恢复旧口径
（拆分行 extra_bytes 只有基础差额，旧版 quota 读取仍
正确；0051 三列留置无害）。Admin 仓独立 PR 同步文案。
