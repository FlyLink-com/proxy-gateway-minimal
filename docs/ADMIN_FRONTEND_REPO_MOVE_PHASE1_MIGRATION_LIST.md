# Admin 前端 Phase 1 待移植清单（方案 B：主仓 admin/ 为种子新建私有仓 gccltd/flylink-admin）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: admin_frontend_repo_move_phase1_migration_list
  superseded_by: null
  last_verified_at: 2026-12-12
  production_authority: false
```

- 基线：主仓 `FlyLink-com/proxy-gateway-minimal` 主干 `ea665bb2`（2026-12-11T14:17:17Z）；快照 `gccltd/gccwebos-admin-local` fix 分支尖 `8d00c8b3`（2026-10-23T14:09:48Z）。
- 逐文件裁决表：`docs/ADMIN_FRONTEND_REPO_MOVE_PHASE1_DECISION_TABLE.md`（112 行：内容不同 65、仅快照有 26、仅主仓有 21；内容相同 271）。
- 状态：对齐完成，待评审。本清单只含文档与种子组装说明；**不含任何 Admin 代码改动**，Admin 代码冻结继续有效。
- Phase 3（建仓）与 Phase 5（部署切换）不在本清单授权内，另按门禁走。

## 1. 种子组成（Phase 3 组装时照此执行）

新仓 `gccltd/flylink-admin`（私有）种子 = 主仓 `admin/` 在 `ea665bb2` 的全量 357 个文件（扁平化到仓根，即去掉 `admin/` 前缀；与 `gccltd/flylink-web-portal` 的扁平化迁移先例一致），外加以下两项：

| 项 | 来源 | 说明 |
|---|---|---|
| `scripts/verify-admin-build.mjs`、`scripts/verify-portal-build.mjs`、`scripts/verify-public-site-build.mjs` | 主仓 `scripts/` 在 `ea665bb2` 的版本 | 快照 fix 分支 vendoring 的三脚本中，后两者与主仓逐字节相同；`verify-admin-build.mjs` 主仓版更新（含 Cognito 池/客户端标识与 PRIVATE_KEY_MARKERS 校验），以主仓版为准，不用快照版（快照版校验的是已退役的 BWH `/api/admin-auth/*` 端点）。 |
| 1 处补丁：`src/test/third-party-admin-contract-integration.test.ts` 加 fix 分支的 skipIf 守卫 | 快照 fix 分支 `8d00c8b3`（`describe.skipIf(!backendFixtureAvailable)`，16 行） | 新仓无 `server/` 树，该套件依赖的 4 个后端模块（`portal-totp-verifier.mjs`、`third-party-subscription-migrations.mjs`、`third-party-subscription-store.mjs`、`third-party-subscription-render.mjs`）不在场；无此守卫该套件在新仓必失败。这是种子唯一的快照侧代码输入。 |
| 新 README + `.gitignore` | 新写（Phase 3） | README 写明“不放生产配置与真实数据”、Portal/官网代码为冻结镜像及权威仓地址；`.gitignore` 取两边并集：`node_modules/`、`dist/`、`dist-portal/`、`dist-portal-web/`、`dist-site/`、`coverage/`、`.vite/`、`.vercel/`、`.proxy-gateway/`、`.env`、`.env.*`（留 `!.env.example`）、`*.sqlite`、`*.sqlite-journal`、`*.log`。 |

历史保留（D2）：`git subtree split` 保留主仓 `admin/` 历史（推荐）；扁平化路径改写随 split 一起做。快照的 2 提交历史不带入新仓历史（快照归档保留，见 §5）。

## 2. 冻结镜像：Portal / 官网代码（D5 裁决）

**裁决：主仓 `admin/` 内的 Portal 与官网代码不作为 Admin 代码搬入新仓；随种子原样带入，但定性为冻结镜像（frozen mirror），权威仓在别处；新功能一律去权威仓，`flylink-admin` 只接受安全修复的反向移植。**

核实依据（2026-12-12 现查）：

- `gccltd/flylink-web-portal` README 首段即声明源权威（W-001，2026-12-10）：“this repository is the sole source authority for the Web Portal. The legacy portal under `admin/` in `FlyLink-com/proxy-gateway-minimal` is frozen for new portal features and serves only as a porting source.”其 `docs/source-authority.md` 完整登记：营销站 → `gccltd/gccwebos-site`；Web Portal → `gccltd/flylink-web-portal`；Mobile Portal → `gccltd/gccwebos-mobile`；核心控制面 / Admin / BFF → `FlyLink-com/proxy-gateway-minimal`。冻结源只接受安全修复；仍需的修复须移植到权威仓。
- 该仓 HEAD `9527f2b`（2026-12-12）比主仓基线新；与主仓 `admin/src` 共享 108 个同名文件，其中 55 个逐字节相同（含 `portal-entry.ts`、`email-masking.ts`、`secure-idempotency-key.ts`、`user-portal-local.ts`、`user-portal-parsers.ts`、`user-registration-page.tsx`），53 个已分歧（例如 `user-portal-http.ts`：web-portal 68,604 B、主仓 57,414 B；`portal-cognito-auth.ts`：17,264 B 对 12,449 B）。分歧是权威仓在向前走，不是 `flylink-admin` 要再造第三份拷贝的理由。
- 种子不能直接剔掉这部分代码：`src/App.tsx` 静态 import `UserPortalPage` 与 `CompanySitePage`（内嵌预览路由），Admin 入口可达 154 个文件，其中 51 个同时为 Portal 入口可达；只有 `src/portal-main.tsx` 与 `src/site-main.tsx` 两个文件是 Portal/官网入口独有。剔除即破坏 `npm run build`（`tsc --noEmit && vite build`）与已部署产物（Phase 0 已证线上 bundle 即主仓 `6cccaa0a` 的 Admin 构建产物，含内嵌页）。

冻结镜像范围（主仓 `admin/` 内 108 个文件）：`src/features/user-portal/**`（55）、`src/features/company-site/**`（1）、`src/portal-main.tsx`、`src/site-main.tsx`、`src/portal-static-preserve.css`、`portal/`、`portal-web/`、`site/`（6）、`vite.portal*.config.ts`、`vite.site.config.ts`、`vite.portal-web.config.ts`、`vite.portal.local-api-validation.config.ts`（4）、Portal/官网/广告测试 42 个；另有 4 个广告共享文件（`ads-attribution*.ts*`、`ads-consent-preference-panel.tsx`、`ads-consent.css`）为三端共用，同样只接受安全修复。

后续（Phase 3 另议，需 Yi 定）：是否把 `App.tsx` 的内嵌 Portal/官网路由解耦，使 `flylink-admin` 成为纯 Admin 仓。那是一次代码改动 + 部署行为变化（`/portal`、`/portal/register` 的 rewrite 指向），不在本次对齐授权内，不随种子静默做。

## 3. 移植 backlog（不进种子，Phase 3 后按项立 PR）

### 3.1 Group R — 用户注册分析功能（PORT，14 个快照独有文件 + 7 处不同文件补丁，有条件）

快照独有的用户目录工作（2026-10-22 工作区 `admin-user-directory-email-20261022` 的核心产出）：邮箱列（240px，可排序/复制）、可拖列宽、注册增长图（bar/line）、分享/自然归因、按日注册详情钻取、commerce 透镜、趋势板、62 KB `.aum-*` 样式。主仓版把这套功能简化/丢掉了：`admin-user-monitor-client.ts` 删了 `registrations()` 与 attribution、`use-admin-user-monitor.ts` 删了 `loadRegistrations`/`applyChartSpan`、工作台删了邮箱列与图表板块、样式从 62,222 B 缩到 5,603 B、`.aum-*` 选择器在主仓树内 0 处残留。

文件（14）：`src/pages/admin-user-monitor-view.ts`、`admin-registration-detail.tsx`、`admin-registration-bars.tsx`、`admin-registration-insight.tsx`、`admin-chart-range.tsx`、`admin-chart-tooltip.tsx`、`admin-composition-donut.tsx`、`admin-dashboard-commerce.tsx`、`admin-metric-card.tsx`、`admin-trend-board.tsx`、`admin-trend-metrics.ts`、`admin-quiet-swap.ts`、`src/test/admin-registration-detail.test.tsx`、`src/test/admin-user-monitor-view.test.ts`。
补丁（7 处不同文件）：`src/app/admin-user-monitor-client.ts`、`src/app/use-admin-user-monitor.ts`、`src/pages/admin-user-monitor-workspace.tsx`、`.styles.css`（只补被搬板块所需规则）、`src/test/admin-user-monitor-client.test.ts`、`src/test/admin-user-monitor-workspace.test.tsx`、`src/pages/admin-operations-shell.tsx`（仅 `autoStart={!isPreview}` 一行）。

**两个前置，缺一不可，移植前须先定：**

1. **服务端接口不存在**：快照前端调 `GET /api/admin/platform/user-monitor/registrations?from&to&kind&day`。主仓 BWH server（`server/routes/admin-user-monitor.mjs`，`ea665bb2`）只有 growth、accounts、accounts/:id/coins、accounts/:id/traffic 四路；Worker（`workers/control-plane/src/admin-backend-routes.mjs`）同样无 registrations 路由；`shareCount`/`organicCount`/`attribution` 在服务端代码中 0 命中。只搬前端必调 404。移植须先立服务端项（BWH 或 Worker 新路由 + 回归测试），或改取 main 现有 growth/accounts 端口重做归因（等于重做功能）。
2. **邮箱可见裁决**：快照功能展示用户全邮箱（排序/复制/按邮箱钻取）；主仓 12 月方向相反，新增 `email-masking.ts`（脱敏）且 Portal 侧已用。Admin 台是否可显全邮箱，须 Yi 一句话定。默认：移植版只显脱敏邮箱，全邮箱展示须单独批准。

### 3.2 不移植（DROP，12 个快照独有文件）

| 组 | 文件 | 理由 |
|---|---|---|
| BWH 认证（3） | `src/app/admin-auth-client.ts`、`src/test/admin-auth-client.test.ts`、`src/test/admin-auth-feedback.test.tsx` | BWH 密码 + TOTP 会话客户端；主仓已以 Cognito 登录（`admin-cognito-auth.ts`，SRP + newPassword + totpSetup/totp）全面取代，线上产物即 Cognito 版；BWH 直连登录已退役。main 的 `admin-auth-boundary.tsx`（Cognito 版）与测试已覆盖等价行为。 |
| 设计预览壳（9） | `src/pages/admin-designed-shell.tsx`、`admin-designed-preferences.ts`、`admin-local-mirror-panel.tsx`、`src/app/admin-local-mirror-client.ts`、`src/user-monitor-preview-main.tsx`、`user-monitor-preview.html`、`vite.user-monitor-preview.config.ts`、`src/test/admin-designed-shell.test.tsx`、`src/test/admin-designed-preferences.test.ts` | 三模预览壳（sample/mirror/live，:4199）。main 已有 `admin-fixture-preview` 样例预览与 production-baseline 对比壳；live/mirror 两模依赖已冻结的 BWH 直连与已退役的 BWH 密码登录，且唯一挂载的镜像面板上游（D4）已裁丢弃。日后如需本地预览壳，须基于 Cognito + D1 读路径重建，不原样搬。 |

## 4. D4 裁决：`server/services/platform/admin-local-mirror.mjs` — 丢弃

**裁决：不带进前端仓，也不移入主仓 `server/`。随快照归档保留，不删除。**

理由：(1) 它是服务端模块（`better-sqlite3`，在本机建 `.proxy-gateway/admin-local-mirror.sqlite`），不是前端代码；(2) 上游是本机回环 BWH 管理 API（`pullAccounts`/`pullEntitlements` 等经 fetcher 拉取），BWH 在 C1（2026-12-11）后已冻结、生产写权属 D1，其上游数据按设计就是 stale 的；(3) 主仓 `server/`、`admin/src`、`workers/` 内 0 处引用；(4) 唯一消费方是快照独有的预览壳与镜像面板（§3.2 已 DROP）。快照 README 自述其路径为仓根 `.proxy-gateway/admin-local-mirror.sqlite`，与 `.gitignore` 的 `.proxy-gateway/` 覆盖一致，无外泄残留。

## 5. Phase 2 清理准备（本轮已做，供 Phase 3 复用）

- **密钥扫描（gitleaks 8.28.0）**：快照整树（fix 尖）7 命中、主仓 `admin/` 整树 5 命中、快照 git 全历史（2 提交）7 命中，**全部 adjudicated 为误报，无真实密钥**：(a) `ADMIN_FIGMA_FILE_KEY`（`oZuKNtGPhP6oOQ0MSzpfvn`）是 Figma 文件公开 key，用于拼 `figma.com/design/` 链接；(b) `portal-current-resource-client.test.ts` 内的 4 处 UUID 是测试固件里的合成 `idempotencyKey`；(c) `verify-admin-build.mjs` 内的 `-----BEGIN PRIVATE KEY-----` 等 7 串是 `PRIVATE_KEY_MARKERS` 拒检清单的字面量（校验构建产物是否含有私钥，找到即判失败），主仓版脚本同样含有该清单。**无须轮换。** 主仓 `admin/` 全历史（347 提交，6.48 MB，10 分 41 秒）扫描完成：5 命中，与整树扫描的 5 处完全相同（4 处测试固件 UUID，首现于 `fbe95b43` 2026-08-15；Figma key 首现于 `e4c042c0` 2026-06-22），无新增命中。结论：两边源码 + 全部历史均无真实密钥，无须轮换。
- **测试固件逐条审读**：`JBSWY3DPEHPK3PXP`（`JBSW Y3DP EHPK 3PXP`）是 RFC 6238 附录 B 公开测试向量（"12345678901234567890" 的 base32），两边测试共用，非真实 TOTP 种子；`secret-passphrase`、`register-passphrase-1`、`synthetic-*`、`acct_test`、`admin_session_test` 均为合成值；邮箱固件全为 `*.example.test` / `*.example.com`；非测试源码内无密码字面量。树内无 `.env`、`.pem`、`.key`、credentials 类文件，无 `.sqlite` 文件。
- **`.gitignore` 审计**：新仓取并集（见 §1），`.env*`、`*.sqlite`、dist 产物、`.proxy-gateway/`（本地镜像库目录）均在列。
- **冻结**：在途 Admin 相关开放 PR #1027、#892、#798、#797、#793、#787 冻结期内不合入（Phase 0 已列）；本清单与裁决表是文档 PR，不含代码改动。

## 6. 待 Yi / 评审定的事项

1. Group R 是否移植（§3.1），以及邮箱可见裁决（全邮箱 vs 仅脱敏）。若不移植，14 + 7 项关闭，快照归档即唯一留存。
2. D5 后续：是否解耦 `App.tsx` 内嵌 Portal/官网路由（Phase 3 另议）。
3. D2：`subtree split` 保留主仓 `admin/` 历史（本清单推荐） vs 导出快照丢历史。
4. Phase 3 建仓与 Phase 5 切换窗口另按门禁走；本次 PR 只合入本文档与裁决表。
