import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from "react";
import {
  AdminCognitoLogin,
  clearAdminCognitoSession,
  installAdminAuthFetchInterceptor,
  restoreAdminCognitoSession,
  type AdminCognitoStep
} from "../app/admin-cognito-auth";

// Admin login goes through the AWS identity cloud
// (flylink-cognito-admin-prod): email + password (SRP), first login
// sets a new password from the invitation temporary password and
// enrolls an authenticator app (TOTP), later logins enter the TOTP
// code. The access token is held in memory and attached to Admin API
// calls by the fetch interceptor.
type View = "session" | "login" | "newPassword" | "totpSetup" | "totp" | "ready";

export function AdminAuthBoundary({
  children
}: {
  children: (controls: { onSessionExpired: () => void }) => ReactNode;
}) {
  const loginRef = useRef<AdminCognitoLogin | null>(null);
  const [view, setView] = useState<View>("session");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [code, setCode] = useState("");
  const [secretCode, setSecretCode] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);

  const applyStep = useCallback((step: AdminCognitoStep) => {
    setErrorText(null);
    setPassword("");
    setNewPassword("");
    setCode("");
    if (step.kind === "session") {
      installAdminAuthFetchInterceptor();
      setExpiresAtMs(step.expiresAtMs);
      setSecretCode("");
      setView("ready");
    } else if (step.kind === "newPassword") {
      setView("newPassword");
    } else if (step.kind === "totpSetup") {
      setSecretCode(step.secretCode);
      setView("totpSetup");
    } else {
      setView("totp");
    }
  }, []);

  const fail = useCallback((fallbackView: View) => {
    setErrorText("登录失败，请检查输入后重试。");
    setPassword("");
    setNewPassword("");
    setCode("");
    setView(fallbackView);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void restoreAdminCognitoSession().then((step) => {
      if (cancelled) return;
      if (step) applyStep(step);
      else setView("login");
    });
    return () => {
      cancelled = true;
    };
  }, [applyStep]);

  useEffect(() => {
    if (view !== "ready" || !expiresAtMs) return;
    const delay = Math.max(0, Math.min(expiresAtMs - Date.now(), 2_147_483_647));
    const timer = window.setTimeout(() => {
      void restoreAdminCognitoSession().then((step) => {
        if (step) applyStep(step);
        else {
          setErrorText("登录状态已失效，请重新登录。");
          setView("login");
        }
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [view, expiresAtMs, applyStep]);

  const run = useCallback(
    async (action: () => Promise<AdminCognitoStep>, fallbackView: View) => {
      if (loading) return;
      setLoading(true);
      setErrorText(null);
      try {
        applyStep(await action());
      } catch {
        fail(fallbackView);
      } finally {
        setLoading(false);
      }
    },
    [loading, applyStep, fail]
  );

  const submitLogin = (event: React.FormEvent) => {
    event.preventDefault();
    const login = new AdminCognitoLogin();
    loginRef.current = login;
    const capturedPassword = password;
    setPassword("");
    void run(() => login.start(email, capturedPassword), "login");
  };

  const submitNewPassword = (event: React.FormEvent) => {
    event.preventDefault();
    const login = loginRef.current;
    if (!login) return;
    const captured = newPassword;
    setNewPassword("");
    void run(() => login.submitNewPassword(captured), "newPassword");
  };

  const submitTotp = (event: React.FormEvent) => {
    event.preventDefault();
    const login = loginRef.current;
    if (!login) return;
    const captured = code;
    setCode("");
    void run(
      () => (view === "totpSetup" ? login.submitTotpSetup(captured) : login.submitTotp(captured)),
      view
    );
  };

  const submitLogout = () => {
    clearAdminCognitoSession();
    loginRef.current = null;
    setExpiresAtMs(null);
    setSecretCode("");
    setErrorText(null);
    setView("login");
  };

  const onSessionExpired = useCallback(() => {
    clearAdminCognitoSession();
    setExpiresAtMs(null);
    setErrorText("登录状态已失效，请重新登录。");
    setView("login");
  }, []);

  const renderError = errorText ? (
    <p className="admin-auth-error" role="alert">
      {errorText}
    </p>
  ) : null;
  const loadingHint = loading ? <p>正在验证…</p> : null;

  return (
    <main className="admin-auth-boundary">
      {view === "ready" ? (
        <section className="admin-auth-card">
          <div className="admin-auth-actions">
            <button type="button" onClick={submitLogout} disabled={loading}>
              退出登录
            </button>
          </div>
          {children({ onSessionExpired })}
        </section>
      ) : (
        <section className="admin-auth-card">
          <h1>Admin Console</h1>
          <p>GCC WebOS</p>
          {view === "session" ? (
            <>
              {renderError}
              {loadingHint ?? <p>正在验证…</p>}
            </>
          ) : null}
          {view === "login" ? (
            <form onSubmit={submitLogin}>
              <div className="admin-auth-field">
                <label htmlFor="admin-auth-email">邮箱</label>
                <input
                  id="admin-auth-email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={loading}
                />
              </div>
              <div className="admin-auth-field">
                <label htmlFor="admin-auth-password">密码</label>
                <input
                  id="admin-auth-password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  disabled={loading}
                />
              </div>
              {renderError}
              {loadingHint}
              <div className="admin-auth-actions">
                <button type="submit" disabled={loading}>
                  登录
                </button>
              </div>
            </form>
          ) : null}
          {view === "newPassword" ? (
            <form onSubmit={submitNewPassword}>
              <p>首次登录，请设置新密码（至少 12 位，含大小写字母、数字和符号）。</p>
              <div className="admin-auth-field">
                <label htmlFor="admin-auth-new-password">新密码</label>
                <input
                  id="admin-auth-new-password"
                  name="newPassword"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  disabled={loading}
                />
              </div>
              {renderError}
              {loadingHint}
              <div className="admin-auth-actions">
                <button type="submit" disabled={loading}>
                  设置新密码
                </button>
              </div>
            </form>
          ) : null}
          {view === "totpSetup" || view === "totp" ? (
            <form onSubmit={submitTotp}>
              {view === "totpSetup" ? (
                <p>
                  请在验证器应用中添加此密钥，然后输入 6 位验证码完成绑定：
                  <br />
                  <code>{secretCode}</code>
                </p>
              ) : null}
              <div className="admin-auth-field">
                <label htmlFor="admin-auth-code">动态验证码</label>
                <input
                  id="admin-auth-code"
                  name="totp"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  disabled={loading}
                />
              </div>
              {renderError}
              {loadingHint}
              <div className="admin-auth-actions">
                <button type="submit" disabled={loading}>
                  验证并登录
                </button>
              </div>
            </form>
          ) : null}
        </section>
      )}
    </main>
  );
}
