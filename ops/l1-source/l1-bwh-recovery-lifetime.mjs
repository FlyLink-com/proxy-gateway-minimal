// Observe the original application or its verified exit, never a replacement.
// The caller provides an independently pinned database/release verifier.
export function bindBwhRecoveryLifetime({before, readUnit, verifyDatabase, readOriginalProcess}){
 if(!before||!Number.isSafeInteger(before.pid)||before.pid<2||
   !/^[a-f0-9]{32}$/.test(before.invocation??"")||!/^\d+$/.test(before.startToken??"")||
   [readUnit,verifyDatabase,readOriginalProcess].some(x=>typeof x!=="function"))throw Error("invalid_recovery_baseline");
 const original=Object.freeze({...before});
 return ()=>{
  if(verifyDatabase()!==true)throw Error("recovery_database_binding_changed");
  const first=readUnit();
  const processToken=readOriginalProcess(original.pid);
  const u=readUnit();
  if(!first||!u||["pid","invocation","active","job"].some(key=>first[key]!==u[key]))throw Error("recovery_unit_changing");
  // D-Bus/systemctl metadata and the procfs PID generation must agree.
  if(u.pid===original.pid&&u.invocation===original.invocation&&u.active==="active"&&u.job===false&&
    processToken===original.startToken)return "original-running";
  if(u.pid===0&&["failed","inactive"].includes(u.active)&&u.job===false&&processToken===null&&
    (u.invocation===""||/^0{32}$/.test(u.invocation)||u.invocation===original.invocation))return "original-exited";
  throw Error("recovery_application_state_ambiguous");
 };
}
