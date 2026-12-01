const PATH='/v1/agent/writer-readback';
const ref=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const nonce=/^[A-Za-z0-9_-]{32}$/;
const json=(status,body,headers={})=>Response.json(body,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff',...headers}});

export function createC1WriterReadbackRoute({origin,issuer}){
  if(new URL(origin).origin!==origin||!origin.startsWith('https://')||typeof issuer!=='function')
    throw new TypeError('c1_writer_route_invalid');
  return async request=>{
    const url=new URL(request.url);
    if(url.pathname!==PATH||url.origin!==origin)return json(404,{error:{code:'not_found'}});
    if(request.method!=='GET')return json(405,{error:{code:'method_not_allowed'}},{allow:'GET'});
    const p=url.searchParams,names=['nodeRef','channelRef','nonce'];
    if([...p.keys()].length!==3||!names.every(k=>p.getAll(k).length===1)||
      !ref.test(p.get('nodeRef'))||!ref.test(p.get('channelRef'))||!nonce.test(p.get('nonce')))
      return json(400,{error:{code:'invalid_writer_challenge'}});
    try{return json(200,await issuer(Object.fromEntries(p)));}
    catch{return json(503,{error:{code:'writer_readback_unavailable'}});}
  };
}
