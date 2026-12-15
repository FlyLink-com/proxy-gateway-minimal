import {DatabaseSync} from 'node:sqlite';
import {lstatSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {restartFence} from './l1-restart-fence.mjs';
const root=process.argv[3], dbpath=join(root,'fixture.sqlite'), arm=join(root,'arm.json');
const [mode]=process.argv.slice(2);
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const row=(db,i)=>db.prepare('SELECT * FROM chain WHERE seq=?').get(i);
const note=(event)=>appendFileSync(join(root,'events.jsonl'),JSON.stringify({event,at:new Date().toISOString(),pid:process.pid,invocation:process.env.INVOCATION_ID??null})+'\n');
const id=()=>{const x=lstatSync(dbpath,{bigint:true});if(!x.isFile())throw Error('wrong_type');return String(x.dev)+':'+String(x.ino);};
const db=(readOnly=false)=>new DatabaseSync(dbpath,{readOnly});
const rid='s2s-d1-freeze-20261129-restarttest';
if(mode==='init'){
 const d=db();d.exec("PRAGMA synchronous=FULL; CREATE TABLE state (epoch INTEGER,phase TEXT,digest TEXT); INSERT INTO state VALUES(1,'BWH_ACTIVE','');CREATE TABLE chain (seq INTEGER PRIMARY KEY,tx TEXT,round TEXT,prev TEXT,digest TEXT)");d.close();
}else if(mode==='freeze'||mode==='thaw'){
 const d=db(), seq=mode==='freeze'?1:2,tx=seq===1?'T1':'T5',prev=seq===1?'':row(d,1).digest,digest=sha([seq,tx,rid,prev]);
 if(seq===1)writeFileSync(arm,JSON.stringify({snapshotId:rid,fromEpoch:1,freezeDigest:digest,dbIdentity:id()}),{flag:'wx',flush:true});
 d.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
 try{
   const moved=d.prepare('UPDATE state SET epoch=?,phase=?,digest=? WHERE epoch=? AND phase=? AND digest=?').run(seq+1,seq===1?'FROZEN':'BWH_ACTIVE',digest,seq,seq===1?'BWH_ACTIVE':'FROZEN',prev);
   if(moved.changes!==1)throw Error('fixture_cas_failed');
   d.prepare('INSERT INTO chain VALUES(?,?,?,?,?)').run(seq,tx,rid,prev,digest);d.exec('COMMIT');
 }finally{d.close();}
 note(tx+'-durable');
}else if(mode==='gate'){
 let a;try{a=JSON.parse(readFileSync(arm,'utf8'));if(!a)throw Error('bad_arm');}catch(e){if(e.code!=='ENOENT'){note('HOLD_INVALID_ARM');process.exit(1);}a=null;}
 const outcome=restartFence({armed:a,observe:t=>{
   if(id()!==t.dbIdentity)throw Error('wrong_inode');const d=db(true);
   try{d.exec('BEGIN');const s=d.prepare('SELECT * FROM state').get(),p=row(d,1),q=row(d,2);
    if(!p||!q)return null;
    const chainValid=p.seq===1&&p.tx==='T1'&&p.round===rid&&p.prev===''&&p.digest===sha([1,'T1',rid,''])&&
      q.seq===2&&q.tx==='T5'&&q.round===rid&&q.prev===p.digest&&q.digest===sha([2,'T5',rid,p.digest]);
    return {identityPinned:id()===t.dbIdentity,chainValid,authority:'BWH',phase:s.phase,epoch:s.epoch,transitionId:q.tx,
      snapshotId:q.round,freezeDigest:p.digest,exactT1Link:s.digest===q.digest&&p.digest===t.freezeDigest};
   }finally{d.close();}
 }});
 note(outcome);process.exit(outcome.startsWith('ALLOW')?0:1);
}else if(mode==='worker'){
 const s=createServer(c=>c.end('healthy'));s.listen(join(root,'health-'+process.pid+'.sock'),()=>note('APP_READY'));
}else{throw Error('unsupported');}
