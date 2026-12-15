import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const target = resolve(process.argv[2] ?? 'reconcile.mjs');
const source = readFileSync(target, 'utf8');
const mapping = JSON.parse(source.match(/const MAPPING = (\{[\s\S]*?\n\});/)[1]);
// 脱敏重构（v1.3.0，2026-12-01）：reconcile.mjs 不再内嵌真实批准值，
// APPROVED_DEVIATION_ORDER_REF 的值改为运行时从清单载入；本脚本原先用正则
// 从源码读该常量，仅用作 superseded_by_order_ref 填充值（不参与豁免匹配，
// 豁免只看主键 switch_ref 与 status），现改为从清单（V03_APPROVED_MANIFEST）
// 读，无清单时用合成占位值；A/B 两案的判定与该填充值无关。
// 注意：本脚本派生的 reconcile 子进程同样须经环境变量拿到清单与预期摘要
// （V03_APPROVED_MANIFEST / V03_EXPECTED_MANIFEST_SHA），通常由 run_tests.sh
// 统一设置后调用；直接跑本脚本须先自行设置这两个变量。
const manifestPath = process.env.V03_APPROVED_MANIFEST;
let orderRef = 'SYNTH-SUPERSEDED-BY-ORDER-REF';
if (manifestPath) {
  try {
    const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (typeof m?.approved_deviation?.switch_ref === 'string') orderRef = m.approved_deviation.switch_ref;
  } catch { /* 保持合成占位值 */ }
}
const base = {
  cutoff: '2026-11-27T00:00:00Z',
  cutoff_evidence: { kind: 'hwm', hwm: { platform_accounts: 123 } },
  tables: Object.keys(mapping).map(table => ({ table, rows: [] })),
};
const e4B = { ...structuredClone(base), cutoff_evidence: {
  kind: 'snapshot', snapshot_id: 's2s-d1-freeze-20261127-drill',
} };
const withTwoRows = structuredClone(e4B);
const table = 'platform_scheduled_plan_switches';
withTwoRows.tables.find(t => t.table === table).rows = [1, 2].map(n => ({
  pk: Object.fromEntries(mapping[table].pk.map(k => [k, `SYNTH-${n}`])),
  fields: {
    ...Object.fromEntries(mapping[table].compare.map(k => [k, null])),
    status: 'scheduled',
    superseded_by_order_ref: orderRef,
  },
}));
const dir = mkdtempSync(join(tmpdir(), 'v03-repro-'));
try {
  for (const [name, bwh, e4] of [['A', base, base], ['B', withTwoRows, e4B]]) {
    const a = join(dir, 'bwh.json'), b = join(dir, 'e4.json');
    writeFileSync(a, JSON.stringify(bwh));
    writeFileSync(b, JSON.stringify(e4));
    const r = spawnSync(process.execPath, [target, '--formal', '--bwh', a, '--e4', b], { encoding: 'utf8' });
    const out = JSON.parse(r.stdout || r.stderr);
    console.log(name, JSON.stringify({
      exit: r.status, verdict: out.verdict, error: out.error,
      acceptance_evidence: out.acceptance_evidence,
      matched_rows: out.summary?.total_matched_rows,
      approved_deviation_rows: out.summary?.total_approved_deviation_rows,
    }));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
