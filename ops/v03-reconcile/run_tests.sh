#!/usr/bin/env bash
# V-03 reconcile self-test. Pure synthetic fixtures; asserts exit codes, counts,
# and that no output contains any synthetic identifier/value (grep for SYNTH).
# 28 项：原有 a–e（抽查模式）+ 正式模式 f1–f9（Yi 2026-11-27 5 个反例 f1–f5，
# 证据 f6，全量通过 f7，已批准单行偏差 f8，未批准同类行 f9）
# + gA/gB（Yi 2026-11-27 亲跑的 A/B 反例，用 repro-v03.mjs 跑）
# + h1/h3–h8（v1.3.0 延后报价精确例外 7 项：h1 三条准确报价单列、h3 第四条
#   未批准报价、h4 引用关系变化、h5 父行状态变化、h6 commerce_quotes 不豁免、
#   h7 部分符合不得 PASS、h8 父行缺席时前置核对失败；原有父行单列仍由 f8 覆盖，
#   其他 29 张表规则不变由全部 17 项旧回归覆盖）
# + m1–m4（脱敏重构 fail-closed 专项：缺清单、摘要不符、清单不可读均拒绝
#   运行，显式 --manifest / --expected-manifest-sha 旗标与环境变量等价）。
# 已批准偏差清单：reconcile.mjs 运行时从清单载入白名单；本脚本在运行前生成
# 一份合成清单（虚构白名单，与夹具一致），算 SHA 后经环境变量传入；全部夹具
# 与生成器均用完全虚构的主键，真实值绝不出现于此文件或夹具中。
set -u
NODE="${V03_NODE_BIN:-node}"
if ! command -v -- "$NODE" >/dev/null 2>&1; then
  echo 'V-03 self-tests require Node.js on PATH or an executable set in V03_NODE_BIN.' >&2
  exit 127
fi
DIR="$(cd "$(dirname "$0")" && pwd)"
FX="$DIR/test-fixtures"
SCRIPT="$DIR/reconcile.mjs"
fail=0
# --- 已批准偏差合成清单（脱敏重构，2026-12-01）---
# reconcile.mjs 不再内嵌真实批准值，运行时须从清单载入。回归用合成清单：
# 白名单为与夹具一致的完全虚构值（全零 / 重复数字填充，绝不复用真实业务标识），
# 生成后算 SHA 并经 V03_EXPECTED_MANIFEST_SHA 传入（测试专用覆盖入口）。
# 缺清单 / 摘要不符时工具 fail-closed 拒绝运行，见文末 m1–m3 专项断言。
SYNTH_PARENT_REF='order_00000000000000000000000000000000'
SYNTH_QUOTE_1='quote_00000000000000000000000000000000'
SYNTH_QUOTE_2='quote_11111111111111111111111111111111'
SYNTH_QUOTE_3='quote_22222222222222222222222222222222'
SYNTH_SUPERSEDING_REF='order_33333333333333333333333333333333'
TEST_MANIFEST="$DIR/.test-manifest.json"
cat > "$TEST_MANIFEST" <<EOF
{"approved_deviation":{"kind":"approved_superseded_single_row","status":"superseded","switch_ref":"$SYNTH_PARENT_REF","table":"platform_scheduled_plan_switches"},"approved_quotes":{"kind":"approved_deferred_trigger_dangling_quotes","max":3,"parent_switch_ref":"$SYNTH_PARENT_REF","quote_refs":["$SYNTH_QUOTE_1","$SYNTH_QUOTE_2","$SYNTH_QUOTE_3"],"table":"platform_coin_commerce_plan_switch_quotes"},"purpose":"V-03 synthetic test manifest — fictitious identifiers only.","version":1}
EOF
export V03_APPROVED_MANIFEST="$TEST_MANIFEST"
export V03_EXPECTED_MANIFEST_SHA="$(sha256sum "$TEST_MANIFEST" | awk '{print $1}')"
check() { # check <name> <expected-exit> <bwh> <e4> [extra grep checks...]
  local name="$1" want="$2" bwh="$3" e4="$4"; shift 4
  local out rc
  out="$("$NODE" "$SCRIPT" --bwh "$FX/$bwh" --e4 "$FX/$e4" 2>"$DIR/.test-stderr.txt")"; rc=$?
  if [ "$rc" != "$want" ]; then echo "FAIL $name: exit=$rc want=$want"; fail=1; return; fi
  if echo "$out" | grep -q 'SYNTH'; then echo "FAIL $name: output leaks synthetic identifier"; fail=1; return; fi
  if echo "$out" | grep -q 'synthetic-digest'; then echo "FAIL $name: output leaks synthetic value"; fail=1; return; fi
  for pat in "$@"; do
    if ! echo "$out" | grep -qF "$pat"; then echo "FAIL $name: missing [$pat]"; echo "$out"; fail=1; return; fi
  done
  echo "PASS $name (exit=$rc)"
}
check a-identical 0 a-identical-bwh.json a-identical-e4.json '"verdict": "PASS"' '"total_bwh_only": 0' '"total_e4_only": 0' '"total_column_mismatches": 0'
check b-mixed 1 b-mixed-bwh.json b-mixed-e4.json '"verdict": "DIFFERENCES"' '"total_matched_rows": 4' '"total_bwh_only": 2' '"total_e4_only": 2' '"add_count": 1' '"duplicate_pk_bwh": 1'
check c-transform 1 c-transform-bwh.json c-transform-e4.json '"verdict": "DIFFERENCES"' '"total_column_mismatches": 1' '"metadata_json": 1' '"total_matched_rows": 4'
# d-ext: stdout must be empty, stderr only names table+column, exit 3
"$NODE" "$SCRIPT" --bwh "$FX/d-ext-bwh.json" --e4 "$FX/d-ext-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 3 ]; then echo "FAIL d-ext: exit=$rc want=3"; fail=1;
elif [ -s "$DIR/.test-stdout.txt" ]; then echo "FAIL d-ext: stdout not empty"; fail=1;
elif grep -q 'SYNTH' "$DIR/.test-stderr.txt"; then echo "FAIL d-ext: stderr leaks identifier"; fail=1;
elif ! grep -q 'ext_column_detected' "$DIR/.test-stderr.txt"; then echo "FAIL d-ext: missing ext_column_detected"; fail=1;
else echo "PASS d-ext (exit=3)"; fi
# e-cutoff: exit 2, no identifiers anywhere
"$NODE" "$SCRIPT" --bwh "$FX/e-cutoff-bwh.json" --e4 "$FX/e-cutoff-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 2 ]; then echo "FAIL e-cutoff: exit=$rc want=2"; fail=1;
elif grep -q 'SYNTH' "$DIR/.test-stdout.txt" "$DIR/.test-stderr.txt"; then echo "FAIL e-cutoff: leaks identifier"; fail=1;
elif ! grep -q 'cutoff_mismatch_or_missing' "$DIR/.test-stderr.txt"; then echo "FAIL e-cutoff: missing cutoff error"; fail=1;
else echo "PASS e-cutoff (exit=2)"; fi
# --- 正式模式回归（Yi 2026-11-27 亲跑 5 个反例 f1–f5 + 证据 f6 + 全量通过 f7
#     + 已批准单行偏差 f8 + 未批准同类行 f9）。--formal 下任何输入错误都不得 exit 0。
checkf() { # checkf <name> <expected-exit> <bwh> <e4> [must-appear patterns...]
  local name="$1" want="$2" bwh="$3" e4="$4"; shift 4
  local out err rc combined
  out="$("$NODE" "$SCRIPT" --formal --bwh "$FX/$bwh" --e4 "$FX/$e4" 2>"$DIR/.test-stderr.txt")"; rc=$?
  err="$(cat "$DIR/.test-stderr.txt")"
  combined="$out
$err"
  if [ "$rc" != "$want" ]; then echo "FAIL $name: exit=$rc want=$want"; fail=1; return; fi
  if echo "$combined" | grep -q 'SYNTH'; then echo "FAIL $name: output leaks synthetic identifier"; fail=1; return; fi
  if echo "$combined" | grep -q 'synthetic-digest'; then echo "FAIL $name: output leaks synthetic value"; fail=1; return; fi
  if echo "$combined" | grep -q "$SYNTH_PARENT_REF"; then echo "FAIL $name: output leaks approved parent id"; fail=1; return; fi
  if echo "$combined" | grep -q "$SYNTH_QUOTE_1"; then echo "FAIL $name: output leaks approved quote ref"; fail=1; return; fi
  if echo "$combined" | grep -q "$SYNTH_QUOTE_2"; then echo "FAIL $name: output leaks approved quote ref"; fail=1; return; fi
  if echo "$combined" | grep -q "$SYNTH_QUOTE_3"; then echo "FAIL $name: output leaks approved quote ref"; fail=1; return; fi
  if echo "$combined" | grep -q "$SYNTH_SUPERSEDING_REF"; then echo "FAIL $name: output leaks superseding order id"; fail=1; return; fi
  for pat in "$@"; do
    if ! echo "$combined" | grep -qF "$pat"; then echo "FAIL $name: missing [$pat]"; echo "$combined"; fail=1; return; fi
  done
  echo "PASS $name (exit=$rc)"
}
# f1：两份空导出（0 张表）→ exit 2，缺表，标部分验证
checkf f1-empty 2 f1-empty-bwh.json f1-empty-e4.json '"error":"missing_tables_formal"' '"verification_scope":"partial"' '"verdict":"PARTIAL"' '"missing_tables_count":30'
# f3：两边都缺必比列 status → exit 2，缺必填列
checkf f3-missing-col-both 2 f3-missing-col-bwh.json f3-missing-col-e4.json '"error":"missing_required_column"' '"column":"status"'
# f4：一边缺列、一边是 null → exit 2，缺必填列（正式模式）
checkf f4-missing-vs-null 2 f4-missing-vs-null-bwh.json f4-missing-vs-null-e4.json '"error":"missing_required_column"' '"column":"status"'
# f4 补充（非正式模式）：缺字段与 null 分开计数，不当“一致”→ exit 1 DIFFERENCES
"$NODE" "$SCRIPT" --bwh "$FX/f4-missing-vs-null-bwh.json" --e4 "$FX/f4-missing-vs-null-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 1 ]; then echo "FAIL f4-spot-separation: exit=$rc want=1"; fail=1;
elif ! grep -q '"verdict": "DIFFERENCES"' "$DIR/.test-stdout.txt"; then echo "FAIL f4-spot-separation: verdict not DIFFERENCES"; fail=1;
elif ! grep -q '"missing_field_bwh"' "$DIR/.test-stdout.txt"; then echo "FAIL f4-spot-separation: missing_field_bwh absent"; fail=1;
elif ! grep -q '"null_e4"' "$DIR/.test-stdout.txt"; then echo "FAIL f4-spot-separation: null_e4 absent"; fail=1;
elif grep -q 'SYNTH' "$DIR/.test-stdout.txt"; then echo "FAIL f4-spot-separation: leaks identifier"; fail=1;
else echo "PASS f4-spot-separation (exit=1)"; fi
# f5：两边同一个无效截止时间 → exit 2，截止点无效
checkf f5-invalid-cutoff 2 f5-invalid-cutoff-bwh.json f5-invalid-cutoff-e4.json '"error":"cutoff_invalid"'
# f6：截止点字符串合法且相同，但无截止点证据 → exit 2，只比字符串不够
checkf f6-no-evidence 2 f6-no-evidence-bwh.json f6-no-evidence-e4.json '"error":"cutoff_evidence_missing"'
# f7：正式模式全量通过（30 张表 + 同快照证据，两侧完全相同）→ exit 0 PASS
checkf f7-formal-pass 0 f7-formal-pass-bwh.json f7-formal-pass-e4.json '"verdict": "PASS"' '"mode": "formal"' '"verification_scope": "full"' '"tables_compared": 30' '"total_bwh_only": 0' '"total_e4_only": 0' '"total_column_mismatches": 0' '"acceptance_evidence": true'
# f8：已批准单行偏差单列（BWH 独有 superseded 行，批准订单）→ exit 0，不计差异
checkf f8-approved-deviation 0 f8-approved-deviation-bwh.json f8-approved-deviation-e4.json '"verdict": "PASS"' '"total_bwh_only": 0' '"total_approved_deviation_rows": 1' '"kind": "approved_superseded_single_row"'
# f9：未批准的同类 superseded 行 → exit 1，不做整类豁免
checkf f9-unapproved-deviation 1 f9-unapproved-deviation-bwh.json f9-unapproved-deviation-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 1' '"total_approved_deviation_rows": 0'
# --- v1.3.0 延后报价精确例外回归（Yi 2026-12-01 方案 B 裁决的 8 个场景；
#     场景 1 原有父行单列由 f8 覆盖，场景 8 其他 29 张表规则不变由全部 17 项旧回归覆盖）---
# h1：三条准确报价 + 父行全部豁免 → exit 0 PASS，批准 4 行（父行 1 + 报价 3）
checkf h1-quotes-approved 0 h1-quotes-approved-bwh.json h1-quotes-approved-e4.json '"verdict": "PASS"' '"mode": "formal"' '"tables_compared": 30' '"total_bwh_only": 0' '"total_e4_only": 0' '"total_approved_deviation_rows": 4' '"approved_deviation_rows_total": 4' '"unapproved_bwh_only": 0' '"unapproved_e4_only": 0' '"kind": "approved_deferred_trigger_dangling_quotes"' '"acceptance_evidence": true'
# h3：第四条未批准报价 → exit 1，bwh_only 1，批准仍为 4 行
checkf h3-quotes-fourth-unapproved 1 h3-quotes-fourth-unapproved-bwh.json h3-quotes-fourth-unapproved-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 1' '"total_approved_deviation_rows": 4'
# h4：一条报价的 cancels_switch_ref 改指他行 → exit 1，bwh_only 1，批准 3 行
checkf h4-quotes-parent-ref-changed 1 h4-quotes-parent-ref-changed-bwh.json h4-quotes-parent-ref-changed-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 1' '"total_approved_deviation_rows": 3'
# h5：父行 status 改为 scheduled → 两类豁免同时失效，exit 1，bwh_only 4，批准 0 行
checkf h5-quotes-parent-status-changed 1 h5-quotes-parent-status-changed-bwh.json h5-quotes-parent-status-changed-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 4' '"total_approved_deviation_rows": 0'
# h6：commerce_quotes 表出现 BWH 独有行（主键取一条已批准 quote_ref）→ 正常报差异，exit 1，批准 0 行
checkf h6-commerce-quotes-not-exempt 1 h6-commerce-quotes-not-exempt-bwh.json h6-commerce-quotes-not-exempt-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 1' '"total_approved_deviation_rows": 0'
# h7：三条报价只有两条符合（第三条主键未批准）→ 不得 PASS，exit 1，bwh_only 1，批准 3 行
checkf h7-quotes-partial 1 h7-quotes-partial-bwh.json h7-quotes-partial-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 1' '"total_approved_deviation_rows": 3'
# h8：父行缺席 → 前置核对失败，报价豁免不触发，exit 1，bwh_only 3，批准 0 行
checkf h8-quotes-parent-absent 1 h8-quotes-parent-absent-bwh.json h8-quotes-parent-absent-e4.json '"verdict": "DIFFERENCES"' '"total_bwh_only": 3' '"total_approved_deviation_rows": 0'
# f2：--tables 拼错（不存在的表名）→ exit 2，表名未知（正式模式）
"$NODE" "$SCRIPT" --formal --bwh "$FX/f7-formal-pass-bwh.json" --e4 "$FX/f7-formal-pass-e4.json" --tables platform_accounts,nonexistent_table_xyz >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 2 ]; then echo "FAIL f2-bad-tables: exit=$rc want=2"; fail=1;
elif [ -s "$DIR/.test-stdout.txt" ]; then echo "FAIL f2-bad-tables: stdout not empty"; fail=1;
elif ! grep -q 'unknown_table_in_tables_arg' "$DIR/.test-stderr.txt"; then echo "FAIL f2-bad-tables: missing unknown_table_in_tables_arg"; fail=1;
elif ! grep -q 'nonexistent_table_xyz' "$DIR/.test-stderr.txt"; then echo "FAIL f2-bad-tables: missing bad table name"; fail=1;
else echo "PASS f2-bad-tables (exit=2)"; fi
# gA/gB：Yi 2026-11-27 亲跑的 A/B 反例（repro-v03.mjs，脱敏后形式，原文见冻结副本）。
# 修后 A 须 exit 2（高水位与导出行数不符），B 须 exit 1（两条都算差异），均不报 PASS。
# 注意：Node 22 在代理环境变量在场时会往 stderr 写 UNDICI-EHPA 警告，repro
# 对 A 的报错做 JSON.parse(stderr) 会被警告打断——回归里先清掉代理变量再跑
# repro（脚本本身不联网，清变量不影响比对；脚本文件本身不动）。
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy -u NODE_USE_ENV_PROXY "$NODE" "$DIR/repro-v03.mjs" "$SCRIPT" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 0 ]; then echo "FAIL repro-v03: runner exit=$rc want=0"; fail=1;
else
  a_line="$(grep '^A ' "$DIR/.test-stdout.txt" || true)"
  b_line="$(grep '^B ' "$DIR/.test-stdout.txt" || true)"
  if ! echo "$a_line" | grep -q '"exit":2'; then echo "FAIL gA-hwm-mismatch: A not exit 2 [$a_line]"; fail=1;
  elif ! echo "$a_line" | grep -q 'hwm_row_count_mismatch'; then echo "FAIL gA-hwm-mismatch: missing hwm_row_count_mismatch [$a_line]"; fail=1;
  elif echo "$a_line" | grep -q '"verdict":"PASS"'; then echo "FAIL gA-hwm-mismatch: A reports PASS [$a_line]"; fail=1;
  elif ! echo "$b_line" | grep -q '"exit":1'; then echo "FAIL gB-deviation-two-rows: B not exit 1 [$b_line]"; fail=1;
  elif ! echo "$b_line" | grep -q '"verdict":"DIFFERENCES"'; then echo "FAIL gB-deviation-two-rows: B verdict not DIFFERENCES [$b_line]"; fail=1;
  elif ! echo "$b_line" | grep -q '"approved_deviation_rows":0'; then echo "FAIL gB-deviation-two-rows: B approved rows not 0 [$b_line]"; fail=1;
  elif echo "$b_line" | grep -q '"verdict":"PASS"'; then echo "FAIL gB-deviation-two-rows: B reports PASS [$b_line]"; fail=1;
  elif grep -q "$SYNTH_PARENT_REF" "$DIR/.test-stdout.txt" "$DIR/.test-stderr.txt"; then echo "FAIL repro-v03: output leaks approved parent id"; fail=1;
  elif grep -q 'SYNTH' "$DIR/.test-stdout.txt" "$DIR/.test-stderr.txt"; then echo "FAIL repro-v03: output leaks synthetic identifier"; fail=1;
  else echo "PASS gA-hwm-mismatch (exit=2)"; echo "PASS gB-deviation-two-rows (exit=1)"; fi
fi
# --- fail-closed 专项断言（脱敏重构，2026-12-01）：无清单 / 摘要不符 / 清单
#     不可读时工具拒绝运行（exit 2），不进入比对；f7 夹具本身可 PASS，失败只
#     能来自清单门。另用显式 --manifest / --expected-manifest-sha 旗标跑 h1，
#     证明旗标路径与环境变量路径等价。---
# m1：缺清单（清掉两个环境变量且不传旗标）→ exit 2，approved_manifest_missing
env -u V03_APPROVED_MANIFEST -u V03_EXPECTED_MANIFEST_SHA "$NODE" "$SCRIPT" --formal --bwh "$FX/f7-formal-pass-bwh.json" --e4 "$FX/f7-formal-pass-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 2 ]; then echo "FAIL m1-manifest-missing: exit=$rc want=2"; fail=1;
elif ! grep -q 'approved_manifest_missing' "$DIR/.test-stderr.txt"; then echo "FAIL m1-manifest-missing: missing error code"; fail=1;
else echo "PASS m1-manifest-missing (exit=2)"; fi
# m2：摘要不符（环境变量给错 SHA）→ exit 2，approved_manifest_sha_mismatch
V03_EXPECTED_MANIFEST_SHA=0000000000000000000000000000000000000000000000000000000000000000 "$NODE" "$SCRIPT" --formal --bwh "$FX/f7-formal-pass-bwh.json" --e4 "$FX/f7-formal-pass-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 2 ]; then echo "FAIL m2-manifest-sha-mismatch: exit=$rc want=2"; fail=1;
elif ! grep -q 'approved_manifest_sha_mismatch' "$DIR/.test-stderr.txt"; then echo "FAIL m2-manifest-sha-mismatch: missing error code"; fail=1;
else echo "PASS m2-manifest-sha-mismatch (exit=2)"; fi
# m3：清单路径不存在 → exit 2，approved_manifest_unreadable
env -u V03_APPROVED_MANIFEST -u V03_EXPECTED_MANIFEST_SHA "$NODE" "$SCRIPT" --formal --manifest "$DIR/.nonexistent-manifest.json" --bwh "$FX/f7-formal-pass-bwh.json" --e4 "$FX/f7-formal-pass-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 2 ]; then echo "FAIL m3-manifest-unreadable: exit=$rc want=2"; fail=1;
elif ! grep -q 'approved_manifest_unreadable' "$DIR/.test-stderr.txt"; then echo "FAIL m3-manifest-unreadable: missing error code"; fail=1;
else echo "PASS m3-manifest-unreadable (exit=2)"; fi
# m4：显式旗标 --manifest / --expected-manifest-sha 跑 h1 → exit 0 PASS
env -u V03_APPROVED_MANIFEST -u V03_EXPECTED_MANIFEST_SHA "$NODE" "$SCRIPT" --formal --manifest "$TEST_MANIFEST" --expected-manifest-sha "$V03_EXPECTED_MANIFEST_SHA" --bwh "$FX/h1-quotes-approved-bwh.json" --e4 "$FX/h1-quotes-approved-e4.json" >"$DIR/.test-stdout.txt" 2>"$DIR/.test-stderr.txt"; rc=$?
if [ "$rc" != 0 ]; then echo "FAIL m4-manifest-flags: exit=$rc want=0"; fail=1;
elif ! grep -q '"verdict": "PASS"' "$DIR/.test-stdout.txt"; then echo "FAIL m4-manifest-flags: verdict not PASS"; fail=1;
elif ! grep -q '"total_approved_deviation_rows": 4' "$DIR/.test-stdout.txt"; then echo "FAIL m4-manifest-flags: approved rows not 4"; fail=1;
else echo "PASS m4-manifest-flags (exit=0)"; fi
rm -f "$DIR/.test-stdout.txt" "$DIR/.test-stderr.txt" "$TEST_MANIFEST"
if [ "$fail" = 0 ]; then echo "ALL SELF-TESTS PASSED"; else echo "SELF-TESTS FAILED"; exit 1; fi
