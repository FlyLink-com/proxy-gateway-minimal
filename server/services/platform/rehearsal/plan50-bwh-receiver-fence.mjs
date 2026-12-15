import Database from "better-sqlite3";

const ref=/^[a-z][a-z0-9_]{2,95}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validEpoch=x=>Number.isSafeInteger(x)&&x>=1&&x<=2147483647;
const denied=()=>new Error("bwh_receiver_fenced");

// One shared SQLite file per receiver group, never one copy per process.
export function openPlan50ReceiverFence({path,initializeEpoch}={}){
  const db=new Database(path,{fileMustExist:initializeEpoch===undefined,timeout:1000});
  try{
    if(initializeEpoch!==undefined){
      if(!validEpoch(initializeEpoch))throw denied();
      db.transaction(()=>{
        db.exec(`CREATE TABLE plan50_receiver(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          epoch INTEGER NOT NULL CHECK(epoch>0),
          phase TEXT NOT NULL CHECK(phase IN ('open','draining','drained')),
          handoff_id TEXT
        );
        CREATE TABLE plan50_receiver_attempts(
          request_id TEXT PRIMARY KEY NOT NULL,
          command_ref TEXT NOT NULL,
          epoch INTEGER NOT NULL CHECK(epoch>0),
          generation INTEGER NOT NULL CHECK(generation>0),
          result TEXT NOT NULL CHECK(result IN ('in_flight','completed','rejected','unconfirmed'))
        );`);
        db.prepare("INSERT INTO plan50_receiver VALUES(1,?,'open',NULL)").run(initializeEpoch);
      }).immediate();
    }
    const state=()=>db.prepare("SELECT epoch,phase FROM plan50_receiver WHERE singleton=1").get();
    if(!state())throw denied();
    const live=(epoch,until)=>state()?.phase==="open"&&state()?.epoch===epoch&&until>Date.now();
    const count=()=>db.prepare("SELECT count(*) AS n FROM plan50_receiver_attempts WHERE result IN ('in_flight','unconfirmed')").get().n;
    const change=(expected,result,id)=>db.prepare(
      "UPDATE plan50_receiver_attempts SET result=? WHERE request_id=? AND result=?").run(result,id,expected).changes;
    const reserve=db.transaction(({id,commandRef,epoch,generation,until})=>{
      if(!live(epoch,until))throw denied();
      const r=db.prepare(`INSERT INTO plan50_receiver_attempts VALUES(?,?,?,?,'in_flight')
        ON CONFLICT(request_id) DO NOTHING`).run(id,commandRef,epoch,generation);
      if(r.changes!==1)throw denied();
    });
    const perform=db.transaction(({id,epoch,until},apply)=>{
      if(!live(epoch,until)){
        change("in_flight","rejected",id);return null;
      }
      if(db.prepare("SELECT result FROM plan50_receiver_attempts WHERE request_id=?").get(id)?.result!=="in_flight")throw denied();
      // This synchronous critical section holds the same database write lock
      // as the drain transition while existing control/runtime stores commit.
      const result=apply();
      if(!result||typeof result.then==="function"||result.status!=="delivered")throw new Error("bwh_effect_unconfirmed");
      if(change("in_flight","completed",id)!==1)throw new Error("bwh_effect_unconfirmed");
      return result;
    });
    return {
      state:()=>({...state(),unresolved:count()}),
      run({id,commandRef,epoch,generation,until},apply){
        if(typeof id!=="string"||!uuid.test(id)||typeof commandRef!=="string"||!ref.test(commandRef)||
          !validEpoch(epoch)||!validEpoch(generation)||!Number.isSafeInteger(until)||typeof apply!=="function")throw denied();
        const arg={id,commandRef,epoch,generation,until};
        reserve.immediate(arg);
        let result;
        try{result=perform.immediate(arg,apply);}
        catch(e){
          // If a process dies, the separately committed in_flight marker
          // survives. Any uncertainty prevents a drained acknowledgment.
          try{db.transaction(()=>change("in_flight","unconfirmed",id)).immediate();}catch{}
          throw e;
        }
        if(!result)throw denied();
        return result;
      },
      beginDrain(epoch,handoffId=null){
        return db.transaction(()=>{
          const current=state();
          if(!validEpoch(epoch)||current.epoch!==epoch||(handoffId!==null&&!uuid.test(handoffId)))throw denied();
          const existing=db.prepare("SELECT handoff_id FROM plan50_receiver WHERE singleton=1").get().handoff_id;
          if(current.phase==="open")db.prepare("UPDATE plan50_receiver SET phase='draining',handoff_id=? WHERE singleton=1").run(handoffId);
          else if(existing!==handoffId)throw denied();
          return {...state(),unresolved:count()};
        }).immediate();
      },
      finishDrain(epoch,handoffId=null){
        return db.transaction(()=>{
          const current=state();
          if(!validEpoch(epoch)||current.epoch!==epoch||current.phase==="open"||
            db.prepare("SELECT handoff_id FROM plan50_receiver WHERE singleton=1").get().handoff_id!==handoffId)throw denied();
          if(current.phase==="draining"&&count()===0)
            db.prepare("UPDATE plan50_receiver SET phase='drained' WHERE singleton=1").run();
          return {...state(),unresolved:count()};
        }).immediate();
      },
      close(){db.close();}
    };
  }catch(e){db.close();throw e;}
}
