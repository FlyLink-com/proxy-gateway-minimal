#!/usr/bin/env node
// v03-reconcile — BWH <-> E4 脱敏逐行对账（V-03 数据对账件）v1.3.0
// ---------------------------------------------------------------------------
// 用途：比对同一截止点的两份快照/只读导出（BWH 侧一份、E4 侧一份），逐行比对主键
//   匹配 + 关键字段值比对。映射见 ~/workspace/d1-load-2026-11-22/decisions/
//   V03_FIELD_MAPPING_2026-11-27.md 附录 A；本脚本内嵌同一映射（单文件可复核）。
// 输入格式（JSON，二选一）：
//   多表：{"cutoff": "<ISO 时间>", "cutoff_evidence": {...}, "tables": [{"table": "<表名>",
//          "rows": [{"pk": {"<主键列>": <值>}, "fields": {"<比对列>": <值>}}]}]}
//   单表：{"table": "<表名>", "cutoff": "<ISO 时间>", "rows": [...]}
//   pk 只用于行匹配；fields 只放映射的比对列（DEFER 列、
//   platform_accounts.metadata_json、EXT 列一律不放进导出文件）。
//   值类型按 JSON 自然类型：TEXT -> 字符串、INTEGER -> 数字、NULL -> null。
// 模式：
//   默认（spot-check）：快速抽查。比对导出里出现的表；缺表、缺列、截止点无证据
//     均不报错（缺字段只记数、不当“一致”）。spot-check 的 PASS 不是验收证据，
//     报告里 mode="spot-check"、acceptance_evidence=false。
//   --formal（正式模式）：唯一可用于 V-03 正式验收的模式。要求：
//     (a) 30 张装载表在 BWH 侧和 E4 侧都显式出现，任一侧缺表即报错 exit 2；
//     (b) 必填比对列任一侧缺失即报错 exit 2；缺字段与 null 分开计数，缺字段
//         永不当“一致”；
//     (c) cutoff 须是合法 ISO-8601 时间戳，且两边须附同一份截止点证据
//         （cutoff_evidence：snapshot_id 或 hwm），只比字符串不够；HWM 证据
//         还须与导出行数逐表核对（HWM 称某表 N 行，导出该表实际须为 N 行，
//         不符即拒绝验收 exit 2，空表配非零 HWM 必拒）；
//     (d) --tables 只查部分表时，结果标为 PARTIAL（exit 1），永不报 PASS；
//     (e) 两类已批准偏差单列于 approved_deviations，不计入差异：
//         ① platform_scheduled_plan_switches 中获批的那一行（主键
//         switch_ref、status 为 superseded、方向为 BWH 独有，全局最多豁免
//         一条）；② platform_coin_commerce_plan_switch_quotes 中获批的三条
//         延后报价（主键 quote_ref 为获批三值之一、cancels_switch_ref 仍指
//         向获批 superseded 父行、父行在 BWH 导出中仍为 superseded、方向为
//         BWH 独有，全局最多豁免三条）。其余同类行一律按差异计，不做整类豁免。
//   已批准偏差白名单（脱敏重构，2026-12-01）：真实批准值不在源码中，运行时
//     从私有清单载入——路径由 --manifest <path> 或环境变量
//     V03_APPROVED_MANIFEST 指定；清单 SHA-256 须与源码内嵌的已批准摘要
//     EXPECTED_MANIFEST_SHA 一致（或测试专用的 --expected-manifest-sha
//     覆盖值一致），不一致、缺失、不可读或结构非法即 fail-closed 拒绝运行
//     （exit 2），不进入比对。--expected-manifest-sha 只在合成测试夹具上
//     使用，不得成为绕过正式校验的后门（见 README.md）。清单格式与审批
//     记录见私有运行清单文件；公开仓库只留本通用代码。
// 脱敏铁规：源码与输出均不含任何真实标识符：输出只含工具名、版本、模式、
//   cutoff、表名、列名、计数与结论；不含任何单元格值、不含任何主键值。
//   差异只按列名记“某列不一致的行数”。
// 本脚本不连网、不读任何凭证、不读 .env、不连任何 live 库；只读命令行给定的
//   两个导出文件与已批准偏差清单文件。退出码：0 完整 PASS / 1 DIFFERENCES
//   或 PARTIAL / 2 用法或文件或截止点或缺表或缺列或清单错误 / 3 检出 EXT
//   列名，中止。任何输入错误都不得退出 0；PARTIAL 与 PASS 用不同退出码区分。
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const VERSION = '1.3.0';
const TOOL = 'v03-reconcile';
const EXT_COLUMNS = new Set(["encrypted_totp_secret", "subscription_url", "next_action_url", "checkout_url", "checkout_qr_code", "email", "message"]);
// 已批准偏差白名单（脱敏重构，2026-12-01）：真实批准值不在源码中。
//   ① 唯一已批准单行偏差（r5 已知偏差，见映射文档 §2.2）：
//     platform_scheduled_plan_switches 中获批的那一行，E4 触发器永久拒收。
//     豁免只匹配这一行，且只在 BWH 独有方向单列；其余 superseded 行一律
//     按差异计，不做整类豁免。该行的 superseded_by_order_ref 是另一订单，
//     不作匹配条件——主键已唯一确定该行。
//   ② 延后报价精确例外（v1.3.0，Yi 2026-12-01 方案 B 裁决；处置附件
//     V03_QUOTES_DISPOSITION_ATTACHMENT_2026-12-01）：
//     platform_coin_commerce_plan_switch_quotes 中获批的三条报价
//     （TRIGGER-DANGLING）。豁免只匹配这三行，且只在 BWH 独有方向单列；
//     须同时满足——主键 quote_ref 为获批三值之一、cancels_switch_ref 仍指
//     向获批 superseded 父行、父行在 BWH 导出中仍为 superseded、全局最多
//     豁免三条；其余报价行一律按差异计，不做整类豁免。
//     TRIGGER-DANGLING 的定义见处置附件 §3/§6：目标库触发器
//     plan_switch_quotes_cancel_ref_guard 在被取消的 scheduled 行不存在或
//     状态不是 scheduled 时拒收插入；父行状态由本工具在运行前置核对（父行
//     在 BWH 导出中须为 superseded，否则报价豁免不触发）。commerce_quotes
//     表永不豁免。
//   真实值来源：私有运行清单（见 loadApprovedManifest）；清单 SHA-256 须与
//     内嵌摘要 EXPECTED_MANIFEST_SHA 一致，否则 fail-closed 拒绝运行。
//     输出里只出现表名、种类与计数，永不输出任何主键值本身。
//   常量名保留 APPROVED_DEVIATION_ORDER_REF（repro-v03.mjs 按此名读取，
//     不得改名）；其值在运行前由清单载入（见 loadApprovedManifest）。
//   内嵌摘要是清单文件字节的 SHA-256（摘要本身不含真实值）；清单任何字节
//     改动都会使摘要失配、运行器拒绝接受，改动清单须同步更新摘要与审批记录。
const EXPECTED_MANIFEST_SHA = 'c5ec5ad4c8e58e2df2a77396794b963f5cbd5835af1e493097be5d0e532470ff';
const APPROVED_DEVIATION_TABLE = 'platform_scheduled_plan_switches';
let APPROVED_DEVIATION_ORDER_REF = null;
let APPROVED_DEVIATION_SWITCH_REF = null;
const APPROVED_DEVIATION_KIND = 'approved_superseded_single_row';
const APPROVED_QUOTES_TABLE = 'platform_coin_commerce_plan_switch_quotes';
let APPROVED_QUOTE_REFS = [];
let APPROVED_QUOTES_PARENT_REF = null;
const APPROVED_QUOTES_KIND = 'approved_deferred_trigger_dangling_quotes';
const APPROVED_QUOTES_MAX = 3;

// 载入已批准偏差私有清单（fail-closed）。返回 { ok: true } 或 { error }。
// 路径：--manifest <path> 优先，其次环境变量 V03_APPROVED_MANIFEST；无路径
// 即 approved_manifest_missing。预期摘要：--expected-manifest-sha 优先，其
// 次环境变量 V03_EXPECTED_MANIFEST_SHA，最后内嵌常量 EXPECTED_MANIFEST_SHA；
// 覆盖入口只在合成测试夹具上使用（run_tests.sh 生成合成清单并传入其 SHA）。
// 结构校验只认形状与类型（表名、主键为非空字符串、报价恰为三条且互不相同、
// 两处父行引用一致），不认具体值；任一不符即 approved_manifest_invalid。
function loadApprovedManifest(argv) {
  const manifestPath = argValue(argv, '--manifest') || process.env.V03_APPROVED_MANIFEST || null;
  if (!manifestPath) return { error: 'approved_manifest_missing' };
  let bytes;
  try {
    bytes = readFileSync(manifestPath);
  } catch {
    return { error: 'approved_manifest_unreadable' };
  }
  const expected = argValue(argv, '--expected-manifest-sha')
    || process.env.V03_EXPECTED_MANIFEST_SHA
    || EXPECTED_MANIFEST_SHA;
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) return { error: 'approved_manifest_sha_mismatch' };
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf-8'));
  } catch {
    return { error: 'approved_manifest_invalid' };
  }
  const dev = doc && typeof doc === 'object' ? doc.approved_deviation : null;
  const quo = doc && typeof doc === 'object' ? doc.approved_quotes : null;
  const maxOk = quo && (quo.max === undefined || quo.max === APPROVED_QUOTES_MAX);
  if (!dev || typeof dev !== 'object' || dev.table !== APPROVED_DEVIATION_TABLE
    || typeof dev.switch_ref !== 'string' || dev.switch_ref.length === 0
    || !quo || typeof quo !== 'object' || quo.table !== APPROVED_QUOTES_TABLE
    || typeof quo.parent_switch_ref !== 'string' || quo.parent_switch_ref.length === 0
    || !Array.isArray(quo.quote_refs) || quo.quote_refs.length !== APPROVED_QUOTES_MAX
    || quo.quote_refs.some((r) => typeof r !== 'string' || r.length === 0)
    || new Set(quo.quote_refs).size !== APPROVED_QUOTES_MAX
    || quo.parent_switch_ref !== dev.switch_ref
    || !maxOk) {
    return { error: 'approved_manifest_invalid' };
  }
  APPROVED_DEVIATION_ORDER_REF = dev.switch_ref;
  APPROVED_DEVIATION_SWITCH_REF = dev.switch_ref;
  APPROVED_QUOTE_REFS = [...quo.quote_refs];
  APPROVED_QUOTES_PARENT_REF = quo.parent_switch_ref;
  return { ok: true };
}
// cutoff 必须是带时间的合法 ISO-8601 时间戳（日期-only、非法月日时分一律拒绝）。
const ISO_CUTOFF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// 冻结快照 ID 形如 s2s-d1-freeze-20261126-r5 / s2s-d1-freeze-20261127-drill。
const SNAPSHOT_ID_RE = /^s2s-d1-freeze-\d{8}-[A-Za-z0-9-]+$/;
const MAPPING = {
  "platform_accounts": {
    "pk": [
      "id"
    ],
    "compare": [
      "owner_ref",
      "status",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_audit_events": {
    "pk": [
      "id"
    ],
    "compare": [
      "entity_type",
      "entity_ref",
      "action",
      "actor_ref",
      "created_at",
      "metadata_json"
    ],
    "transform": [
      "metadata_json"
    ]
  },
  "platform_coin_commerce_fulfillment_receipts": {
    "pk": [
      "receipt_ref"
    ],
    "compare": [
      "command_ref",
      "effect_ref",
      "status",
      "safe_code",
      "recorded_at"
    ],
    "transform": []
  },
  "platform_coin_commerce_offer_versions": {
    "pk": [
      "offer_version_ref"
    ],
    "compare": [
      "offer_ref",
      "version",
      "status",
      "category",
      "title_zh",
      "title_en",
      "summary_zh",
      "summary_en",
      "important_notices_zh_json",
      "important_notices_en_json",
      "base_coin_units",
      "reference_currency",
      "reference_amount_minor",
      "accepted_coin_types_json",
      "delivery_kind",
      "duration_days",
      "monthly_traffic_gb",
      "traffic_gb",
      "never_expires",
      "discount_basis_points",
      "created_at",
      "published_at",
      "retired_at"
    ],
    "transform": []
  },
  "platform_coin_commerce_order_events": {
    "pk": [
      "event_ref"
    ],
    "compare": [
      "order_ref",
      "event_type",
      "safe_code",
      "actor_type",
      "actor_ref",
      "occurred_at"
    ],
    "transform": []
  },
  "platform_coin_commerce_orders": {
    "pk": [
      "order_ref"
    ],
    "compare": [
      "account_id",
      "quote_ref",
      "offer_version_ref",
      "hold_ref",
      "amount_units",
      "offer_snapshot_json",
      "allocation_snapshot_json",
      "payment_status",
      "cancel_until",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_coin_commerce_plan_switch_quotes": {
    "pk": [
      "quote_ref"
    ],
    "compare": [
      "account_id",
      "entitlement_id",
      "kind",
      "from_offer_version_ref",
      "to_offer_version_ref",
      "snapshot_valid_from",
      "snapshot_valid_until",
      "list_price_units",
      "credit_units",
      "pending_credit_units",
      "charge_units",
      "cancels_switch_ref",
      "effective_at",
      "created_at"
    ],
    "transform": []
  },
  "platform_coin_commerce_quotes": {
    "pk": [
      "quote_ref"
    ],
    "compare": [
      "account_id",
      "offer_version_ref",
      "wallet_version",
      "amount_units",
      "applied_discount_basis_points",
      "purchase_availability",
      "shortfall_units",
      "allocation_json",
      "before_balance_json",
      "after_balance_json",
      "status",
      "created_at",
      "expires_at",
      "consumed_at"
    ],
    "transform": []
  },
  "platform_coin_credit_origins": {
    "pk": [
      "credit_origin_ref"
    ],
    "compare": [
      "wallet_ref",
      "coin_type",
      "source_type",
      "source_ref",
      "source_digest",
      "operation_ref",
      "lot_ref",
      "created_at"
    ],
    "transform": []
  },
  "platform_coin_hold_allocations": {
    "pk": [
      "allocation_ref"
    ],
    "compare": [
      "hold_ref",
      "lot_ref",
      "allocation_sequence",
      "allocated_units",
      "created_at"
    ],
    "transform": []
  },
  "platform_coin_lots": {
    "pk": [
      "lot_ref"
    ],
    "compare": [
      "wallet_ref",
      "coin_type",
      "credit_origin_ref",
      "issued_units",
      "pending_units",
      "available_units",
      "held_units",
      "consumed_units",
      "reversed_units",
      "expired_units",
      "source_type",
      "source_ref",
      "policy_ref",
      "policy_version",
      "expires_at",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_coin_wallets": {
    "pk": [
      "wallet_ref"
    ],
    "compare": [
      "account_id",
      "status",
      "version",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_edge_agent_leases": {
    "pk": [
      "lease_ref"
    ],
    "compare": [
      "agent_ref",
      "node_ref",
      "channel_ref",
      "desired_state_ref",
      "status",
      "acquired_at",
      "renewed_at",
      "expires_at"
    ],
    "transform": []
  },
  "platform_edge_apply_receipts": {
    "pk": [
      "id"
    ],
    "compare": [
      "channel_ref",
      "desired_state_ref",
      "status",
      "add_count",
      "revoke_count",
      "rotate_count",
      "unchanged_count",
      "config_test_ok",
      "service_active",
      "listener_udp443",
      "backup_ref",
      "rollback_ref",
      "applied_at",
      "created_at"
    ],
    "transform": []
  },
  "platform_edge_registered_nodes": {
    "pk": [
      "node_ref"
    ],
    "compare": [
      "provider_ref",
      "region_ref",
      "role_ref",
      "channel_refs_json",
      "image_manifest_ref",
      "release_ref",
      "lifecycle",
      "status",
      "first_boot_packet_ref",
      "registered_at",
      "updated_at",
      "metadata_json"
    ],
    "transform": [
      "metadata_json"
    ]
  },
  "platform_entitlements": {
    "pk": [
      "id"
    ],
    "compare": [
      "account_id",
      "plan",
      "status",
      "valid_from",
      "valid_until",
      "max_artifacts",
      "max_devices",
      "traffic_limit_bytes",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_issued_subscription_links": {
    "pk": [
      "id"
    ],
    "compare": [
      "request_id",
      "tenant_ref",
      "artifact_ref",
      "status",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_portal_edge_credentials": {
    "pk": [
      "request_id",
      "edge_channel_ref"
    ],
    "compare": [
      "edge_credential_ref",
      "edge_material_digest",
      "ordinal"
    ],
    "transform": []
  },
  "platform_portal_second_factor_challenges": {
    "pk": [
      "id"
    ],
    "compare": [
      "account_id",
      "challenge_hash",
      "allowed_factors_json",
      "status",
      "failure_count",
      "expires_at",
      "used_at",
      "created_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_portal_sessions": {
    "pk": [
      "id"
    ],
    "compare": [
      "account_id",
      "entry_id",
      "auth_method",
      "status",
      "issued_at",
      "expires_at",
      "revoked_at",
      "updated_at"
    ],
    "transform": []
  },
  "platform_quota_counters": {
    "pk": [
      "account_id",
      "entitlement_id",
      "metric",
      "period"
    ],
    "compare": [
      "amount",
      "updated_at"
    ],
    "transform": []
  },
  "platform_referral_accruals": {
    "pk": [
      "account_id"
    ],
    "compare": [
      "reward_units",
      "reward_lot_ref",
      "confirmation_at",
      "risk_approved",
      "refunded_paid_units",
      "reversed_units",
      "status",
      "updated_at"
    ],
    "transform": []
  },
  "platform_referral_bindings": {
    "pk": [
      "account_id"
    ],
    "compare": [
      "referrer_id",
      "touch_digest",
      "registered_at"
    ],
    "transform": []
  },
  "platform_referral_events": {
    "pk": [
      "event_ref"
    ],
    "compare": [
      "account_id",
      "kind",
      "digest",
      "occurred_at"
    ],
    "transform": []
  },
  "platform_referral_origins": {
    "pk": [
      "account_id"
    ],
    "compare": [
      "lot_ref",
      "payment_order_ref",
      "referrer_id",
      "paid_units",
      "credited_at",
      "policy_json",
      "created_at"
    ],
    "transform": []
  },
  "platform_referral_policies": {
    "pk": [
      "policy_ref",
      "version"
    ],
    "compare": [
      "effective_at",
      "policy_json",
      "digest"
    ],
    "transform": []
  },
  "platform_referral_touches": {
    "pk": [
      "token_digest"
    ],
    "compare": [
      "referrer_id",
      "observed_at",
      "expires_at"
    ],
    "transform": []
  },
  "platform_scheduled_plan_switches": {
    "pk": [
      "switch_ref"
    ],
    "compare": [
      "account_id",
      "entitlement_id",
      "from_offer_version_ref",
      "to_offer_version_ref",
      "effective_at",
      "paid_units",
      "status",
      "created_at",
      "resolved_at",
      "superseded_by_order_ref"
    ],
    "transform": []
  },
  "platform_usage_counter_cursors": {
    "pk": [
      "source_ref",
      "channel_ref",
      "edge_credential_ref"
    ],
    "compare": [
      "upload_bytes",
      "download_bytes",
      "observed_at",
      "epoch",
      "updated_at"
    ],
    "transform": []
  },
  "platform_usage_rollups": {
    "pk": [
      "edge_credential_ref"
    ],
    "compare": [
      "account_id",
      "entitlement_id",
      "request_id",
      "channel_ref",
      "upload_bytes",
      "download_bytes",
      "total_bytes",
      "last_observed_at",
      "updated_at"
    ],
    "transform": []
  }
};

// 与装载执行器 transformJsonColumn / canonicalJson 相同的规范化：递归按键排序。
function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function valuesEqual(a, b, isTransform) {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) return aNull && bNull; // NULL 只等于 NULL
  if (isTransform) {
    // TRANSFORM 列（metadata_json）：两侧先解析 JSON 再按规范化文本比对；
    // 任一侧不是合法 JSON 字符串即记不一致（不抛错、不输出原值）。
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    let pa; let pb;
    try { pa = JSON.parse(a); } catch { return false; }
    try { pb = JSON.parse(b); } catch { return false; }
    return canonicalJson(pa) === canonicalJson(pb);
  }
  if (typeof a !== typeof b) return false; // TEXT 前导零逐字比对，禁 CAST
  return a === b;
}

function pkKey(pk, pkCols) {
  // 类型敏感：JSON.stringify 区分 "1" 与 1、null 与 "null"。
  return JSON.stringify(pkCols.map((c) => pk[c]));
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function readExport(path, label) {
  let text;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return { error: `cannot_read_${label}_file` };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { error: `invalid_json_${label}_file` };
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { error: `invalid_shape_${label}_file` };
  }
  const tables = [];
  if (Array.isArray(doc.tables)) {
    for (const t of doc.tables) {
      if (t && typeof t === 'object' && typeof t.table === 'string' && Array.isArray(t.rows)) {
        tables.push({ table: t.table, rows: t.rows });
      }
    }
    return { cutoff: doc.cutoff, cutoff_evidence: doc.cutoff_evidence, tables };
  }
  if (typeof doc.table === 'string' && Array.isArray(doc.rows)) {
    return { cutoff: doc.cutoff, cutoff_evidence: doc.cutoff_evidence, tables: [{ table: doc.table, rows: doc.rows }] };
  }
  return { error: `invalid_shape_${label}_file` };
}

function collectRows(exported, side) {
  // 返回 {byTable: Map<table, rows[]>, error?}；EXT 列名一经发现立即中止（只报列名）。
  const byTable = new Map();
  for (const t of exported.tables) {
    const list = byTable.get(t.table) || [];
    for (const row of t.rows) {
      if (row && typeof row === 'object') {
        for (const key of Object.keys(row.pk || {})) {
          if (EXT_COLUMNS.has(key)) return { error: 'ext_column_detected', table: t.table, column: key, side };
        }
        for (const key of Object.keys(row.fields || {})) {
          if (EXT_COLUMNS.has(key)) return { error: 'ext_column_detected', table: t.table, column: key, side };
        }
      }
      list.push(row);
    }
    byTable.set(t.table, list);
  }
  return { byTable };
}

function indexRows(rows, pkCols) {
  const map = new Map();
  let duplicates = 0;
  let malformed = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !row.pk || typeof row.pk !== 'object'
      || !row.fields || typeof row.fields !== 'object'
      || pkCols.some((c) => !(c in row.pk) || row.pk[c] === undefined)) {
      malformed += 1;
      continue;
    }
    const key = pkKey(row.pk, pkCols);
    if (map.has(key)) { duplicates += 1; continue; } // 重复主键只计数，不列出
    map.set(key, row.fields);
  }
  return { map, duplicates, malformed };
}

function isValidCutoff(s) {
  // 合法 ISO-8601 带时间时间戳：格式 + Date.parse 双重校验。
  if (typeof s !== 'string' || !ISO_CUTOFF_RE.test(s)) return false;
  return !Number.isNaN(Date.parse(s));
}

function validateCutoffEvidence(ev) {
  // 返回 null（有效）或错误码。证据两种：snapshot（快照 ID）或 hwm（高水位表）。
  if (ev === undefined || ev === null) return 'cutoff_evidence_missing';
  if (typeof ev !== 'object' || Array.isArray(ev)) return 'cutoff_evidence_invalid';
  if (ev.kind === 'snapshot') {
    if (typeof ev.snapshot_id !== 'string' || !SNAPSHOT_ID_RE.test(ev.snapshot_id)) return 'cutoff_evidence_invalid';
    return null;
  }
  if (ev.kind === 'hwm') {
    if (!ev.hwm || typeof ev.hwm !== 'object' || Array.isArray(ev.hwm)) return 'cutoff_evidence_invalid';
    const keys = Object.keys(ev.hwm);
    if (keys.length === 0) return 'cutoff_evidence_invalid';
    for (const k of keys) {
      if (!MAPPING[k]) return 'cutoff_evidence_invalid';
      const v = ev.hwm[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return 'cutoff_evidence_invalid';
    }
    return null;
  }
  return 'cutoff_evidence_invalid';
}

function evidenceAgrees(a, b) {
  // 两边证据须同种且内容一致：同快照 ID，或同一份 HWM（规范化后逐字相等）。
  if (a.kind !== b.kind) return false;
  if (a.kind === 'snapshot') return a.snapshot_id === b.snapshot_id;
  return canonicalJson(a.hwm) === canonicalJson(b.hwm);
}

function main(argv) {
  const bwhPath = argValue(argv, '--bwh');
  const e4Path = argValue(argv, '--e4');
  const tablesArg = argValue(argv, '--tables');
  const outPath = argValue(argv, '--out');
  const formal = argv.includes('--formal');
  const mode = formal ? 'formal' : 'spot-check';
  const err = (obj) => process.stderr.write(JSON.stringify({ tool: TOOL, version: VERSION, mode, ...obj }) + '\n');
  if (!bwhPath || !e4Path) {
    err({ error: 'usage: --bwh <file> --e4 <file> [--formal] [--tables <a,b>] [--out <file>] [--manifest <path>] [--expected-manifest-sha <sha>] (manifest also via V03_APPROVED_MANIFEST)' });
    return 2;
  }
  const bwh = readExport(bwhPath, 'bwh');
  if (bwh.error) {
    err({ error: bwh.error });
    return 2;
  }
  const e4 = readExport(e4Path, 'e4');
  if (e4.error) {
    err({ error: e4.error });
    return 2;
  }
  // 截止点（无条件）：必须存在、格式合法、两侧相同。只比字符串不够，格式先验。
  if (typeof bwh.cutoff !== 'string' || typeof e4.cutoff !== 'string') {
    err({ error: 'cutoff_mismatch_or_missing' });
    return 2;
  }
  if (!isValidCutoff(bwh.cutoff) || !isValidCutoff(e4.cutoff)) {
    err({ error: 'cutoff_invalid' });
    return 2;
  }
  if (bwh.cutoff !== e4.cutoff) {
    err({ error: 'cutoff_mismatch_or_missing' });
    return 2;
  }
  // 正式模式：截止点证据。两边须附同一份证据（同快照 ID 或同一份 HWM）。
  if (formal) {
    const bEvidenceErr = validateCutoffEvidence(bwh.cutoff_evidence);
    const eEvidenceErr = validateCutoffEvidence(e4.cutoff_evidence);
    if (bEvidenceErr || eEvidenceErr) {
      err({ error: bEvidenceErr || eEvidenceErr, side: bEvidenceErr ? 'bwh' : 'e4' });
      return 2;
    }
    if (!evidenceAgrees(bwh.cutoff_evidence, e4.cutoff_evidence)) {
      err({ error: 'cutoff_evidence_mismatch' });
      return 2;
    }
  }
  const bwhCollected = collectRows(bwh, 'bwh');
  if (bwhCollected.error) {
    err({ ...bwhCollected });
    return 3;
  }
  const e4Collected = collectRows(e4, 'e4');
  if (e4Collected.error) {
    err({ ...e4Collected });
    return 3;
  }
  // --tables（无条件）：表名必须在映射里，拼错即报错；只查部分表即部分验证。
  const allMapped = Object.keys(MAPPING);
  let wanted = null;
  if (tablesArg !== null) {
    wanted = new Set(tablesArg.split(',').map((s) => s.trim()).filter(Boolean));
    if (wanted.size === 0) {
      err({ error: 'usage: --tables must name at least one table' });
      return 2;
    }
    const unknown = [...wanted].filter((t) => !MAPPING[t]).sort();
    if (unknown.length > 0) {
      err({ error: 'unknown_table_in_tables_arg', unknown_tables: unknown });
      return 2;
    }
  }
  const fullSet = wanted !== null && wanted.size === allMapped.length
    && allMapped.every((t) => wanted.has(t));
  const partialByTables = wanted !== null && !fullSet;
  // 正式模式：要求比对的表在两侧都显式出现（无 --tables 时为全部 30 张）。
  if (formal) {
    const required = wanted !== null ? [...wanted].sort() : allMapped;
    const bwhMissing = required.filter((t) => !bwhCollected.byTable.has(t));
    const e4Missing = required.filter((t) => !e4Collected.byTable.has(t));
    if (bwhMissing.length > 0 || e4Missing.length > 0) {
      const missingUnion = [...new Set([...bwhMissing, ...e4Missing])].sort();
      err({
        error: 'missing_tables_formal',
        verification_scope: 'partial',
        verdict: 'PARTIAL',
        missing_tables_bwh: bwhMissing,
        missing_tables_e4: e4Missing,
        missing_tables_count: missingUnion.length,
      });
      return 2;
    }
  }
  // 正式模式：高水位证据须与导出行数逐表核对。HWM 里每张表的行数必须等于该表
  // 在导出里的实际行数（rows 数组长度）；不符即拒绝验收 exit 2，点名表、
  // HWM 称的行数与导出实际行数。空表（rows: []）配非零 HWM 必须拒绝。
  // 两边证据已核对一致，此处用 BWH 侧 HWM 逐表核对两侧导出。
  if (formal && bwh.cutoff_evidence && bwh.cutoff_evidence.kind === 'hwm') {
    const hwm = bwh.cutoff_evidence.hwm;
    const mismatches = [];
    for (const table of Object.keys(hwm).sort()) {
      const hwmRows = hwm[table];
      for (const [side, collected] of [['bwh', bwhCollected], ['e4', e4Collected]]) {
        const rows = collected.byTable.get(table);
        if (rows === undefined) continue; // 缺表已由 missing_tables_formal 处理
        if (rows.length !== hwmRows) {
          mismatches.push({ table, side, hwm_rows: hwmRows, export_rows: rows.length });
        }
      }
    }
    if (mismatches.length > 0) {
      err({ error: 'hwm_row_count_mismatch', mismatches });
      return 2;
    }
  }
  // 已批准偏差清单（fail-closed）：无清单、清单不可读、摘要不符或结构非法
  // 即拒绝运行，不进入比对。位置在截止点/HWM 校验之后、比对之前——输入错误
  // 仍按原错误码先行报告，任何比对都不在无有效清单时执行。
  const manifest = loadApprovedManifest(argv);
  if (manifest.error) {
    err({ error: manifest.error });
    return 2;
  }
  const allTables = new Set([...bwhCollected.byTable.keys(), ...e4Collected.byTable.keys()]);
  const reportTables = [];
  const skippedTables = [];
  const approvedDeviations = [];
  const missingColumns = [];
  // 唯一已批准单行偏差的豁免全局最多一条（主键唯一使第二条本不可能，标志为
  // 纵深防御）；获批行的主键键值（pkKey 形式）预先算好。
  let approvedDeviationGranted = false;
  const approvedDeviationPkKey = pkKey(
    { switch_ref: APPROVED_DEVIATION_SWITCH_REF },
    MAPPING[APPROVED_DEVIATION_TABLE].pk,
  );
  // 延后报价豁免的已批准主键键值（pkKey 形式）预先算好；授予计数上限为三条。
  const approvedQuotesPkKeys = new Set(APPROVED_QUOTE_REFS.map((ref) =>
    pkKey({ quote_ref: ref }, MAPPING[APPROVED_QUOTES_TABLE].pk)));
  let approvedQuotesGranted = 0;
  // 前置核对：父行须在 BWH 导出中且 status 为 superseded，报价豁免才可触发；
  // 父行缺席或状态已变 → 报价豁免不触发（停下重裁，不自动扩大豁免）。
  let approvedQuotesParentSuperseded = false;
  for (const row of bwhCollected.byTable.get(APPROVED_DEVIATION_TABLE) || []) {
    if (!row || typeof row !== 'object' || !row.pk || !row.fields) continue;
    if (pkKey(row.pk, MAPPING[APPROVED_DEVIATION_TABLE].pk) === approvedDeviationPkKey
      && row.fields.status === 'superseded') {
      approvedQuotesParentSuperseded = true;
      break;
    }
  }
  let totalBwhRows = 0;
  let totalE4Rows = 0;
  let totalMatched = 0;
  let totalBwhOnly = 0;
  let totalE4Only = 0;
  let totalColMismatch = 0;
  let totalMissingFieldBwh = 0;
  let totalMissingFieldE4 = 0;
  let totalNullBwh = 0;
  let totalNullE4 = 0;
  let totalApprovedDeviationRows = 0;
  for (const table of [...allTables].sort()) {
    if (wanted && !wanted.has(table)) continue;
    const bwhRows = bwhCollected.byTable.get(table) || [];
    const e4Rows = e4Collected.byTable.get(table) || [];
    const spec = MAPPING[table];
    if (!spec) {
      skippedTables.push({ table, bwh_rows: bwhRows.length, e4_rows: e4Rows.length, reason: 'not_in_mapping' });
      continue;
    }
    const bwhIdx = indexRows(bwhRows, spec.pk);
    const e4Idx = indexRows(e4Rows, spec.pk);
    const ignored = new Set();
    for (const rows of [bwhRows, e4Rows]) {
      for (const row of rows) {
        if (!row || typeof row !== 'object' || !row.fields || typeof row.fields !== 'object') continue;
        for (const key of Object.keys(row.fields)) {
          if (!spec.pk.includes(key) && !spec.compare.includes(key)) ignored.add(key);
        }
      }
    }
    const columnMismatch = {};
    const missingFieldBwh = {};
    const missingFieldE4 = {};
    const nullBwh = {};
    const nullE4 = {};
    for (const col of spec.compare) columnMismatch[col] = 0;
    let matched = 0;
    let bwhOnly = 0;
    let approvedDeviationRows = 0;
    for (const [key, bFields] of bwhIdx.map) {
      const eFields = e4Idx.map.get(key);
      if (eFields === undefined) {
        // 唯一已批准单行偏差：仅该表、仅 BWH 独有方向、且同时满足——
        // (a) 行主键 switch_ref 等于获批行的主键（r5 快照核实）；
        // (b) status 为 superseded（scheduled 行不豁免）；
        // (c) 全局最多豁免一条。任一条件不符即按差异计（bwh_only）。
        // 只凭 superseded_by_order_ref 匹配是错的：获批行的该字段是另一订单。
        if (table === APPROVED_DEVIATION_TABLE
          && key === approvedDeviationPkKey
          && bFields.status === 'superseded'
          && !approvedDeviationGranted) {
          approvedDeviationGranted = true;
          approvedDeviationRows += 1;
          continue;
        }
        // 延后报价精确例外：仅该表、仅 BWH 独有方向、且同时满足——
        // (a) 行主键 quote_ref 为获批三值之一；
        // (b) cancels_switch_ref 仍指向获批 superseded 父行；
        // (c) 父行在 BWH 导出中仍为 superseded（前置核对）；
        // (d) 全局最多豁免三条。任一条件不符即按差异计（bwh_only）。
        // commerce_quotes 表永不豁免（表名 gating）。
        if (table === APPROVED_QUOTES_TABLE
          && approvedQuotesPkKeys.has(key)
          && bFields.cancels_switch_ref === APPROVED_QUOTES_PARENT_REF
          && approvedQuotesParentSuperseded
          && approvedQuotesGranted < APPROVED_QUOTES_MAX) {
          approvedQuotesGranted += 1;
          approvedDeviationRows += 1;
          continue;
        }
        bwhOnly += 1;
        continue;
      }
      matched += 1;
      for (const col of spec.compare) {
        const isTransform = spec.transform.includes(col);
        const bHas = Object.prototype.hasOwnProperty.call(bFields, col);
        const eHas = Object.prototype.hasOwnProperty.call(eFields, col);
        // 缺字段与 null 分开：缺字段是字段不存在，null 是字段存在且值为 null。
        if (!bHas) missingFieldBwh[col] = (missingFieldBwh[col] || 0) + 1;
        if (!eHas) missingFieldE4[col] = (missingFieldE4[col] || 0) + 1;
        if (bHas && bFields[col] === null) nullBwh[col] = (nullBwh[col] || 0) + 1;
        if (eHas && eFields[col] === null) nullE4[col] = (nullE4[col] || 0) + 1;
        if (bHas && eHas && !valuesEqual(bFields[col], eFields[col], isTransform)) {
          columnMismatch[col] += 1;
        }
      }
    }
    let e4Only = 0;
    for (const key of e4Idx.map.keys()) {
      if (!bwhIdx.map.has(key)) e4Only += 1;
    }
    const colMismatchTotal = Object.values(columnMismatch).reduce((a, b) => a + b, 0);
    const missingBwhTotal = Object.values(missingFieldBwh).reduce((a, b) => a + b, 0);
    const missingE4Total = Object.values(missingFieldE4).reduce((a, b) => a + b, 0);
    const nullBwhTotal = Object.values(nullBwh).reduce((a, b) => a + b, 0);
    const nullE4Total = Object.values(nullE4).reduce((a, b) => a + b, 0);
    totalColMismatch += colMismatchTotal;
    totalBwhRows += bwhIdx.map.size;
    totalE4Rows += e4Idx.map.size;
    totalMatched += matched;
    totalBwhOnly += bwhOnly;
    totalE4Only += e4Only;
    totalMissingFieldBwh += missingBwhTotal;
    totalMissingFieldE4 += missingE4Total;
    totalNullBwh += nullBwhTotal;
    totalNullE4 += nullE4Total;
    totalApprovedDeviationRows += approvedDeviationRows;
    if (approvedDeviationRows > 0) {
      approvedDeviations.push({ table, kind: table === APPROVED_QUOTES_TABLE ? APPROVED_QUOTES_KIND : APPROVED_DEVIATION_KIND, count: approvedDeviationRows });
    }
    for (const col of spec.compare) {
      const b = missingFieldBwh[col] || 0;
      const e = missingFieldE4[col] || 0;
      if (b > 0 || e > 0) missingColumns.push({ table, column: col, bwh_rows: b, e4_rows: e });
    }
    reportTables.push({
      table,
      bwh_rows: bwhIdx.map.size,
      e4_rows: e4Idx.map.size,
      matched_rows: matched,
      bwh_only: bwhOnly,
      e4_only: e4Only,
      approved_deviation_rows: approvedDeviationRows,
      duplicate_pk_bwh: bwhIdx.duplicates,
      duplicate_pk_e4: e4Idx.duplicates,
      malformed_bwh: bwhIdx.malformed,
      malformed_e4: e4Idx.malformed,
      column_mismatch: columnMismatch,
      missing_field_bwh: missingFieldBwh,
      missing_field_e4: missingFieldE4,
      null_bwh: nullBwh,
      null_e4: nullE4,
      ignored_columns: [...ignored].sort(),
      compared_columns: spec.compare.length,
    });
  }
  // 正式模式：任一侧缺必填比对列即报错（缺字段永不当“一致”）。
  if (formal && missingColumns.length > 0) {
    err({ error: 'missing_required_column', missing_columns: missingColumns });
    return 2;
  }
  const hasDiff = totalBwhOnly > 0 || totalE4Only > 0 || totalColMismatch > 0
    || totalMissingFieldBwh > 0 || totalMissingFieldE4 > 0
    || reportTables.some((t) => t.duplicate_pk_bwh > 0 || t.duplicate_pk_e4 > 0
      || t.malformed_bwh > 0 || t.malformed_e4 > 0);
  const partial = partialByTables;
  const verdict = hasDiff ? 'DIFFERENCES' : (partial ? 'PARTIAL' : 'PASS');
  const verificationScope = partial ? 'partial' : 'full';
  const report = {
    tool: TOOL,
    version: VERSION,
    mode,
    cutoff: bwh.cutoff,
    verification_scope: verificationScope,
    acceptance_evidence: formal && !partial && verdict === 'PASS',
    tables: reportTables,
    skipped_tables: skippedTables,
    approved_deviations: approvedDeviations,
    approved_deviation_rows_total: totalApprovedDeviationRows,
    unapproved_bwh_only: totalBwhOnly,
    unapproved_e4_only: totalE4Only,
    summary: {
      tables_compared: reportTables.length,
      tables_skipped: skippedTables.length,
      total_bwh_rows: totalBwhRows,
      total_e4_rows: totalE4Rows,
      total_matched_rows: totalMatched,
      total_bwh_only: totalBwhOnly,
      total_e4_only: totalE4Only,
      total_column_mismatches: totalColMismatch,
      total_missing_field_bwh: totalMissingFieldBwh,
      total_missing_field_e4: totalMissingFieldE4,
      total_null_bwh: totalNullBwh,
      total_null_e4: totalNullE4,
      total_approved_deviation_rows: totalApprovedDeviationRows,
      verification_scope: verificationScope,
      verdict,
    },
    verdict,
  };
  const text = JSON.stringify(report, null, 2) + '\n';
  process.stdout.write(text);
  if (outPath) writeFileSync(outPath, text, 'utf-8');
  return verdict === 'PASS' ? 0 : 1;
}

process.exit(main(process.argv.slice(2)));
