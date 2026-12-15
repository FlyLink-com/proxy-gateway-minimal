import { AuthenticationDetails, CognitoUser, CognitoUserPool } from "amazon-cognito-identity-js";
import { ADMIN_COGNITO_CONFIG } from "./app/admin-cognito-auth";
const pool = new CognitoUserPool({ UserPoolId: ADMIN_COGNITO_CONFIG.userPoolId, ClientId: ADMIN_COGNITO_CONFIG.clientId });
let user = null, token = null;
const $ = (id) => document.getElementById(id);
const show = (id) => { for (const s of ["login","newpass","totp","home"]) $(s).style.display = s===id ? "" : "none"; };
const msg = (t) => { $("msg").textContent = t || ""; };
function callbacks() {
  return {
    onSuccess: (session) => { token = session.getAccessToken().getJwtToken(); msg(""); show("home"); },
    onFailure: (e) => msg(e.message || String(e)),
    newPasswordRequired: () => show("newpass"),
    mfaSetup: () => user.associateSoftwareToken({
      associateSecretCode: (code) => { $("secret").textContent = code; show("totp"); },
      onFailure: (e) => msg(e.message || String(e)),
    }),
    totpRequired: () => show("totp"),
    selectMFAType: () => show("totp"),
    mfaRequired: () => msg("unsupported_mfa_type"),
  };
}
$("loginBtn").onclick = () => {
  const email = $("email").value.trim().toLowerCase();
  user = new CognitoUser({ Username: email, Pool: pool });
  user.authenticateUser(new AuthenticationDetails({ Username: email, Password: $("password").value }), callbacks());
};
$("newpassBtn").onclick = () => user.completeNewPasswordChallenge($("newPassword").value, {}, callbacks());
$("totpBtn").onclick = () => {
  const code = $("totpCode").value.trim();
  if ($("secret").textContent) user.verifySoftwareToken(code, "admin", callbacks());
  else user.sendMFACode(code, callbacks(), "SOFTWARE_TOKEN_MFA");
};
document.querySelectorAll("[data-api]").forEach((b) => b.onclick = async () => {
  const r = await fetch(b.dataset.api, { headers: { Authorization: "Bearer " + token } });
  $("out").textContent = r.status + "\n" + (await r.text()).slice(0, 4000);
});
