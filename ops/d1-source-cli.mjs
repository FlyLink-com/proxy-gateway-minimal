#!/usr/bin/env node
import { callD1SourceOpsLocal } from "../server/services/platform/d1-source-ops-local.mjs";

const socket = "/run/flylink-d1-source/ops.sock";
const id = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;

export async function runD1SourceCli(argv, send = (m,v) => callD1SourceOpsLocal(socket,m,v)) {
  if (argv.length===1 && argv[0]==="status") {
    const {status,body}=await send("GET");
    if(status===200&&body?.ready===true&&id.test(body.snapshotId??"")&&Number.isSafeInteger(body.epoch)&&body.epoch>0)
      return {ready:true,snapshotId:body.snapshotId,epoch:body.epoch};
    return {ready:false};
  }
  if (argv.length!==5 || argv[0]!=="start" || argv[1]!=="--snapshot-id" || argv[3]!=="--epoch" ||
      !id.test(argv[2]??"") || !/^[1-9]\d*$/.test(argv[4]??"") || !Number.isSafeInteger(Number(argv[4])))
    throw new Error("usage: d1-source-cli status | start --snapshot-id ID --epoch N");
  const target={snapshotId:argv[2],epoch:Number(argv[4])};
  const ready=await runD1SourceCli(["status"],send);
  if(!ready.ready||ready.snapshotId!==target.snapshotId||ready.epoch!==target.epoch)
    return {started:false,reason:"source_round_not_ready"};
  let res;
  try{res=await send("POST",target);}catch{return {status:"outcome_unknown",retry:false};}
  if(res.status===202&&res.body?.submitted===true)return {submitted:true,recoveryVerified:false,retry:false};
  if(res.status===409&&res.body?.error==="source_round_not_started")return {started:false,reason:res.body.error};
  return {status:"outcome_unknown",retry:false};
}

if(/(?:^|[\\/])d1-source-cli\.mjs$/.test(process.argv[1]??"")){
  try {
    const result=await runD1SourceCli(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if(result.status==="outcome_unknown"||result.started===false)process.exitCode=1;
  } catch(e) {
    console.error(e?.message?.startsWith("usage:")?e.message:"private_operations_endpoint_unavailable");
    process.exitCode=1;
  }
}
