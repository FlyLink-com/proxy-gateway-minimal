// Generator for the real-scope (30-table) allowlist used by the C1
// final-delta executor (E1). The allowlist is derived mechanically from
// the single source of truth — ops/v03-reconcile/reconcile.mjs MAPPING
// (pk + compare columns) — never hand-copied. Run:
//   node server/services/platform/c1/generate-real-table-scope.mjs
// It rewrites server/services/platform/c1/c1-real-table-scope.mjs with
// the pinned SHA-256 digest of the canonical allowlist. If MAPPING
// changes, regenerate and commit the new module; the drift test
// (server/tests/c1-real-scope-e1e3.test.mjs) goes red until then.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const reconcilePath=resolve(root,'ops/v03-reconcile/reconcile.mjs');
const outPath=resolve(root,'server/services/platform/c1/c1-real-table-scope.mjs');

export function extractReconcileMapping(source){
  const start=source.indexOf('const MAPPING = {');
  if(start<0)throw new Error('reconcile_mapping_not_found');
  let depth=0,end=-1;
  for(let i=source.indexOf('{',start);i<source.length;i++){
    if(source[i]==='{')depth++;
    else if(source[i]==='}'){depth--;if(depth===0){end=i+1;break;}}
  }
  if(end<0)throw new Error('reconcile_mapping_unbalanced');
  return new Function('return ('+source.slice(source.indexOf('{',start),end)+')')();
}

export function canonicalAllowlist(mapping){
  const out={};
  for(const name of Object.keys(mapping).sort()){
    const entry=mapping[name];
    out[name]={pk:[...(entry.pk??[])],columns:[...(entry.columns??entry.compare??[])]};
  }
  return JSON.stringify(out);
}

export function digestAllowlist(mapping){
  return createHash('sha256').update(canonicalAllowlist(mapping)).digest('hex');
}

function main(){
  const mapping=extractReconcileMapping(readFileSync(reconcilePath,'utf8'));
  const digest=digestAllowlist(mapping);
  const canonical=JSON.parse(canonicalAllowlist(mapping));
  const names=Object.keys(canonical);
  const rows=names.map(name=>{
    const {pk,columns}=canonical[name];
    return '  ['+JSON.stringify(name)+', {pk: '+JSON.stringify(pk)+', columns: '+JSON.stringify(columns)+'}],';
  }).join('\n');
  const module='// Real-scope (30-table) allowlist for the C1 final-delta executor (E1).\n'
    + '// GENERATED — do not hand-edit. Single source of truth:\n'
    + '//   ops/v03-reconcile/reconcile.mjs MAPPING (v1.3.0), pk + compare columns.\n'
    + '// Regenerate with: node server/services/platform/c1/generate-real-table-scope.mjs\n'
    + '// The allowlist is pinned by SHA-256. The executor verifies the digest\n'
    + '// before every real-scope run and fail-closes on drift; the cross-check\n'
    + '// against reconcile.mjs MAPPING is enforced by\n'
    + '// server/tests/c1-real-scope-e1e3.test.mjs (drift test).\n'
    + "import {createHash} from 'node:crypto';\n"
    + "export const REAL_SCOPE_VERSION='real-scope-v1';\n"
    + "export const REAL_SCOPE_SOURCE='ops/v03-reconcile/reconcile.mjs MAPPING (v1.3.0)';\n"
    + 'export const REAL_SCOPE_SOURCE_DIGEST=\''+digest+'\';\n'
    + 'export const REAL_ALLOWLIST_DIGEST=\''+digest+'\';\n'
    + 'const entryOf=e=>({pk:[...(e.pk??[])],columns:[...(e.columns??e.compare??[])]});\n'
    + 'const canonical=mapping=>{const out={};for(const name of Object.keys(mapping).sort())out[name]=entryOf(mapping[name]);return JSON.stringify(out);};\n'
    + "export const computeRealAllowlistDigest=mapping=>createHash('sha256').update(canonical(mapping)).digest('hex');\n"
    + 'const freezeMap=rows=>Object.freeze(Object.fromEntries(rows.map(([name,entry])=>[name,Object.freeze({pk:Object.freeze(entry.pk),columns:Object.freeze(entry.columns)})])));\n'
    + 'export const realAllowlist=freezeMap([\n'+rows+'\n]);\n'
    + "export const realShape=Symbol('real-scope');\n"
    + "const fail=code=>{throw Object.assign(new Error(code),{code});};\n"
    + 'export function verifyRealAllowlistDigest(){\n'
    + "  if(computeRealAllowlistDigest(realAllowlist)!==REAL_ALLOWLIST_DIGEST)fail('real_scope_allowlist_digest_mismatch');\n"
    + '}\n'
    + 'export function verifyRealAllowlistAgainstMapping(mapping){\n'
    + '  const names=Object.keys(mapping??{}).sort();\n'
    + '  const allowed=Object.keys(realAllowlist).sort();\n'
    + "  if(names.length!==allowed.length||names.some((n,i)=>n!==allowed[i]))fail('real_scope_allowlist_drift');\n"
    + '  for(const name of names){\n'
    + '    const got=entryOf(mapping[name]??{}),want=realAllowlist[name];\n'
    + '    if(got.pk.length!==want.pk.length||got.columns.length!==want.columns.length||\n'
    + '      got.pk.some((c,i)=>c!==want.pk[i])||got.columns.some((c,i)=>c!==want.columns[i]))fail(\'real_scope_allowlist_drift\');\n'
    + '  }\n'
    + "  if(computeRealAllowlistDigest(mapping)!==REAL_SCOPE_SOURCE_DIGEST)fail('real_scope_allowlist_drift');\n"
    + '}\n';
  writeFileSync(outPath,module,'utf8');
  // eslint-disable-next-line no-console
  console.log('wrote '+outPath+' ('+names.length+' tables, digest '+digest+')');
}

if(process.argv[1]===fileURLToPath(import.meta.url))main();
