# 节点配速 B 批：节点侧执行层（source-only，未安装）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: node_rate_agent_helper
  superseded_by: null
  last_verified_at: 2026-12-30
  production_authority: false
```

设计：`node-rate-control-design-20261230.md` 第 3 节。本目录
与 `agent/node-rate-helper.mjs`、`agent/node-rate-agent.mjs`
是 B 批交付；**本批不装日本生产节点**，安装与灰度是 D 批，
每步等 Yi 点头。

## 组成

- `agent/node-rate-helper.mjs` → 节点上
  `/usr/local/lib/flylink/rate-apply`（root:root 0755）。
  stdin 读结构化 JSON 策略，自己做第三层校验；tc HTB +
  IFB + fq_codel 双向整形，nftables 按 cgroup 打 fwmark
  分类三协议，管理流量落 50Mbps 保底类；读回
  `tc -s class show` 才回执；失败恢复上一份已确认策略。
  `--watchdog`（root timer）24 小时未确认自动放开；
  `--status` 读回自查。
- `agent/node-rate-agent.mjs` → 并入骨架 agent 每分钟循环：
  拉 desired（rate.read）、调 helper、每轮回执全部已保存行
  （心跳回执防 applied 行 15 分钟变 unknown）；locked 行
  回执 watchdog_released 不重下发；revoked 行按全关应用并
  以读回 null 确认解除。
- `config.example.json` → `/etc/flylink-rate/config.json`
  （root:root 0600）：网卡名、IFB 名、线速、三协议 systemd
  服务 cgroup 路径。helper 只认这份配置，stdin 传不进网卡名。
  **D 批安装前必须在日本机复核真实服务名与 cgroup 路径。**
- `sudoers.flylink-rate` → `/etc/sudoers.d/flylink-rate`
  （0440）：单命令无参数白名单。
- `systemd/flylink-rate-watchdog.{service,timer}` → 看门狗
  每 10 分钟。
- `hysteria2-ignore-client-bandwidth.yaml` → Hy2 配置片段，
  D 批低峰手动合并并重启一次，本批不执行。

## 安全评审清单（独立验收必查）

1. helper 只接受白名单字段 JSON；协议/方向枚举、整数 Mbps
   范围（整机 5–10000、协议 1–10000、协议 ≤ 整机）第三层
   再校验，超限整单拒绝。
2. sudoers 只许固定路径单命令、无通配；helper root 所有、
   agent 用户不可改写；helper 不执行任何传入字符串，
   tc/nft/ip 全固定 argv 数组，无 shell。
3. helper 只动自有命名空间：tc handle 1: 树（配置网卡 +
   IFB）、nft 表 `inet flylink_rate`；删除逐项按名，禁止
   flush 全表；网卡上有非自有非默认 root qdisc 时拒绝
   施工（`foreign_root_qdisc`），不覆盖他人规则。
4. helper 不联网、不读 token；状态文件
   `/var/lib/flylink-rate/state.json`（0600）。
5. token scope 只有 rate.read / rate.receipt.write，节点
   作用域隔离（A 批合同测试覆盖）；disabled 节点回执按
   revoked 判定（B 批补齐），retired 节点 token 本身失效。
6. 防掐死：下限 + 管理类 50Mbps 保底 + 看门狗 24h 放开
   （只放开不收紧）+ 关闭即删规则回滚。
7. 读回判定：命令退出码 0 不算生效，enabled 行读回缺失
   即 failed；后端 ±1Mbps 容差、零读回不算 applied。

## 隔离演练证据与边界

`workers/control-plane/test/node-rate-agent.test.mjs` 以假
tc/nft 状态机演练：双向应用与读回、改速热更新（replace
无删树）、全关回滚、外国 root qdisc 拒绝、无关规则不
误伤、应用失败恢复上一策略、看门狗 24h 放开、心跳回执
与 locked 行。本 VM 内核无 htb/ifb 模块，真内核 tc 行为
（cgroup 标记命中、IFB 镜像、真实吞吐）不在本批证据内，
D 批灰度八步实测才算数。
