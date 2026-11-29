import {Buffer} from 'node:buffer';

export function createServiceVerifier({issuer,audience,clientId,fetcher=fetch,now=Date.now,report=()=>{}}={}){
 if(!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer??'')||
    !/^[a-f0-9]{64}$/.test(audience??'')||!/^\w+\.access$/.test(clientId??''))throw Error('c1_access_unconfigured');
 const read=x=>JSON.parse(Buffer.from(x,'base64url').toString('utf8'));
 const deny=code=>{report(code);return false;};
 return async request=>{
   const token=request.headers.get('cf-access-jwt-assertion')??'';
   if(token.length>8000||!/^[-\w]+\.[-\w]+\.[-\w]+$/.test(token))return deny('assertion-missing-or-invalid');
   const [h,p,s]=token.split('.');
   const header=read(h), claims=read(p), t=Math.floor(now()/1000);
   if(header.alg!=='RS256'||!/^[A-Za-z0-9_-]{1,128}$/.test(header.kid??''))return deny('unsupported-signature');
   if(claims.iss!==issuer&&claims.iss!==issuer+'/')return deny('issuer-mismatch');
   const audiences=typeof claims.aud==='string'?[claims.aud]:claims.aud;
   if(!Array.isArray(audiences)||audiences.length>16||!audiences.every(x=>typeof x==='string')||!audiences.includes(audience))
      return deny('audience-mismatch');
   if(claims.type!=='app'||claims.common_name!==clientId||claims.sub!=='')
      return deny('service-identity-mismatch');
   if(
      !Number.isSafeInteger(claims.exp)||claims.exp<=t||
      !Number.isSafeInteger(claims.iat)||claims.iat>t+5||claims.iat>=claims.exp||
      (claims.nbf!==undefined&&(!Number.isSafeInteger(claims.nbf)||claims.nbf>t)))return deny('assertion-time-invalid');
   try{
     const response=await fetcher(issuer+'/cdn-cgi/access/certs',{redirect:'manual',signal:AbortSignal.timeout(5000)});
     if(response.status!==200)return deny('certificates-unavailable');
     const {keys}=await response.json();
     const matches=Array.isArray(keys)?keys.filter(k=>k.kid===header.kid&&k.kty==='RSA'&&(!k.alg||k.alg==='RS256')):[];
     if(matches.length!==1)return deny('signing-key-not-found');
     const algorithm={name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'};
     const publicKey=await crypto.subtle.importKey('jwk',matches[0],algorithm,false,['verify']);
     return (await crypto.subtle.verify(algorithm,publicKey,Buffer.from(s,'base64url'),Buffer.from(h+'.'+p)))||deny('signature-invalid');
   }catch{return deny('verification-unavailable');}
 };
}
