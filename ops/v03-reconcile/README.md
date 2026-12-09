# v03-reconcile — BWH ↔ E4 脱敏逐行对账（V-03 数据对账件）

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: v03_reconcile
  superseded_by: null
  last_verified_at: 2026-12-01
  production_authority: false
```


版本：1.3.0。只读命令行给定的两个导出文件与已批准偏差清单文件；不连网、
不读任何凭证、不读 `.env`、不连任何 live 库。

## 文件

- `reconcile.mjs` — 对账器本体（通用校验代码、字段映射、两类已批准偏差规则）。
- `run_tests.sh` — 28 项合成回归（含 fail-closed 专项 m1–m4）。
- `gen_h_fixtures.mjs` — 生成 h 系列合成回归夹具（确定性生成，不手工改文件）。
- `repro-v03.mjs` — Yi 亲跑的 A/B 反例复现脚本（由 `run_tests.sh` 调用）。
- `test-fixtures/` — 合成回归夹具（全部主键均为完全虚构值，见下）。
- `README.md` — 本文件。

## 已批准偏差白名单：私有清单 + SHA-256 绑定（脱敏重构，2026-12-01）

真实批准值（父行 switch_ref 1 条 + 延后报价 quote_ref 3 条）**不在源码、
不在夹具、不在本文档中**，只存于独立的私有运行清单文件。清单与审批记录
见工作区 decisions 目录（`V03_APPROVED_DEVIATIONS_MANIFEST_2026-12-01.json`
与同名审批记录）；真实值来源是处置附件
`V03_QUOTES_DISPOSITION_ATTACHMENT_2026-12-01.md` §2.1/§2.2。

运行器载入清单的规则（fail-closed）：

1. 路径：`--manifest <path>` 优先，其次环境变量 `V03_APPROVED_MANIFEST`；
   无路径即拒绝运行（`approved_manifest_missing`，exit 2）。
2. 摘要：算清单文件字节的 SHA-256，须与源码内嵌的已批准摘要常量
   `EXPECTED_MANIFEST_SHA` 一致；不一致即拒绝运行
   （`approved_manifest_sha_mismatch`，exit 2）。清单任何字节改动都会使
   摘要失配；改动清单须同步更新内嵌摘要并形成新的审批记录。
3. 结构：只认形状与类型（表名、主键为非空字符串、报价恰为三条且互不相同、
   两处父行引用一致），不认具体值；非法即拒绝运行
   （`approved_manifest_invalid`，exit 2）。
4. 校验点在截止点 / HWM 校验之后、比对之前：输入错误仍按原错误码先行报告，
   任何比对都不在无有效清单时执行。

正式运行一律用内嵌摘要校验私有清单。

## 正式运行前置：BWH live 只读重核与残余限定（验收包 §3.6）

- 正式运行前，须按处置附件 §5 口径对三条延后报价做一次 BWH live 只读重核
  （在表内、仍 TRIGGER-DANGLING、仍指向获批父行）；任一谓词不成立即停下
  重裁，不得自动补入、不得自动扩大豁免。
- 残余限定：报价行其他比对列的变化，BWH 独有行在工具内无 E4 对照行可比，
  工具无法从导出中检出。

## `--expected-manifest-sha`：只在合成测试夹具上使用

`--expected-manifest-sha <sha>`（或环境变量 `V03_EXPECTED_MANIFEST_SHA`）
用测试合成清单的 SHA 覆盖内嵌摘要。**它只在合成测试夹具上使用，不得成为
绕过正式校验的后门**：`run_tests.sh` 在运行前生成一份合成清单（虚构白名单，
与夹具一致），计算其 SHA 后经环境变量传入；正式运行不得使用该覆盖入口。
合成清单文件（`.test-manifest.json`）在回归结束时删除。

## 合成测试全部用完全虚构的主键

夹具与生成器中的主键 / 父行引用均为全零 / 重复数字填充的虚构值，与真实值
同形但明显虚构，绝不复用真实业务标识。`run_tests.sh` 的泄漏检查断言输出
中不出现任何夹具标识符（含虚构批准值）。

## 运行回归

```sh
./run_tests.sh   # 28 项，末尾须见 ALL SELF-TESTS PASSED，exit 0
```

回归默认从 `PATH` 查找 `node`。CI 使用 `actions/setup-node` 提供的 Node.js 22。
本地可用 `V03_NODE_BIN` 指定 Node.js 可执行文件。

其中 m1–m3 断言 fail-closed 行为：缺清单、摘要不符、清单不可读时工具均以
exit 2 拒绝运行；m4 断言显式 `--manifest` / `--expected-manifest-sha` 旗标
与环境变量路径等价。

## 泄漏扫描（拟提交文件）

对拟提交的全部文件做扫描：处置附件 §2.1/§2.2 所列的四条真实标识（三条
quote_ref + 父行 switch_ref）出现 0 次；并确认 `APPROVED_*` 常量不再含
真实值、夹具无真实业务标识。模式取自处置附件原文，不得把真实值抄进扫描
脚本或报告：

```sh
grep -oE '(quote_|order_)[0-9a-f]{32}' <处置附件路径> | sort -u > /tmp/patterns
grep -r -F -f /tmp/patterns reconcile.mjs run_tests.sh gen_h_fixtures.mjs repro-v03.mjs test-fixtures/
# 预期：无任何输出（0 命中）
```

## 红线

- 真实值绝不进入任何拟提交文件；不许 `git add .`（拟提交树只含本目录的
  脱敏文件，冻结副本与私有清单留在工作区外）。
- 不跑正式 V-03、不冻结、不写库、不部署、不切换；不删记录、不降低标准。
