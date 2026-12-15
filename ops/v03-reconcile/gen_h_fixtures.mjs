// 生成 v1.3.0 h 系列合成回归夹具（确定性生成，不手工改文件）。
// 基底：f7-formal-pass（30 张表、两侧完全相同、snapshot 证据）。
// 除主键与父行引用外，其余字段一律用 SYNTH- 前缀合成值；三条报价的主键与
// 父行主键用完全虚构的值（全零 / 重复数字填充，与真实值同形但明显虚构，
// 绝不复用真实业务标识）；合成清单（run_tests.sh 生成）中的虚构白名单与
// 此处一致。输出脱敏由 run_tests.sh 的泄漏检查断言。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const FX = join(DIR, 'test-fixtures');
const PARENT_REF = 'order_00000000000000000000000000000000';
const QUOTE_REFS = [
  'quote_00000000000000000000000000000000',
  'quote_11111111111111111111111111111111',
  'quote_22222222222222222222222222222222',
];
const TS = '2026-11-27T00:00:00.000Z';

const baseBwh = JSON.parse(readFileSync(join(FX, 'f7-formal-pass-bwh.json'), 'utf8'));
const baseE4 = JSON.parse(readFileSync(join(FX, 'f7-formal-pass-e4.json'), 'utf8'));

function quoteRow(ref, cancelsRef) {
  return {
    pk: { quote_ref: ref },
    fields: {
      account_id: 'SYNTH-ACCOUNT_ID',
      entitlement_id: 'SYNTH-ENTITLEMENT_ID',
      kind: 'SYNTH-KIND',
      from_offer_version_ref: 'SYNTH-FROM_OFFER_VERSION_REF',
      to_offer_version_ref: 'SYNTH-TO_OFFER_VERSION_REF',
      snapshot_valid_from: 'SYNTH-SNAPSHOT_VALID_FROM',
      snapshot_valid_until: 'SYNTH-SNAPSHOT_VALID_UNTIL',
      list_price_units: 2,
      credit_units: 2,
      pending_credit_units: 2,
      charge_units: 2,
      cancels_switch_ref: cancelsRef,
      effective_at: TS,
      created_at: TS,
    },
  };
}

function parentRow(status) {
  return {
    pk: { switch_ref: PARENT_REF },
    fields: {
      account_id: 'SYNTH-ACCOUNT_ID',
      entitlement_id: 'SYNTH-ENTITLEMENT_ID',
      from_offer_version_ref: 'SYNTH-FROM_OFFER_VERSION_REF',
      to_offer_version_ref: 'SYNTH-TO_OFFER_VERSION_REF',
      effective_at: TS,
      paid_units: 2,
      status,
      created_at: TS,
      resolved_at: null,
      superseded_by_order_ref: 'order_33333333333333333333333333333333',
    },
  };
}

function commerceRow(ref) {
  return {
    pk: { quote_ref: ref },
    fields: {
      account_id: 'SYNTH-ACCOUNT_ID',
      offer_version_ref: 'SYNTH-OFFER_VERSION_REF',
      wallet_version: 2,
      amount_units: 2,
      applied_discount_basis_points: 2,
      purchase_availability: 'SYNTH-PURCHASE_AVAILABILITY',
      shortfall_units: 2,
      allocation_json: '{"a":1}',
      before_balance_json: '{"a":1}',
      after_balance_json: '{"a":1}',
      status: 'SYNTH-STATUS',
      created_at: TS,
      expires_at: TS,
      consumed_at: null,
    },
  };
}

function table(doc, name) {
  return doc.tables.find((t) => t.table === name);
}

function writePair(name, bwh, e4) {
  writeFileSync(join(FX, `${name}-bwh.json`), JSON.stringify(bwh, null, 2) + '\n');
  writeFileSync(join(FX, `${name}-e4.json`), JSON.stringify(e4, null, 2) + '\n');
  console.log(`wrote ${name}-bwh.json / ${name}-e4.json`);
}

const QUOTES = 'platform_coin_commerce_plan_switch_quotes';
const PARENT = 'platform_scheduled_plan_switches';
const COMMERCE = 'platform_coin_commerce_quotes';

// h1：三条准确报价 + 父行（superseded）→ 全部豁免，exit 0 PASS，批准 4 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  for (const ref of QUOTE_REFS) table(bwh, QUOTES).rows.push(quoteRow(ref, PARENT_REF));
  table(bwh, PARENT).rows.push(parentRow('superseded'));
  writePair('h1-quotes-approved', bwh, e4);
}
// h3：三条准确报价 + 第四条未批准报价 → exit 1，bwh_only 1，批准仍为 4 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  for (const ref of QUOTE_REFS) table(bwh, QUOTES).rows.push(quoteRow(ref, PARENT_REF));
  table(bwh, QUOTES).rows.push(quoteRow('SYNTH-QUOTE-EXTRA-1', PARENT_REF));
  table(bwh, PARENT).rows.push(parentRow('superseded'));
  writePair('h3-quotes-fourth-unapproved', bwh, e4);
}
// h4：一条报价的 cancels_switch_ref 改指他行 → exit 1，bwh_only 1，批准 3 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  table(bwh, QUOTES).rows.push(quoteRow(QUOTE_REFS[0], PARENT_REF));
  table(bwh, QUOTES).rows.push(quoteRow(QUOTE_REFS[1], PARENT_REF));
  table(bwh, QUOTES).rows.push(quoteRow(QUOTE_REFS[2], 'SYNTH-OTHER-SWITCH-REF'));
  table(bwh, PARENT).rows.push(parentRow('superseded'));
  writePair('h4-quotes-parent-ref-changed', bwh, e4);
}
// h5：父行 status 改为 scheduled → 报价豁免与父行豁免同时失效，exit 1，bwh_only 4，批准 0 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  for (const ref of QUOTE_REFS) table(bwh, QUOTES).rows.push(quoteRow(ref, PARENT_REF));
  table(bwh, PARENT).rows.push(parentRow('scheduled'));
  writePair('h5-quotes-parent-status-changed', bwh, e4);
}
// h6：commerce_quotes 表出现 BWH 独有行（主键取一条已批准 quote_ref）→ 正常报差异，exit 1，批准 0 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  table(bwh, COMMERCE).rows.push(commerceRow(QUOTE_REFS[0]));
  writePair('h6-commerce-quotes-not-exempt', bwh, e4);
}
// h7：三条报价只有两条符合（第三条主键未批准）→ 不得 PASS，exit 1，bwh_only 1，批准 3 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  table(bwh, QUOTES).rows.push(quoteRow(QUOTE_REFS[0], PARENT_REF));
  table(bwh, QUOTES).rows.push(quoteRow(QUOTE_REFS[1], PARENT_REF));
  table(bwh, QUOTES).rows.push(quoteRow('SYNTH-QUOTE-NOT-APPROVED', PARENT_REF));
  table(bwh, PARENT).rows.push(parentRow('superseded'));
  writePair('h7-quotes-partial', bwh, e4);
}
// h8：父行缺席 → 前置核对失败，报价豁免不触发，exit 1，bwh_only 3，批准 0 行。
{
  const bwh = structuredClone(baseBwh);
  const e4 = structuredClone(baseE4);
  for (const ref of QUOTE_REFS) table(bwh, QUOTES).rows.push(quoteRow(ref, PARENT_REF));
  writePair('h8-quotes-parent-absent', bwh, e4);
}
