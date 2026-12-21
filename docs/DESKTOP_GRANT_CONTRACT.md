# BE-GRANT-01 接口合同 v1（定版，2026-12-19）

```yaml
document_metadata:
  doc_type: canonical
  lifecycle: active
  authority_scope: desktop_grant_contract
  superseded_by: null
  last_verified_at: 2026-12-21
  production_authority: false
```

Yi 拍板 10 项全按推荐。后端隔离签发（M1）实现于 proxy-gateway-minimal
`workers/control-plane/src/desktop-grant-routes.mjs` + migration 0033，
Draft PR，未合并、未部署、不接生产流量。客户端/helper 整合 PR
以本文件为准（audience 单认、challenge 过期字段 `expires_at_ms`）。

## 定版值（单一值，不再双认）

| 项 | 定版 |
|---|---|
| issuer | `flylink-desktop-grant` |
| audience | `windows`（单一值；helper 已删 `windows-service` 双认） |
| Grant 载体 | JWS compact，header `{alg:"ES256", typ:"FLGRANT", kid:<key_id>}`，低 s |
| payload | 21 字段，与 helper GRANT_FIELDS 逐字一致（见下） |
| TTL | 300 秒（issued_at = not_before，expires_at = +300） |
| device_key_id | `sha256("<x>.<y>")` 小写 hex（x/y 为设备公钥 base64url 坐标） |
| 请求 config_hash | 意图哈希 `sha256("flylink-config-v1|<node_id>|<mode>")` |
| Grant config_hash | `sha256(配置投影确切字节)`，helper 对暂存字节自算核对 |
| config_version | `cfg-v1` |
| entitlement_version | `1`（隔离版固定，生产接入时接权益版本源） |
| 三 scope epoch | global/account/device，初值 1，禁用/解绑/换钥递增 |

payload 21 字段：schema_version("1")、signature_format("jws-compact")、
issuer、subject(account_id)、audience、grant_id、session_id、
challenge_id、device_id、device_key_id、config_hash、config_version、
entitlement_version、issued_at、not_before、expires_at、
challenge_nonce、global_revocation_epoch、account_revocation_epoch、
device_revocation_epoch、key_id。

## 接口

注册/解绑/签发要求 Cognito Bearer（portal 池，账号由 identity
binding 解析，不取请求体）。`grant-keys` 例外为公开接口：只发布
公钥半边与黑名单 id、无任何秘密，helper 以固定 origin HTTPS
直连拉取并钉扎（不经客户端转发，客户端不把 access token 交给
helper）。隔离开关：`DESKTOP_GRANT_MODE=isolated` 且注入
`DESKTOP_GRANT_SIGNING_KEYS_JSON`（secret，含私钥 JWK）才工作，
否则一律 503 `GRANT_SERVICE_UNAVAILABLE`、零写入。

### POST /api/desktop/devices/register
请求（与 PR #13 现形状一致）：`{platform:"windows",
audience:"flylink-desktop", alg:"ES256", key_grade:"tpm"|"software",
public_key:{kty:"EC",crv:"P-256",x,y}, client_nonce, issued_at_ms,
proof_signature}`。证明为 9 字段 canonical（`k=v` 换行连接，字段序
v/platform/audience/alg/key_grade/public_key_x/public_key_y/
client_nonce/issued_at_ms）的 ES256 raw r‖s base64url 签名，
issued_at_ms ±5 分钟窗。
响应 200：`{device_id, device_key_id}`。同钥重注册幂等返回同
device_id 不占新名额；解绑后重注册复活并递增 device epoch。
拒绝：`DEVICE_REGISTRATION_INVALID` 400、`DEVICE_PROOF_INVALID` 403、
`DEVICE_REGISTRATION_NONCE_REPLAY` 409、`DEVICE_LIMIT_EXCEEDED` 403
（按套餐 max_devices 计数桌面已注册设备；Android 同池需设备注册表
统一，属生产接入项，未证）、权益类拒绝同下。

### POST /api/desktop/devices/unregister
请求 `{device_id}` → 200 `{device_id, unregistered:true}`，
递增 device epoch；不存在/非本人 404 `DEVICE_NOT_REGISTERED`。

### POST /api/desktop/grants
头 `Idempotency-Key` 必填。请求（与 PR #13 一致）：`{device_id,
session_id, challenge_id, challenge_nonce, config_hash(意图哈希),
node_id, mode, issued_at_ms, proof_signature}`。证明 canonical
字段序 v/platform/audience/device_id/session_id/challenge_id/
challenge_nonce/config_hash/node_id/mode/idempotency_key/
issued_at_ms。
响应 200：`{grant, config_projection(base64url 字节), expires_at_ms,
grant_id}`。投影为 JSON v1（helper 形状：version/endpoint/dns/tun/
killSwitch/allowLan/engineConfig），随签发生成、不存储、不进日志。
Challenge 原子 CAS：并发同 Challenge 至多一张；同幂等键+同语义
重签同一 claims（同 grant_id，TTL 内），但仅当重建投影字节哈希
仍等于 claims.config_hash 且原签发钥仍可发布（轮换后以原 kid
重签，header kid 与 claims.key_id 一致）；投影已变（凭据轮换/
时间字段等非确定性生成）拒绝 503 `GRANT_CONFIG_UNAVAILABLE`，
客户端以新 Challenge+新幂等键重试，绝不返回 helper 必拒的
Grant+投影组合。同键异语义 409
`IDEMPOTENCY_CONFLICT`；已消费 Challenge 新键 409 `CHALLENGE_REPLAY`；
过期重放 410 `GRANT_EXPIRED`。
拒绝：`GRANT_REQUEST_INVALID` 400、`DEVICE_NOT_REGISTERED` 403、
`DEVICE_PROOF_INVALID` 403、`CONFIG_HASH_MISMATCH` 400、
`ENTITLEMENT_EXPIRED` / `TRAFFIC_EXHAUSTED` / `ACCOUNT_DISABLED` 403、
`NODE_NOT_ENTITLED` 403（节点不存在或不在账号权益范围，统一拒绝
不泄露存在性；拒绝不烧 Challenge）、`GRANT_CONFIG_UNAVAILABLE` 503
（节点材料/密钥不可用时拒绝，不编造配置）。投影由服务端真实节点
材料生成：自有节点取订阅渲染同一材料（per-order 用账号自己的
edge 凭据材料解密），三方节点取权益档位+分发路由选中的加密
配置；客户端模板/注入 builder 不能绕过归属校验。

### GET /api/desktop/grant-keys（公开，无 Bearer）
200：`{issuer, audience, keys:[{key_id,kty,crv,x,y,not_before,
not_after,status}], blacklisted_key_ids:[...]}`。双钥轮换：active
新钥签发、retired 旧钥过渡期可验、blacklisted 不发布公钥只列 id。
私钥永不出现在响应/日志/审计。

## 审计
注册/解绑/签发/拒绝全记：account/device/event/result_code/grant_id/
时间。Grant 原文、投影、凭据不进审计与日志。

## 未证 / 生产接入（M6，单独放行）
- 投影已接真实节点材料路径（隔离模式合成材料验证）；生产开启
  前须核对自有节点 bundle 收窄口径与客户端 node_id 命名一致。
- Android 设备同池计数、entitlement_version 真源、连接中失效
  警告后断的服务端通知路径。
- 生产钥托管（KMS/等价）、migration 0033 上生产 D1、模式开关与
  relay 白名单、Yi 真账号小步验证。
- 三线端到端联调：签发→客户端递交→helper 验签→隔离节点流量。
