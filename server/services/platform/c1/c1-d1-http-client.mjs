// Synthetic remote validation transport. Deliberately no production mode.
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function createIsolatedD1HttpClient({account, database, name, token, fetcher=fetch}){
 if(typeof account!=='string'||!/^[a-f0-9]{32}$/.test(account)||!uuid.test(database??'')||
    !/^flylink-c1-executor-isolated-[0-9]{14}$/.test(name??'')||
    typeof token!=='string'||!/^[A-Za-z0-9_-]{20,}$/.test(token)||typeof fetcher!=='function')fail('isolated_d1_configuration_invalid');
 const root='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+database;
 async function send(path,body){
  const headers={authorization:'Bearer '+token,accept:'application/json'};
  if(body)headers['content-type']='application/json';
  let response;
  try{response=await fetcher(root+path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,
    redirect:'error',signal:AbortSignal.timeout(12000)});}catch{fail('isolated_d1_transport_unknown');}
  if(!response.ok)fail('isolated_d1_http_'+response.status);
  let json;try{json=await response.json();}catch{fail('isolated_d1_response_invalid');}
  if(json?.success!==true)fail('isolated_d1_response_invalid');
  return json.result;
 }
 async function assureIdentity(target){
  if(target!==database)return false;
  const d=await send('');
  return d?.uuid===database&&d?.name===name;
 }
 return Object.freeze({assureIdentity,async query(sql,params){
  if(!await assureIdentity(database))fail('isolated_d1_identity_mismatch');
  return send('/query',{sql,params});
 }});
}
