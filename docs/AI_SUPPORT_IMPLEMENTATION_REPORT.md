# AI 智能客服实施报告（2026-12-14）

```yaml
document_metadata:
  doc_type: evidence
  lifecycle: active
  authority_scope: ai_support_implementation_report
  superseded_by: null
  last_verified_at: 2026-12-14
  production_authority: false
```

> 结论先行：真 AI 客服的代码已在两仓实现并本地验证（assistant-ui 前端 +
> Worker 后端 + D1 只读工具 + 工单预览确认）。模型改用 Cloudflare
> Workers AI 绑定（Yi 定：只用免费额度、超额自动停、转工单兜底、
> 不产生费用），不需要 DeepSeek/Claude 密钥。独立开关
> `PORTAL_SUPPORT_ASSISTANT_ENABLED` 默认关闭；开关关闭时用户发送
> 消息会收到「AI 客服暂未启用」并可走原工单流程，不会得到假回答。
> Relay `assistant_chat` 已同步部署（见 PR Deploy Note）。

状态区分（不冒充）：

| 层级 | 状态 |
| --- | --- |
| 代码已实现 | 是（前端仓 + 后端仓，见下） |
| 本地测试 | 是（实数见「测试结果」） |
| 本地端到端 | 是（合成数据，BFF→Relay 契约→Worker→D1/Fake Provider） |
| Relay 已接通 | 是（外部 Relay 已同步 `assistant_chat` 并部署，探针到 Worker） |
| Staging | **否**（未部署 staging） |
| 生产已部署 | 代码部署见 PR Deploy Note；**AI 开关保持关闭**，部署 ≠ 开关开启 |

## 实际功能

- 右侧 440px 抽屉保留原外层（标题「AI 智能客服」/我的工单/常见问题/
  关闭/机器人图标）；默认进入 AI 对话，可切回原分步工单采集（兜底），
  切换不丢内存对话。
- 欢迎语 + 4 快捷问题（购买续费/付款未到账/连接失败/重置订阅链接），
  可直接自然语言输入，不强制先选工单类型。
- 流式回复（SSE delta）、工具活动指示、Markdown（标题/列表/链接/代码/
  粗体，原始 HTML 按文本渲染）、复制/重新生成/失败提示/停止生成、
  多行输入 Enter 发送 Shift+Enter 换行、单层焦点边框、附件保持禁用
  「附件上传即将支持」。
- 工单联动：模型只能整理预览（类型/标题/描述/平台/紧急/关联订单），
  用户点「确认提交」后才调现有 create 接口，保留 Idempotency-Key、
  校验、订单归属与写门禁；确认前不建票（测试已证）。
- 开关关/无模型时界面明说未启用并指向工单兜底，绝不假答。

## 前端结构（gccltd/flylink-web-portal）

- 依赖：`@assistant-ui/react@0.15.40`（peer `react ^18 || ^19`，与
  React 19/Vite 8/TS 5.8 兼容，已核实）。只用 primitives + runtime：
  `AssistantRuntimeProvider + useLocalRuntime + ChatModelAdapter`
  自定义 Runtime 接飞连后端。无 Next.js、无整套 shadcn、无
  assistant-cloud、无 Vercel AI SDK、未执行 assistant-ui init。
- 新目录 `src/features/user-portal/support/assistant/`：
  `runtime.tsx`（Runtime 装配）、`thread.tsx`（线程/预览确认卡/兜底入口）、
  `message.tsx`（AI 左灰白气泡/用户右蓝底白字、复制/重生成）、
  `composer.tsx`（多行/停止钮/附件禁用/敏感提示）、
  `suggestions.tsx`（欢迎语+快捷问题）、`tool-result.tsx`（只读工具指示，
  不整段渲染账户数据）、`adapter.ts`（历史裁剪/SSE 解析/错误文案）、
  `markdown.tsx`（自研安全 Markdown，无新依赖）、`types.ts`。
- 链路：浏览器同源 `POST /api/portal/support-assistant/respond`
  → `user-portal-http.ts` gate fetch 严格校验后映射
  `/api/write/v1/me/support-assistant/respond`（Cognito Bearer，
  无 Idempotency-Key、无 accountId）→ `api/portal-proxy.js` BFF
  白名单 → Relay `/api/me/support-assistant/respond`。
  前端绝不直连模型 API、无模型密钥。
- BFF：assistant 路径独立白名单、免 Idempotency-Key（Bearer 必填）、
  Accept 强制 `text/event-stream`、上游超时 60s（普通 8s）、SSE
  chunk 流式透传不全量缓冲、非 SSE（如 503）走原缓冲路径。
- CSS：推挤断点 1024→1280（≥1280 推挤 440px、<1280 覆盖、移动
  全宽 `min(440px,100vw)`）；白底品牌蓝 `--portal-brand #1677ff`。
- `PortalSupportClient.respondAssistant` 为可选方法，旧客户端/mock
  自动走工单模式，不破坏现有流程。

## 后端结构（FlyLink-com/proxy-gateway-minimal）

新目录 `workers/control-plane/src/support-assistant/`：

- `routes.mjs`：`POST /v1/me/support-assistant/respond`，门禁顺序全
  失败关闭：①方法 POST + 无 query；②独立开关
  `PORTAL_SUPPORT_ASSISTANT_ENABLED==="true"`，否则 503
  `assistant_not_enabled`；③Cognito Bearer 验证 + binding 解析
  account；④body ≤32768 字节 + JSON + 严格校验，否则 400
  `invalid_body`；⑤无 provider 则 503 `assistant_not_configured`。
  成功返回 SSE（`text/event-stream`、`cache-control: no-store`、
  `x-accel-buffering: no`），事件 `delta/tool/ticket_preview/done/error`。
- `validation.mjs`：请求只许 `{messages:[{role,text}]}` 单键，
  role 仅 user/assistant（拒 system/developer/伪造 tool），
  ≤20 条、单条 trim 后 1–2000 字、总长 ≤12000、末条须 user、
  拒控制字符与一切额外字段（含 accountId）。
- `context.mjs`：服务端 system prompt（FAQ 为唯一权威源、无可靠
  答案明说不编造政策价格、订单状态如实区分创建/付款/到账、
  不自算结算、不能充值/退款/支付/重置/安全/权限/Admin、
  工单先预览确认、永不索要/复述敏感材料）；历史进模型前脱敏
  （Bearer/JWT/订阅链接/token 参数/labelled secret/长 opaque token）。
- `provider.mjs`：Provider 契约
  `stream({system,messages,tools,signal})` 产出 text/tool_call 事件，
  支持流式/超时/取消/错误/输出长度上限。生产实现为 Workers AI
  绑定（`env.AI`），无模型 key、不造假生产回答。
  `createFakeProvider` 仅测试用。
- `intent.mjs`：服务端意图路由。模型轮次前按最后一句确定性预取
  匹配的只读工具（订单/钱包/账变/工单/FAQ/工单预览），账户数据
  先落到模型上下文，不依赖模型是否主动调工具，杜绝编造。
- `usage.mjs` + 迁移 `0028`：每日 neuron 自计数封顶（见下）。
- `tools.mjs`：服务端注册 7 个只读工具（见权限矩阵），Schema 严格
  校验、account 只来自绑定上下文、查询全 account-scoped、
  5s 超时、结果脱敏且 ≤8000 字。
- `service.mjs`：最多 3 轮工具、provider 30s 超时、输出 ≤8000 字、
  客户端取消静默停、不写 D1、不记对话原文。
- `index.mjs` 注册路由；挂载本身不启用任何东西（开关默认关）。

## Provider 情况（Cloudflare Workers AI，免费额度封顶）

模型选型（Yi 定：只用免费额度，超额自动停，转工单兜底，不产生
费用）：**Workers AI `@cf/zai-org/glm-4.7-flash`**，经 Worker AI
绑定 `env.AI` 调用，不需要 DeepSeek/Claude 密钥。选型依据
（Cloudflare 官方模型目录/定价页，2026-12-14 现查）：智谱 GLM
多语言模型，为对话与多轮工具调用优化，支持 function calling 与
流式，131k 上下文，零数据保留；neuron 定价便宜（输入 5,500
neurons/百万 token、输出 36,400 neurons/百万 token，即官方
$0.0605/$0.40 每百万 token），10,000 neurons/天免费额度约可支撑
上百次客服对话。模型名白名单只含该模型，其它
`SUPPORT_ASSISTANT_MODEL` 值失败关闭；每轮输出上限 800 token、
temperature 0.3、30s 超时/客户端取消、上游错误不回显细节。

免费封顶（`usage.mjs`，迁移 `0028_support_assistant_usage_slice`）：
Cloudflare 每账户 10,000 neurons/天免费（00:00 UTC 重置），付费
计划超额会计费，因此自计数硬停在 **9,000 neurons/天（90%）**，
留 1,000 安全余量；`SUPPORT_ASSISTANT_DAILY_NEURON_CAP` 只能调低
（上限 9,500，非法值失败关闭）。每轮模型调用前按最坏情况预留
（输入 token 上界估算 × 输入费率 + 800 输出 token × 输出费率），
D1 原子预留（并发 isolate 不超额），轮后按 Workers AI 报告的
usage 结算，无 usage 时按预留最坏值结算。计数表只存日总量，
不存对话/账户。计数失败、超限、模型错误、超时统一走 SSE error，
前端显示「智能客服暂时无法回复，请稍后再试，或点下方『直接提交
工单』」，绝不假回答、绝不产生付费调用。

滥用限流（`rate-limit.mjs`，模型调用前失败关闭 429
`assistant_rate_limited`）：单账户 5/分钟、30/小时、估算 token
6 万/小时；全局 30/分钟、300/小时、估算 token 60 万/小时。
状态为每 isolate 内存滑动窗口，只存时间戳与 token 估算。
小范围验证：`PORTAL_SUPPORT_ASSISTANT_ACCOUNT_ALLOWLIST`
（逗号分隔 account id）设置后仅名单内账户可用，名单外与
开关关同响应 503 `assistant_not_enabled`。

## API 清单

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/portal/support-assistant/respond` | POST | 浏览器同源入口（gate fetch 校验后映射） |
| `/api/write/v1/me/support-assistant/respond` | POST | BFF 路径（Cognito Bearer，SSE） |
| `/api/me/support-assistant/respond` | POST | Relay 入口（kind `assistant_chat`） |
| `/v1/me/support-assistant/respond` | POST | Worker 路由（开关默认关） |

请求 `{messages:[{role:"user"\|"assistant",text}]}`；响应 SSE
`delta{text}` / `tool{name,status}` / `ticket_preview{preview}` /
`done{}` / `error{code}`。工单创建仍走现有
`POST /v1/me/support-requests`（用户确认后、Idempotency-Key）。

## Relay 链路与外部 Relay 精确改动清单

链路：Browser → Vercel BFF（`api/portal-proxy.js`）→ agent-control
Relay → Cloudflare Worker → D1。两仓内已完成：BFF 白名单与流式
透传；契约 `relay-money-entry.mjs` 新增 kind `assistant_chat`
（精确路径 `/api/write/v1/me/support-assistant/respond` 与
`/api/me/support-assistant/respond` → Worker
`/v1/me/support-assistant/respond`，POST、无 query；
`relayForwardHeaders("assistant_chat")` 只转发 content-type +
Authorization，不转发 Idempotency-Key/cookie/Origin）；
`relay-money-handler.mjs` 透传 content-type +
`x-accel-buffering: no`、body 流式返回、ingress key 检查同其它
非公开 kind。

**外部 Relay 实际实现不在两仓**（Vercel 项目
flylink-agent-control-relay），已按以下清单同步并部署
（`assistant_chat` 精确路由、只转发 Authorization、SSE 不缓冲、
60s 超时、日志不记原文；探针实证见 PR Deploy Note）。
浏览器不直连 Worker。清单原文保留备查：

1. 新增精确路由 `POST /api/me/support-assistant/respond`
   （无 query，其它 assistant 形状路径 404/403 失败关闭）。
2. ingress key 检查同其它非公开 kind（须 `x-flylink-ingress-key`），
   注入 CF Access 凭据到 Worker。
3. 只转发 `Authorization` + `content-type`；不转发 cookie、
   Origin、Idempotency-Key。
4. SSE 不缓冲透传：保留 `content-type: text/event-stream` 与
   `x-accel-buffering: no`，chunk 到达即转发，支持客户端断开取消。
5. 上游超时 ≥60s（与 BFF 60s 对齐），请求体上限与 Worker 一致
   （32KB），响应不设 1MB 全量缓冲上限。
6. 日志不记对话原文/凭据；kind 记为 `assistant_chat`，
   不伪装支付/工单写入。

## 认证

复用 Portal Cognito（池 `ap-northeast-1_k52Oj4Qhc`）Bearer 验证 +
D1 binding（`issuer_ref='cognito-portal'`）解析 account，与现有
业务只读面同一认证门：401 unauthorized / 403 identity_not_bound /
403 account_not_active / 503 source_unavailable。account ID 只从
可信上下文取；前端传 accountId 被严格校验拒绝；模型不能决定查
哪个账户；浏览器不直连 Worker；Relay key/模型密钥不给前端。
不改 Cognito、不改支付/充值/订阅/账户安全逻辑。

## 工具权限矩阵（首期只读）

| 工具 | 读什么 | 归属校验 | 写 |
| --- | --- | --- | --- |
| `faq_search` | 服务端 FAQ 6 条（与前端同源，须同步维护） | 无账户数据 | 无 |
| `get_my_orders` | 本人 commerce + recharge 订单状态 | account-scoped SQL | 无 |
| `get_my_wallet` | 本人钱包状态/版本/余额投影 | account-scoped，不露 wallet_ref | 无 |
| `get_my_wallet_ledger` | 本人账变明细投影 | account-scoped | 无 |
| `get_my_tickets` | 本人工单列表（去 safety/contactEmail） | 仓库 listUserTickets | 无 |
| `get_my_ticket_detail` | 本人工单详情（user_visible ≤20 条、脱敏截断） | 他人票 `{found:false}` 不可区分 | 无 |
| `prepare_ticket_preview` | 校验并整理工单预览 | 关联订单归属核验，他人/不存在拒绝 | **不建票**，用户确认后走现有 create |

模型严禁直接执行充值/退款/支付/订阅重置/安全设置/权限变更/
Admin 操作；未知工具（如 `refund_order`）与非法参数（带
accountId/超限）被拒不执行（测试已证）。模型不生成 SQL、
不任意请求 URL、不调未授权 API。

## 测试结果（实数，合成数据）

前端（`gccltd/flylink-web-portal`）：

- 全量 `npm test`：81 文件 / 1305 测试全过（含新增 assistant
  9 测试）；BFF proxy 测试 15/15（含 assistant 流式转发/未列路径
  本地 403）；现有 support 回归 28/28（抽屉/client/panel/机器人钮）。
- `npx tsc --noEmit` 过；`npm run lint` 过；
  `npm run build:portal:web` 过（dist 含 assistant 代码与快捷
  问题文案，已 grep 核对）；`npm run verify:portal:web` 过。
- assistant 覆盖：历史只留 user/assistant 且有界、SSE 跨 chunk、
  delta/tool/preview 回调、503 未启用不造假、Markdown 列表/链接/
  代码且 script 转义、抽屉默认 AI 对话+流式回复+复制/重生成+
  附件禁用+工单兜底往返不丢对话、Enter 发送+生成中停止钮、
  预览确认前不建票确认后才 create 且带幂等键、503 文案+兜底入口。

后端（`FlyLink-com/proxy-gateway-minimal`）：

- 新增 `workers/control-plane/test/support-assistant.test.mjs`
  14/14 过（Miniflare 真 D1 + 自签 Cognito token + Fake Provider）：
  默认关 503 且 provider 零调用；开开关无 provider 503 不造假；
  未登录/无效 token 401、未绑定 403；非法角色/额外字段/accountId/
  空/超长/超数/末条非 user、GET 405；SSE delta+done 与服务端
  system prompt；faq 命中/无答案；orders/wallet/ledger 只返本人；
  tickets 本人列表/详情、他人详情 found:false；preview 发事件且
  D1 工单数不变、他人关联订单被拒；未知工具/非法参数被拒、
  工具清单恰 7 个只读；provider throw/超时 SSE error；客户端
  取消停流；敏感材料进 provider 前脱敏；Relay 契约精确路径/
  无 query/headers 不转发幂等键 cookie。
- 后端全量 `workers/control-plane npm test`：见 PR CI（精确头）。

本地端到端（合成，仓外脚本 `local-e2e.mjs`）：BFF handler →
Relay 契约（模拟外部 Relay 的文档化行为）→ Worker 路由 →
Miniflare D1 + Fake Provider，SSE 含 tool/delta/done，FAQ 工具
结果回喂模型；开关关时同链 503 `assistant_not_enabled` 且
provider 零调用。**这证明两仓本地可组合，不证明外部 Relay
部署已转发 assistant_chat。**

截图（合成 harness，非生产；headless Chrome `--mute-audio`，
用完关浏览器杀进程无残留）：1920×1080 / 1440×900 / 1280×800 /
1024×768 / 390×844 五尺寸，抽屉宽实测 440/440/440/440/390
（移动全宽），流式答复、Markdown 列表、复制/重生成、工单兜底、
附件禁用提示均可见，无遮挡溢出。harness 非 /web 路径时抽屉为
覆盖式；生产 /web 路径 ≥1280 推挤。

## 性能

- 前端 drawer chunk 约 628.61 kB（gzip 186.68 kB，含
  assistant-ui），为懒加载抽屉 chunk，不进首屏 index；
  index chunk 741.96 kB（gzip 217.78 kB）与既有量级一致。
  后续可评估 assistant-ui 按需拆分，本轮不为体积重构。
- 后端：开关关时请求在认证前即 503（零模型/零工具开销）；
  工具 5s 超时、provider 30s 超时、输出 8000 字上限、
  最多 3 轮工具，单请求有界。
- BFF SSE 流式透传，不全量缓冲；上游超时 60s。

## 安全

- 密码/OTP/完整订阅链接/Cognito Token/Relay 密钥/模型密钥/
  不必要敏感信息不发给模型：历史脱敏 + system prompt 明令 +
  输入框提示勿发。日志不记完整对话原文/凭据/订阅材料
  （assistant 模块不打日志）。
- 首期内存会话，不新增 D1 聊天表；唯一新迁移 0028 是 neuron
  日计数表（只存日总量），应用前须 D1 bookmark。
- 独立开关默认关，与 `BUSINESS_WRITE`/`SUPPORT_WRITE` 门禁独立；
  无 AI 绑定/无计数表/超封顶一律失败关闭转工单。无模型密钥
  需要注入；不改支付业务开关。

## 阻塞与上线审批

上线顺序：① 合并本 PR → ② D1 bookmark 后应用迁移 0028 →
③ Worker 灰度部署（保现有 bindings，只增 AI 绑定；开关保持关，
探针 503）→ ④ 开 `PORTAL_SUPPORT_ASSISTANT_ENABLED` +
allowlist 小范围合成验证（FAQ/本人订单钱包工单/越权拒绝/
超限停转工单/流式中断）→ ⑤ 扩范围。任一步失败关开关即回退
到工单兜底，现有客服/工单不受影响。每日 9,000 neurons 自封顶
保证不产生 Workers AI 费用；超限当天自动停、次日 UTC 恢复。
