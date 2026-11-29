import {handlePlan50PermitIsolated} from "./checkout-plan50-permit-handler.mjs";

// Explicit isolated entry point; no production route or binding is configured.
export default {
  fetch(request,env){
    if(env?.PLAN50_ISOLATION_MODE!=="synthetic_only"||!env.CONTROL_DB){
      return new Response(null,{status:503,headers:{"cache-control":"no-store"}});
    }
    return handlePlan50PermitIsolated(request,{db:env.CONTROL_DB,keyHex:env.PLAN50_PERMIT_HMAC_HEX});
  }
};
