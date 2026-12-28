# User Notifications（消息通知）后端契约与运维顺序

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: user_notifications_backend_contract
  superseded_by: null
  last_verified_at: 2026-12-28
  production_authority: false
```

2026-12-28 通知工程后端。代码在 `workers/control-plane`：
migration `0038_user_notifications_slice.sql`、路由
`src/notification-routes.mjs`、仓储
`src/repositories/notification-repository.mjs`、写门
`src/notification-write-gate.mjs`、事件文案
`src/notification-events.mjs`、Admin 能力
`src/notification-capabilities.mjs`、relay 白名单
`src/relay-money-entry.mjs`（kind `notification_read` /
`notification_write` / `notification_admin_write` /
`notification_internal_write`）。

## 客户端契约（冻结）

账号只从 token 解析（Cognito portal 绑定或 `fldt_` 桌面会话，
`authenticatePortalAccount`），请求里不带账号。

- `GET /v1/me/notifications?limit=&cursor=&platform=&appVersion=&versionCode=`
  → `{ notifications: [{ id, kind, titleZh, titleEn, bodyZh, bodyEn,
  actionType, actionRef, actionUrl, appVersion, versionCode,
  downloadUrl, createdAtMs, read }], nextCursor, unreadCount }`
  keyset 分页（`createdAtMs` 倒序），`limit` 1–100 默认 20。
- `GET /v1/me/notifications/unread-count?platform=&appVersion=&versionCode=`
  → `{ unreadCount }`
- `POST /v1/me/notifications/:id/read`、`POST /v1/me/notifications/read-all`
  → `{ ok: true, unreadCount }`。两个 POST 接受同样的
  `platform/appVersion/versionCode` 视图参数（query 或 JSON body），
  返回的 `unreadCount` 与列表同口径；`read-all` 只标记当前视图
  可见的行。
- `platform`：`windows | macos | android | web`。不带 `platform`
  时 fail-closed：只看个人通知 + 全局公告，看不到版本条目和
  平台公告。客户端应始终带 `platform`。

可见性（服务端 SQL 强制，客户端不做过滤）：

- `kind = version_update`：windows 只看 windows、macos 只看
  macos、android 只看 android、web 看 windows+macos（供网页
  下载按钮）。当前版本 >= 目标版本时不可见且不计未读：安卓比
  `versionCode`，桌面/web 比 `appVersion` 语义版本；客户端没带
  版本时版本条目可见。
- 其他 kind：`account_id = 本人`，或 `account_id IS NULL` 且
  （`audience_platform IS NULL` 或与 platform 匹配；web 时
  windows/macos/NULL 可见，android 不可见）。
- 过期行（`expires_at_ms <= now`）对所有人不可见。
- 已读状态按（通知，账号）记，广播行每人独立已读。

`actionType` 取值：`support_ticket`（actionRef = 工单 id）、
`wallet`（actionRef = 订单号/兑换 ref/被推荐账号）、
`subscription`、`download_update`（用 `downloadUrl` 下载，
`actionUrl` 为 null），Admin 公告可带自定义 actionType +
白名单 `actionUrl`。

relay 公共入口：读 `GET /api/read/v1/me/notifications[/unread-count]`
（也接受 `/api/me/notifications...` 门户代理前缀），写
`POST /api/write/v1/me/notifications/read-all` 与
`POST /api/write/v1/me/notifications/:id/read`。用户读写与内部
入口不带 BFF ingress key（桌面/安卓直连 relay，Worker 自己验
Cognito/`fldt_` Bearer 或内部 secret）；Admin 发送走
`POST /api/write/v1/admin/notifications`，保留 ingress key。

## 写门与上线顺序（红线）

`NOTIFICATION_WRITE_PRODUCTION_ENABLED` 默认关、fail-closed：

- 关时事件侧（客服回复/解决、支付到账、礼品卡到账、推荐奖励
  到账）零写入且不拼 INSERT，支付/客服/礼品卡 batch 与通知
  工程之前逐字节一致，不会被缺表拖死。
- 关时已读/Admin/内部写接口一律 503，零写入。
- 读接口不受写门影响；migration 未落地时读接口 fail-closed
  503 `notifications_unavailable`，不伪造空列表、不 500。
- synthetic 演练也要显式开这个开关（`synthetic_only` + 开关
  `true`）；生产开开关时还叠加完整 money gate（业务写开关、
  XSD provider pin、D1 全局 authority epoch、无 synthetic
  marker），epoch fence 每一批通知写入。

顺序不可乱：

1. 落地 migration 0038 到生产 D1（先 bookmark；单独门禁步骤）。
   必须在挂新路由的 Worker 接流量之前落地。
2. 部署 Worker（写门仍关：读接口可读空表，写接口 503，
   事件零写入）。
3. 跑历史回填（见下）。
4. 开 `NOTIFICATION_WRITE_PRODUCTION_ENABLED=true`。
   开关在 migration 之前打开会让事件 INSERT 进到缺表的
   支付 batch 并使其整批失败——禁止。

## 事件写入点

全部 epoch-fenced 同 batch、`dedup_key` UNIQUE 防重：

- 客服回复（user 可见）/ 工单解决：`support-routes.mjs` 两处
  outbox 写入点旁，dedup = `notification:` + outbox dedup_key，
  kind `support_reply` / `support_resolved`，actionRef = 工单 id。
- 支付到账：`acceptRechargeCallbackIsolated` 到账 batch，
  dedup = `payment_credited:{payment_order_ref}`。
- 礼品卡到账：`giftcard-fulfillment.mjs` coins/subscription
  两条 fulfillment batch，dedup =
  `wallet_credit:giftcard:{redemption_ref}`，kind `wallet_credit`。
- 推荐奖励到账：`settleReferralIsolated`（语义层，奖励变可
  用时；accrue 的 pending 不通知），通知推荐人，dedup =
  `wallet_credit:referral_settle:{被推荐账号}`，kind
  `wallet_credit`。不在 ledger 层无差别挂。

## Admin 发送 API（无 UI）

`POST /v1/admin/notifications`：`requireAdminFreshSession`
（Cognito Admin + fresh MFA）+ 新 capability
`notifications.write`（`metadata_json.notification_role =
super_admin` 或 `notification_capabilities` 显式授权；不继承
support/giftcard 角色、不继承 wallet.write。授权写入是单独
数据动作）。

Body：`{ kind, titleZh, titleEn, bodyZh, bodyEn,
audiencePlatform?, accountId?, actionType?, actionRef?,
actionUrl?, expiresAtMs?, dedupKey? }`。`kind` 只许
`announcement` / `plan_expiring`（不能伪造系统事件）；
`audiencePlatform`（android/windows/macos，平台广播）与
`accountId`（定向账号，须存在）互斥，都不带 = 全体；
`actionUrl` 只许 https 自有域名（flinkvpn.com / gccwebos.com
及子域）或站内相对路径。带 `dedupKey` 重发幂等，返回
`{ ok, id, deduped }`。

## 内部版本接口与发版收尾

`POST /v1/internal/notifications/version-update`，专用 secret
header `x-flylink-notification-secret`，env
`NOTIFICATION_INTERNAL_SECRET` 未配置（或短于 32 字符）时
fail-closed 503；secret 错误 401。relay 入口
`POST /api/write/v1/internal/notifications/version-update`
只转发 content-type + 该 header。

Body：`{ platform, appVersion, versionCode?, downloadUrl,
sha256?, titleZh?, titleEn?, bodyZh?, bodyEn? }`。
`platform` 只许 windows/macos/android；安卓必须带
`versionCode`；标题正文不带时按版本自动生成中英双份。
`downloadUrl` 白名单且与平台同族：

- windows/macos：`https://github.com/gccltd/flylink-desktop/releases/download/...`
- android：`https://flinkvpn.com/android/releases/...` 或
  `https://gccwebos.com/android/releases/...`

`dedup_key = version_update:{platform}:{appVersion}`，
INSERT OR IGNORE 防重；带 secret 同 dedup 重发是修正路径：
原地更新 `download_url`/标题/正文/`sha256`/`version_code`，
`id` 与 `created_at_ms` 不变，已读状态不回退。

发版收尾步骤（桌面/安卓每次发版后执行）：

1. 先完成发版本身并验证官网切版：桌面四域名 version.json、
   安卓 stable.json 指向新版且下载链接可达（既有发版流程，
   本文档不替代它）。
2. 从官网 version.json / stable.json 取 payload 字段
   （platform、appVersion、versionCode（安卓）、downloadUrl、
   sha256），不要手抄版本号。
3. 调内部接口（经 relay 公共入口或 Worker 直连，按部署形态）：
   带 secret header POST 上面的 body。返回 201 = 新建，
   200 = 同版本已存在（修正路径已更新字段）。
4. 抽查：用旧版本客户端参数调
   `GET /v1/me/notifications/unread-count?platform=...&appVersion=<旧版>`
   应能看到未读 +1；用新版本号调应看不到该条。
5. 下载链接写错时不要删行：带 secret 同 dedup 重发正确
   `downloadUrl` 即可修正。

secret 保管：只存 1Password 与 Worker/relay 的 secret 配置，
不进聊天、不进文件、不进日志。生成用高熵随机源、至少
32 字符（Worker 对短于 32 字符的配置 fail-closed 503），
例如在受控机器上 `openssl rand -base64 48` 或
`node -e "console.log(require('crypto').randomBytes(36).toString('base64url'))"`
生成后直接管道进 1Password/Worker secret 配置，不经聊天
传递。轮换时先更新 Worker env 再更新发版自动化配置，旧
secret 立即失效（单值比对，无双活窗口，轮换避开发版
时刻）。

## 历史回填

`workers/control-plane/scripts/backfill-notifications.mjs`
只生成 SQL、不连库。每账号合计最近 20 条（四源合并按时间
排序截断，不是每源 20 条；回填徽标最多 20）：WAITING_USER/
RESOLVED 工单、已到账支付订单、已到账礼品卡兑换、已结算
推荐奖励。
全部 `INSERT OR IGNORE` 幂等；支付/礼品卡/推荐的 dedup 与
live 事件逐字节一致，重复跑或与 live 交错都收敛为一行。
客服回填 dedup 与 live 的逐消息 dedup 不同，所以必须在开
写门之前跑（顺序见上），否则同一回复可能出现回填行 + live
行两条。

执行（操作员门禁步骤）：

```sh
cd workers/control-plane
node scripts/backfill-notifications.mjs --out /tmp/backfill.sql
npx wrangler d1 execute <prod-db> --remote --file=/tmp/backfill.sql
```

## 未验项（本 PR 范围外）

- 生产 D1 migration、Worker 部署、写门打开、secret 配置、
  capability 授权写入、回填执行：全部是后续单独门禁步骤，
  本 PR 不执行。
- 客户端（网页/桌面/安卓）按冻结契约并行施工，联调未做。
- relay 部署侧需同步本仓库白名单合同后公共入口才通。
