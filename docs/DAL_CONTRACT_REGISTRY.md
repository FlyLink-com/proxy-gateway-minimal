# DAL 契约与实现登记（Stage 2 S2-B）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: dal_contract_registry
  superseded_by: null
  last_verified_at: 2026-12-11
  production_authority: false
```

Stage 2 把 Worker 与旧 Server 之间的数据访问收进同一份业务契约：Worker 侧用
D1 Repository 实现，旧 Server 侧暂用 SQLite Repository 适配器实现，方法名、
参数与返回形状一致（D1 方法异步、SQLite 方法同步，`await` 对两者都成立）。
契约本身不含 SQL，见 `shared/domain/dal/repository-contracts.mjs`
（`DAL_CONTRACT_VERSION = "2026-12-11.s2b"`）。

规则（S2-B 定稿）：

- 两种方法形态：(1) 执行方法——一个原子单元（D1 一次 `db.batch`；SQLite
  一次 `db.transaction`）；(2) 语句构造方法（`build*Statements`）——纯函数，
  返回 `{ sql, args }[]` 描述符 + 生成的引用，调用方在自己的单次原子批里
  执行。构造方法只在操作必须与调用方特有的语句拼进同一批时存在
  （钱包 credit、推荐 accrual）。构造方法不拿句柄、不碰数据库。
- 仓储不判断任何门/标记。调用方把完整的 guard 表达式以
  `guardSql`/`guardArgs` 传入（隔离标记在内）。D1 侧调用方传 epoch-fenced
  句柄；SQLite 适配器每次写前先调 `assertWritable`。
- 契约行形状用 D1 列名转 camelCase；SQLite 适配器把自己的改名列映射到
  同一键。Worker D1 与 Server SQLite 之间只有 5 处列名不同
  （`DAL_COLUMN_MAPPING`）：`idempotency_key_digest` →
  `idempotency_key`（两张 operation receipts 表）、`lease_token_hash` →
  `lease_token`（fulfillment commands）、`create_idempotency_key_digest` →
  `create_idempotency_key`（payment orders）、`event_dedupe_key_digest` →
  `event_dedupe_key`（payment receipts）。
- 契约测试：`workers/control-plane/test/dal-contract.test.mjs`（5 个新建
  仓储，双后端）、`workers/control-plane/test/dal-existing-contract.test.mjs`
  （4 个已有仓储的缺口）；fixture 见
  `workers/control-plane/test/dal-fixture.mjs`（Miniflare 本地 D1 +
  better-sqlite3 `:memory:`）。

## 1. commerce（新建）

- D1：`workers/control-plane/src/repositories/commerce-repository.mjs`
- SQLite：`server/services/platform/repositories/commerce-repository.mjs`
- 表：`platform_coin_commerce_orders`、`platform_coin_commerce_quotes`、
  `platform_coin_commerce_order_events`、
  `platform_coin_commerce_operation_receipts`、
  `platform_coin_commerce_fulfillment_commands`、
  `platform_coin_commerce_fulfillment_receipts`、`platform_payment_orders`、
  `platform_payment_receipts`
- 方法（双后端同名）：`findOrderByRef`、`findPaymentOrderByRef`、
  `findFulfillmentCommandByRef`、`markOrderEntryReady`、
  `releaseCommandLease`、`failCommand`
- 接线（Worker 真实调用点）：
  - `workers/control-plane/src/commerce/recharge-referral-refund-isolated.mjs`
    `obtainEntryAndMarkReady` → `markOrderEntryReady`（receipt INSERT 有
    guard、order UPDATE 按原设计不设 guard；调用方重读订单、非
    `entry_ready` 即 fail closed）。
  - `workers/control-plane/src/commerce/checkout-entitlement-scheduler-isolated.mjs`
    `releaseLease` → `releaseCommandLease`；`failCommand` →
    `failCommand`（事件引用确定性生成，`event_` + sha256，不可重复）。
- 未动：`createRechargeOrder` 的 payment-order INSERT 仍在原地（后续工作）。

## 2. wallet（新建）

- D1：`workers/control-plane/src/repositories/wallet-repository.mjs`
- SQLite：`server/services/platform/repositories/wallet-repository.mjs`
- 表：`platform_coin_wallets`、`platform_coin_lots`、
  `platform_coin_ledger_entries`、`platform_coin_holds`、
  `platform_coin_hold_allocations`、`platform_coin_operation_receipts`、
  `platform_coin_credit_origins`
- 方法（双后端同名）：`findWalletByAccount`、`findLotByRef`、
  `findOperationReceiptByRef`、`buildCreditStatements`（语句构造方法）
- 接线（Worker 真实调用点）：
  - `recharge-referral-refund-isolated.mjs` `walletOf` →
    `findWalletByAccount`（调用方保留 active 状态拒绝；返回行按本文件
    既有用法重拼为 `wallet_ref`/`version` 原始形状——settle/reverse/
    clawback/refund 四处内联钱包 SQL 不动）。
  - 同文件两处 credit 调用点（支付回调 credit、
    `accrueReferralIsolated`）的本地 `creditStatements` 工厂已删除，改
    用 `buildCreditStatements`；调用方把描述符经本地 `s()` 映射进同
    一 epoch-fenced 批，并把隔离 marker 拼进 `guardSql`、
    `sourceDigest: digest("credit_origin", sourceRef)` 显式传入。
- 未动：settle/reverse/refund/clawback 的内联钱包 SQL 仍在原地
  （只动了 credit 工厂）。

## 3. subscription（新建）

- D1：`workers/control-plane/src/repositories/subscription-repository.mjs`
- SQLite：`server/services/platform/repositories/subscription-repository.mjs`
- 表：`platform_entitlements`、`platform_issuance_requests`、
  `platform_issued_subscription_links`、`platform_portal_access_requests`、
  `platform_portal_edge_credentials`、`subscription_tenants`、
  `subscription_temp_links`、`subscription_artifacts`
- 方法（双后端同名）：`findEntitlementById`、
  `createEntitlementIfAbsent`、`findLatestActiveEntitlementEnd`、
  `findPromotableBindings`、`rebindAccessRequestEntitlement`、
  `rebindIssuanceEntitlement`、`extendTenantAndAccessRequestExpiry`
- 接线（Worker 真实调用点，均在
  `checkout-entitlement-scheduler-isolated.mjs`）：
  - `processFulfillmentCommandIsolated` 的 queued-plan `MAX(valid_until)`
    查询 → `findLatestActiveEntitlementEnd`；entitlement INSERT →
    `createEntitlementIfAbsent`（guard = lease guard + marker guard）；
    tenant/access 延期批 → `extendTenantAndAccessRequestExpiry`。
  - `promoteQueuedEntitlementsIsolated` 的 promotable SELECT →
    `findPromotableBindings`；两处 UPDATE →
    `rebindAccessRequestEntitlement` / `rebindIssuanceEntitlement`
    （调用方保留 `no such table` 容忍）。注意：原来两处 rebind 在同一
    gated 批里，现为两次 gated 调用；混合缺表（access_requests 在、
    issuance_requests 不在）理论上不可达——issuance_requests 在基础
    迁移里，access_requests 缺失时 SELECT 已先 fail closed。
- 延期：Worker 侧 D1 tenant/temp-link/artifact 全量仓储未建；新仓储只
  经 `extendTenantAndAccessRequestExpiry` 覆盖租户与访问请求延期。
  Server 全量 store 仍在 `server/services/subscriptions/repository.mjs`。

## 4. referral（新建）

- D1：`workers/control-plane/src/repositories/referral-repository.mjs`
- SQLite：`server/services/platform/repositories/referral-repository.mjs`
- 表：`platform_referral_profiles`、`platform_referral_bindings`、
  `platform_referral_touches`、`platform_referral_accruals`、
  `platform_referral_events`、`platform_referral_origins`、
  `platform_referral_policies`
- 方法（双后端同名）：`findProfileByAccount`、`createProfileIfAbsent`、
  `recordTouch`、`findAccrualByAccount`、`findBindingByAccount`、
  `findFirstCreditedOrder`、`findPolicyEffectiveAt`、
  `buildAccrualStatements`（语句构造方法）、`recordPolicyMissingAccrual`
- 接线（Worker 真实调用点）：
  - `workers/control-plane/src/referral-entry-routes.mjs`
    `handleCreateReferralLink` 的 profile 读/建 → `findProfileByAccount`
    / `createProfileIfAbsent`；`handleReferralTouch` 的 touch INSERT →
    `recordTouch`（返回 changes 数，`!== 1` 即无 cookie 重定向）。
  - `recharge-referral-refund-isolated.mjs` `accrueReferralIsolated`
    的四处读 → `findAccrualByAccount` / `findBindingByAccount` /
    `findFirstCreditedOrder` / `findPolicyEffectiveAt`；无 policy 分支
    → `recordPolicyMissingAccrual`；主批的 origin + accrual + event
    三句 → `buildAccrualStatements`，与 credit 描述符拼进同一批。

## 5. metering（新建）

- D1：`workers/control-plane/src/repositories/metering-repository.mjs`
- SQLite：`server/services/platform/repositories/metering-repository.mjs`
- 表：`platform_usage_rollups`、`platform_usage_counter_cursors`、
  `platform_quota_counters`、`platform_edge_agent_leases`、
  `platform_edge_apply_receipts`、`platform_edge_desired_state_notifications`、
  `platform_usage_samples`
- 方法（双后端同名）：`moveRollupEntitlement`、`findRollupByAccount`、
  `findQuotaCounter`
- 接线（Worker 真实调用点）：`checkout-entitlement-scheduler-isolated.mjs`
  `promoteQueuedEntitlementsIsolated` 的 rollup UPDATE →
  `moveRollupEntitlement`（调用方保留 `no such table` 容忍）。
- 未动：其余 metering 写仍在 S1 文件
  `subscription-metering-isolated.mjs`（`index.mjs` prune tick 委托给它），
  本批不碰。

## 6. account（已有）

- D1：`workers/control-plane/src/repositories/account-repository.mjs`
- SQLite：无适配器（契约测试只跑 D1）
- 表：`platform_accounts`
- 方法：`findById`、`listDirectory`
- 本批补的契约测试：cursor 分页 walk、非法 limit/status 报错、构造器
  校验。

## 7. agent（已有）

- D1：`workers/control-plane/src/repositories/agent-repository.mjs`
- SQLite：无适配器（契约测试只跑 D1）
- 表：`agent_api_credentials`、`agent_request_nonces`、
  `agent_credential_events`
- 方法：`findCredential`、`consumeNonce`、`recordAuthenticatedRequest`、
  `expireOverlap`、`beginRotation`、`revokeAfterRotation`、
  `clearRotationException`、`revokeForLeak`
- 本批补的契约测试：`consumeNonce`（重放 + 过期清理）、
  `recordAuthenticatedRequest`（overlap 确认、认证中吊销）。

## 8. challenge（已有）

- D1：`workers/control-plane/src/repositories/challenge-repository.mjs`
- SQLite：无适配器（契约测试只跑 D1）
- 表：`platform_portal_second_factor_challenges`、
  `platform_write_idempotency_keys`
- 方法：`findIdempotencyRecord`、`issueChallengeAtomically`
- 本批补的契约测试：`findIdempotencyRecord` 命中/未命中。

## 9. identity-binding（已有）

- D1：`workers/control-plane/src/repositories/identity-binding-repository.mjs`
- SQLite：`server/services/platform/d1-identity-binding-repository.mjs`
  （S2-B 前已有的 Server 镜像）
- 表：`platform_identity_bindings`
- 方法：D1 与 SQLite 共有 `findCandidates`、`resolve`、`createActive`、
  `revoke`；SQLite 另有 Server 专属 `deleteForAccount`（无 D1 对应）。
- 本批补的契约测试：双后端同一场景、同一结果；D1 与 Server 镜像只
  在共享 issuer 子集（portal/admin）上可比——D1 表 CHECK 只放行
  portal/admin，`cognito-portal` 由 Server 镜像拒绝
  （`identity_binding_issuer_invalid`）。

## 本批之外

- 退款（refunds）不在 S2-B 范围内。
- 阶段 3、旧 Server 退役、生产部署均不在本批范围内。
