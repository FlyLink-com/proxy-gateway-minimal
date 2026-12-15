import {ensureWriterAuthority,WRITER_AUTHORITY_TABLE} from "../c1-agent-writer-authority.mjs";

const ledger="c1_scoped_signed_basis";
const oldSchema=db=>db.prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY name").all();
export function bootstrapSourceReadback(db, {expectedGlobalEpoch} = {}) {
 return db.transaction(()=>{
  const global=()=>db.prepare("SELECT * FROM main.platform_writer_authority").all();
  const before=global(), schema=oldSchema(db);
  if(before.length!==1||before[0].authority!=="BWH"||before[0].phase!=="BWH_ACTIVE") throw Error("source_not_active_bwh");
  if(expectedGlobalEpoch!==undefined && before[0].epoch!==expectedGlobalEpoch) throw Error("source_epoch_changed");
  const owned=r=>[WRITER_AUTHORITY_TABLE,ledger].includes(r.tbl_name)||r.name==="platform_agent_writer_authority_installed";
  if(schema.some(owned)) throw Error("source_schema_already_exists");
  const a=ensureWriterAuthority(db);
  db.exec(`
   CREATE TABLE main.c1_scoped_signed_basis(freeze_digest TEXT PRIMARY KEY, intent TEXT NOT NULL UNIQUE, basis_text TEXT NOT NULL);
   CREATE TRIGGER main.c1_scoped_basis_no_update BEFORE UPDATE ON c1_scoped_signed_basis
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;
   CREATE TRIGGER main.c1_scoped_basis_no_delete BEFORE DELETE ON c1_scoped_signed_basis
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;
   CREATE TRIGGER main.c1_scoped_basis_no_replace BEFORE INSERT ON c1_scoped_signed_basis
    WHEN EXISTS(SELECT 1 FROM c1_scoped_signed_basis WHERE freeze_digest=NEW.freeze_digest OR intent=NEW.intent)
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;`);
  const n=db.prepare("SELECT count(*) AS n FROM main.c1_scoped_signed_basis").get().n;
  const after=global(), shape=oldSchema(db);
  if(JSON.stringify(before)!==JSON.stringify(after)||JSON.stringify(schema)!==JSON.stringify(shape.filter(r=>!owned(r)))||
    n!==0||a.authority!=="BWH"||a.phase!=="BWH_ACTIVE"||a.epoch!==1||a.receiptRef!=="") throw Error("source_schema_postcondition_failed");
  return {global:{phase:after[0].phase,epoch:after[0].epoch},scoped:{phase:a.phase,epoch:a.epoch},receiptRows:n,added:shape.filter(owned).map(r=>r.name)};
 }).immediate();
}
