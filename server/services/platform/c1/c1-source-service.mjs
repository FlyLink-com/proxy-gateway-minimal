import {readFileSync} from "node:fs";
import {createPrivateKey,createPublicKey} from "node:crypto";
import Database from "better-sqlite3";
import {listenCommittedC1Source} from "./c1-source-loopback.mjs";
import {WRITER_AUTHORITY_TABLE} from "../c1-agent-writer-authority.mjs";

// Separate service: opens the configured existing SQLite file read-only.
// Credentials are supplied as files by the service manager, never on argv.
try {
 const config=JSON.parse(readFileSync(process.argv[2],"utf8"));
 const dir=process.env.CREDENTIALS_DIRECTORY;
 if(!dir || !config?.database?.startsWith("/") || /[\u0000\r\n]/.test(config.database)) throw new Error();
 const db=new Database(config.database,{readonly:true,fileMustExist:true,timeout:1000});
 db.pragma("query_only=ON");
 const required=["c1_scoped_signed_basis","d1_freeze_drain_coordinator_log","d1_snapshot_gate_log",WRITER_AUTHORITY_TABLE];
 const has=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
 if(!required.every(name=>has.get(name))) { console.error("c1_source_schema_not_ready"); process.exit(1); }
 const secret=readFileSync(dir+"/source-transport-key","utf8").trim();
 const privateKey=createPrivateKey(readFileSync(dir+"/source-signer"));
 const server=listenCommittedC1Source({db,secret,intent:config.intent,
  pinned:{source:config.source,target:config.target,version:config.version,scope:"agent-only"},
  privateKey,publicKey:createPublicKey(privateKey)});
 server.once("error",()=>{console.error("c1_source_listener_failed");process.exit(1);});
 process.once("SIGTERM",()=>server.close(()=>db.close()));
} catch { console.error("c1_source_startup_failed"); process.exit(1); }
