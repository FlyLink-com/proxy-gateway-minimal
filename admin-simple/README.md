# FlyLink Admin (minimal)

极简 Admin 页：Cognito 登录（临时密码→新密码→TOTP）+ 现有 Admin 接口入口。
托管在 Cloudflare Worker `flylink-admin`，页面不依赖 BWH nginx；
`/api/*` 暂转发到现有 Admin 接口源，接口迁到 Worker 后改 `API_ORIGIN`。

构建 app.js：`cd admin && ./node_modules/.bin/rolldown src/admin-simple-main.js --file ../admin-simple/app.js --format iife`
