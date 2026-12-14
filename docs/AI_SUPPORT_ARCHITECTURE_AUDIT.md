# AI 智能客服升级 — 架构审计（2026-12-14）

```yaml
document_metadata:
  doc_type: evidence
  lifecycle: active
  authority_scope: ai_support_architecture_audit
  superseded_by: null
  last_verified_at: 2026-12-14
  production_authority: false
```

审计基线：前端 `gccltd/flylink-web-portal` main `2c6d787`（PR #94）；后端
`FlyLink-com/proxy-gateway-minimal` master `7712e56`（PR #1127）。两仓检出干净，
fetch 后 main/master 未前移（审计时点）。

## 1. 现状架构图

```
Browser (Portal SPA, React 19 + Vite, Vercel)
  └─ 右侧 440px AI 抽屉 PortalSupportDrawer（引导式工单采集器，无真 AI）
       ├─ support-client.ts ──同源 /api/portal/support-requests*
       │    └─ user-portal-http.ts gate fetch（Cognito 模式映射）
       │         └─ /api/read|write/v1/me/support-requests*
       │              └─ api/portal-proxy.js（Vercel BFF，白名单+Bearer 转发）
       │                   └─ Relay agent-control.flinkvpn.com /api/me/support-requests*
       │                        └─ Cloudflare Worker /v1/me/support-requests*
       │                             └─ D1 flylink-control-migration-l1-final
       ├─ support-faq.ts（6 条真实 FAQ，本地过滤；指导中心共用）
       ├─ support-order-picker.tsx（真实订单选择，commerce/recharge）
       └─ portal-support-panel.tsx（旧面板/预填类型来源）
  身份：Portal Cognito 池 ap-northeast-1_k52Oj4Qhc；浏览器持 access token，
  Worker 本地 JWKS 验 JWT（cognito-verifier.mjs）+ D1 identity binding
  （issuer_ref='cognito-portal'）解析 account（business-read-routes.mjs
  authenticatePortalAccount）。C1 已完成，D1 为写权威，不切回 BWH。
```

## 2. 请求链路（现有工单，已通）

Browser → Vercel BFF（api/portal-proxy.js：host/origin/sec-fetch-site 校验、
路径白名单、Bearer 与 Idempotency-Key 转发、不转发 cookie）→ Relay
（agent-control，独立部署；本仓只有 relay-money-entry.mjs 契约代码，
kind=support_read/support_write，精确白名单+query 白名单+只转发
Authorization/Idempotency-Key）→ Worker（support-routes.mjs，Cognito+
binding+active account，写走 support-write-gate：BUSINESS_WRITE +
SUPPORT_WRITE 双开关+epoch fence）→ D1（support-ticket-repository.mjs，
幂等 platform_write_idempotency_keys、限流、关联订单归属校验 0024）。

业务只读面（business-read-routes.mjs，同一认证门）：/v1/me、wallet、
wallet/ledger、entitlements、commerce/orders、recharge/orders、referral、
usage 等，全部 account-scoped SQL、安全投影、缺表 503 失败关闭。

## 3. 现有能力清单

- 抽屉：440px 推挤（<1280 覆盖、移动全宽，CSS
  user-portal-guide-support.css `--portal-support-drawer-width: 440px`）、
  标题/我的工单/常见问题/关闭/机器人图标、步骤采集
  category→platform→title→description→urgency→order→email→summary→done、
  工单列表/详情/回复（15s 静默刷新）、FAQ 折叠、订单关联选择器、
  附件禁用标注「附件上传即将支持」、Esc 关闭、焦点管理、inert。
- 工单接口：create/list/detail/reply 真实接口，Idempotency-Key 必填，
  消息 6–1200 字折叠校验，标题 6–100，关联订单归属校验。
- FAQ：6 条（下载安装/导入订阅/连接失败/链接泄露/购买续费/工单回复），
  中英双语，明确「无真实内容不编造、无客服邮箱不发布」。
- 无真 AI：抽屉注释自认「the AI here is the guided collection flow」。
- 根目录 Anthropic SDK/ANTHROPIC_API_KEY 是本地交接摘要工具配置，
  不是生产 AI 客服能力，不得视为已批准模型服务。

## 4. assistant-ui 接入方案

- `@assistant-ui/react@0.15.40`（npm latest，peer react ^18||^19，与
  React 19/Vite 8/TS 5.8 兼容，已核实）。不执行 init、不引 Next.js、
  不强引 shadcn、不默认 assistant-cloud、不引 Vercel AI SDK。
- `AssistantRuntimeProvider + useLocalRuntime + ChatModelAdapter` 自定义
  Runtime：adapter 只调飞连同源 BFF（/api/write/v1/me/support-assistant/
  respond，SSE 流），前端绝不直连模型 API、不持模型密钥。
- 保留 PortalSupportDrawer 外层与工单/FAQ/订单视图；chat 视图换成
  assistant-ui Thread（src/features/user-portal/support/assistant/：
  runtime/thread/message/composer/suggestions/tool-result/adapter/types/
  markdown）。原步骤采集流程保留为兜底入口（「提交工单」模式切换）。
- Markdown 自研安全渲染（无新依赖）：标题/列表/链接（仅 http/https）/
  行内代码/代码块/粗体，全部 React 节点构造，无 dangerouslySetInnerHTML。

## 5. API 规划

`POST /v1/me/support-assistant/respond`（Worker），请求
`{messages:[{role:"user"|"assistant",text}]}`，SSE 响应事件：
`delta{text}` / `tool{name,status}` / `ticket_preview{preview}` /
`done{}` / `error{code}`。独立开关 `PORTAL_SUPPORT_ASSISTANT_ENABLED`
默认关闭，与 BUSINESS_WRITE/SUPPORT_WRITE 门禁独立；无模型 Provider
配置时失败关闭（503 assistant_not_configured），不造假成功。
BFF 路径 `/api/write/v1/me/support-assistant/respond`（portal-proxy
白名单，流式透传）；Relay kind `assistant_chat`（契约代码新增，
外部 Relay 部署需同步，见 §7）。

## 6. 认证与权限

复用 authenticatePortalAccount（Cognito Bearer + binding + active）；
account ID 只从可信上下文取，前端/模型都不能指定查询账户；浏览器
不直连 Worker；Relay key/模型密钥不下发前端。工具服务端注册、
Schema 校验、重验账户归属、超时与结果长度限制；模型不生成 SQL、
不任意请求 URL、不调未授权 API。首期只读工具：faq_search、
get_my_orders、get_my_wallet、get_my_wallet_ledger、get_my_tickets、
get_my_ticket_detail；工单创建只整理预览，用户确认后前端调现有
create（保留 Idempotency-Key/校验/订单归属/写门禁）。模型严禁直接
执行充值/退款/支付/订阅重置/安全设置/权限变更/Admin 操作——工具
注册表里根本没有这些工具。

## 7. Relay 依赖与限制

relay-money-entry.mjs 是契约代码 ≠ 外部实际 Relay 实现（Vercel 项目
flylink-agent-control-relay，第三仓/独立部署，本轮无法访问其部署）。
本轮两仓可安全完成：契约新增 kind=assistant_chat（精确路径
/api/write/v1/me/support-assistant/respond 与 portal-proxy 入口
/api/me/support-assistant/respond → Worker 同名路径，只转发
Authorization、无 query、无 Idempotency-Key）+ 契约测试 + BFF
白名单与流式透传。外部 Relay 精确改动清单见实施报告；Relay 未同步
部署前不宣称端到端打通，不绕 Relay 直连 Worker。流式注意：BFF 与
Relay 都必须透传 SSE 且不缓冲到超时（现有 BFF 8s 上游超时+全量
arrayBuffer 缓冲不适合流式，本轮 BFF 对 assistant 路径改为流式
透传+独立长超时；Relay 侧同样需要，列入清单）。

## 8. 迁移限制

首期内存会话，不新增 D1 聊天表，不做任何 D1 迁移，不自动应用迁移。
FAQ 知识源首期为服务端内置副本（与前端 support-faq.ts 同源 6 条，
注释标明同步义务）；无可靠答案时明说、不编造政策价格。

## 9. 实施顺序

1. 后端：support-assistant 模块（validation/provider/tools/context/
   service/routes）+ index 注册 + relay 契约 + 测试（合成数据）。
2. 前端：assistant-ui 接入 + BFF 流式白名单 + 抽屉 chat 视图升级
   （工单采集保留兜底）+ 测试。
3. 本地端到端（Fake Provider，合成数据）+ 五尺寸截图。
4. PR：Ready→精确头 CI→gccltdco-cmd 独立评审→squash 合并→部署代码，
   AI 开关保持默认关闭、不写模型密钥、不开生产 AI、不做 D1 迁移；
   部署后探针验证失败关闭与现有客服不回归。

## 10. 阻塞 / 待决

- 模型服务未批准：只留 Provider 接口 + 测试 Fake Provider；模型选择、
  密钥注入方式、成本与限流额度列待 Yi 裁决。不擅自申请/写模型密钥。
- 外部 Relay 实际实现不在两仓内：assistant_chat kind 需 Relay 部署
  同步（含 SSE 流式透传与长超时），未同步前生产链路不通（开关默认
  关闭，本就不开）。
- 生产 AI 开关开启、模型密钥、Relay 生产改动、Vercel 生产 env：
  均不在本轮自动执行范围。
