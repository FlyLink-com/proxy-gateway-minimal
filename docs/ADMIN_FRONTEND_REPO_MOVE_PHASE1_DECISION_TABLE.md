# Admin 前端 Phase 1 逐文件裁决表

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: admin_frontend_repo_move_phase1_decision_table
  superseded_by: null
  last_verified_at: 2026-12-12
  production_authority: false
```

- 基线：主仓 `FlyLink-com/proxy-gateway-minimal` 主干 `ea665bb2`（2026-12-11T14:17:17Z）；快照 `gccltd/gccwebos-admin-local` fix 分支尖 `8d00c8b3`（2026-10-23T14:09:48Z，比 main `1fa11b8` 多 1 提交）。
- SHA 为 SHA-256 前 12 位；完整 SHA 与字节数见 `inventory.json`（同目录工作区）。
- 裁决含义：MAIN = 种子取主仓版；RETAIN = 主仓独有，种子保留；PORT（有条件）= 不进种子，列入 Phase 3 后移植 backlog，须满足理由中写明的前置；PORT（必须）= 种子组装时即带入的补丁；DROP = 不移植，快照归档后仍可找回。
- 统计：内容不同 65（MAIN 57、MAIN + PORT 8）、仅快照有 26（PORT 14、DROP 12）、仅主仓有 21（RETAIN 21）、内容相同 271。种子文件数 = 357（主仓 admin/ 全量）+ 1 处补丁（skipIf 守卫）。

| # | 类别 | 路径 | 快照 8d00c8b3 | 主仓 ea665bb2 | 裁决 | 理由 |
|---|---|---|---|---|---|---|
| 1 | 内容不同 | `README.md` | `811cf34bc343` / 3963 B | `58dc79993d82` / 4177 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 2 | 内容不同 | `package-lock.json` | `adea544f2eb2` / 166230 B | `1cca5c157133` / 177064 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 3 | 内容不同 | `package.json` | `3e1af007f500` / 1847 B | `5634eafe206c` / 1948 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 4 | 内容不同 | `portal-web/index.html` | `76accc4572f8` / 532 B | `8935a76b7a68` / 583 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 5 | 内容不同 | `portal/index.html` | `2b7ed226e2fb` / 528 B | `769faa6d44c0` / 579 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 6 | 内容不同 | `site/index.html` | `4ddae734ee33` / 575 B | `2a8864753bf6` / 626 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 7 | 内容不同 | `src/app/admin-user-monitor-client.ts` | `2ebe722c4da2` / 34265 B | `174f7d5b9724` / 27151 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：把快照的 registrations()、share/organic attribution、accounts email 与 census 计数搬回 main 版之上；前置：服务端须新建 GET /api/admin/platform/user-monitor/registrations（BWH server 与 Worker 现均无此路由），且 Yi 须定 Admin 台是否可显用户全邮箱（与 main 的 email-masking 方向冲突）。 |
| 8 | 内容不同 | `src/app/use-admin-user-monitor.ts` | `e437f11ba541` / 17058 B | `00a51b7fe5a5` / 15830 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：把 loadRegistrations + applyChartSpan 搬回；与 client 同前置。 |
| 9 | 内容不同 | `src/features/company-site/company-site-page.tsx` | `2b0bd7f0b971` / 53430 B | `07eb04e3c1f8` / 56348 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 10 | 内容不同 | `src/features/subscriptions/types.ts` | `a6c9eee68f56` / 29537 B | `33dfb6513c3c` / 29664 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 11 | 内容不同 | `src/features/user-commerce/user-commerce-client.ts` | `2d48db7e0c33` / 9870 B | `b269387b21c6` / 10843 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 12 | 内容不同 | `src/features/user-commerce/user-commerce-workspace.tsx` | `1863eb828eea` / 11496 B | `49e3a485d403` / 12453 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 13 | 内容不同 | `src/features/user-portal/commerce/api-contract.ts` | `41f57228e535` / 8988 B | `af0daaf95494` / 9231 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 14 | 内容不同 | `src/features/user-portal/commerce/commerce-client.ts` | `179c0a9fadac` / 46244 B | `d4ae60ed28b9` / 48962 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 15 | 内容不同 | `src/features/user-portal/commerce/use-coins-purchase-flow.ts` | `763dfa5be298` / 22664 B | `026e257516a3` / 22850 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 16 | 内容不同 | `src/features/user-portal/portal-entry.ts` | `e326bf549d49` / 2081 B | `3951d62e88e6` / 9795 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 17 | 内容不同 | `src/features/user-portal/recharge/portal-recharge-client.ts` | `70458127e3d2` / 15548 B | `f4afe9c4b1d5` / 16712 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 18 | 内容不同 | `src/features/user-portal/recharge/portal-recharge-dialog.tsx` | `0a01269857ce` / 10697 B | `23ad0b3450da` / 12834 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 19 | 内容不同 | `src/features/user-portal/recharge/use-portal-recharge.ts` | `1ff269c05747` / 24000 B | `74532624a616` / 25888 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 20 | 内容不同 | `src/features/user-portal/user-portal-http.ts` | `af9b26d1888d` / 23554 B | `df1f0d331714` / 57414 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 21 | 内容不同 | `src/features/user-portal/user-portal-local.ts` | `ab3d061f5306` / 29465 B | `00eb944fab68` / 29838 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 22 | 内容不同 | `src/features/user-portal/user-portal-page.tsx` | `7d19c5dd2d69` / 274176 B | `285b71464822` / 275760 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 23 | 内容不同 | `src/features/user-portal/user-portal-parsers.ts` | `ac1c1935ff7d` / 26100 B | `008b6ec28f6f` / 26710 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 24 | 内容不同 | `src/features/user-portal/user-portal-types.ts` | `db3abdc4e4ae` / 16949 B | `2ba4e198cc35` / 18383 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 25 | 内容不同 | `src/features/user-portal/user-registration-page.tsx` | `9c5c78c544f2` / 22771 B | `cf79f77ab517` / 23418 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 26 | 内容不同 | `src/features/user-portal/wallet-first-marketplace-panel.tsx` | `55acfbffdf15` / 26065 B | `8dbabe408ced` / 26242 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 27 | 内容不同 | `src/pages/admin-auth-boundary.tsx` | `36f59daa1096` / 14801 B | `272e752cb236` / 8945 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 28 | 内容不同 | `src/pages/admin-monitor-workspace.tsx` | `b163186d12cd` / 30009 B | `83d1dc3fa15a` / 30065 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 29 | 内容不同 | `src/pages/admin-operations-shell.tsx` | `757a3c83df2c` / 11526 B | `9fb3141703a3` / 11178 B | MAIN + PORT | canonical 以主仓为准；PORT（微）：只搬 fix 分支的 autoStart={!isPreview} 一行，随 Group R 一起走；其余以 main 为准（main 的内联重构 + OperationsDashboardLive 保留）。 |
| 30 | 内容不同 | `src/pages/admin-user-monitor-workspace.styles.css` | `17fac19bc9c1` / 62222 B | `60e9f50a6f53` / 5603 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：只把被搬回的板块所需的 .aum-* 规则补回 main 的 5.6 KB 版，不整包覆盖；快照 62 KB 版其余规则随未搬板块丢弃。 |
| 31 | 内容不同 | `src/pages/admin-user-monitor-workspace.tsx` | `19383877d2ca` / 33982 B | `89f11e69fc6e` / 22873 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：把邮箱列、可拖列宽、注册图表/详情钻取、commerce/trend 板块搬回 main 版工作台之上；视觉部分可直接搬，数据部分须等 registrations 接口；fix 分支的 autoStart={…} 门随同搬入。 |
| 32 | 内容不同 | `src/pages/dashboard-page.tsx` | `f5b9e0e83f27` / 11327 B | `679b947f15bc` / 20052 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 33 | 内容不同 | `src/portal-main.tsx` | `f625d6204a07` / 2065 B | `2dca49769733` / 3425 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 34 | 内容不同 | `src/portal-static-preserve.css` | `95009be217ae` / 688 B | `307f50ffda80` / 724 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 35 | 内容不同 | `src/site-main.tsx` | `663ba99fa12a` / 295 B | `f95bffe13e47` / 626 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 36 | 内容不同 | `src/styles.css` | `a28523ca542d` / 348 B | `26e960e4465b` / 384 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 37 | 内容不同 | `src/styles/portal-static-preserve/user-portal-commerce.css` | `a2b00ab466fe` / 80758 B | `2b3ac5eaaf1e` / 81241 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 38 | 内容不同 | `src/test/admin-auth-boundary.test.tsx` | `1498db9e3750` / 14661 B | `1471d4c98649` / 4503 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 39 | 内容不同 | `src/test/admin-dashboard.test.tsx` | `76e9085bacb4` / 18527 B | `f94c2bd45164` / 27326 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 40 | 内容不同 | `src/test/admin-formal-entry.test.tsx` | `15f94062b4fa` / 7592 B | `8a0b11449169` / 4076 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 41 | 内容不同 | `src/test/admin-operations-shell.test.tsx` | `a467654b24af` / 17797 B | `9c175ec4479a` / 20195 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 42 | 内容不同 | `src/test/admin-production-baseline-app.test.tsx` | `c31206a64211` / 4903 B | `2033e2eb9707` / 4899 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 43 | 内容不同 | `src/test/admin-user-monitor-client.test.ts` | `d15882f74ba7` / 27185 B | `0ab1fa78b1ac` / 25257 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：把 registrations/attribution/邮箱断言的测试随 client 搬回。 |
| 44 | 内容不同 | `src/test/admin-user-monitor-workspace.test.tsx` | `de77e99a6709` / 35831 B | `e4a30595efe3` / 17923 B | MAIN + PORT | canonical 以主仓为准；PORT（有条件）：把注册分析相关测试随 workspace 搬回。 |
| 45 | 内容不同 | `src/test/company-site.test.tsx` | `3ff15e662d8d` / 28775 B | `78c7d17ee019` / 29972 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 46 | 内容不同 | `src/test/navigation.test.ts` | `82ee7ee5cbdb` / 27620 B | `f9c8d35b210e` / 27411 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 47 | 内容不同 | `src/test/portal-coins-commerce-client.test.ts` | `6d5e9f993e42` / 39820 B | `eabaa6f5c0cf` / 43408 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 48 | 内容不同 | `src/test/portal-coins-marketplace.test.tsx` | `d7a0466e5a83` / 96881 B | `b4f83d7d89b5` / 97383 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 49 | 内容不同 | `src/test/portal-coins-purchase-flow.test.tsx` | `78bba9640dad` / 43143 B | `efd979276559` / 47850 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 50 | 内容不同 | `src/test/portal-entry.test.tsx` | `4f96740bcf45` / 4187 B | `7cd1f89cbdca` / 10648 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 51 | 内容不同 | `src/test/portal-recharge-checkout-layout.test.tsx` | `f2eb565f9f5c` / 10171 B | `075457781976` / 10935 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 52 | 内容不同 | `src/test/portal-recharge-interaction-recovery.test.tsx` | `31f703bf239e` / 20360 B | `dcbaed98c087` / 21682 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 53 | 内容不同 | `src/test/portal-recharge.test.tsx` | `579d36fb6d05` / 77448 B | `6feae1d41cc5` / 80317 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 54 | 内容不同 | `src/test/portal-wallet-first-commerce-client.test.ts` | `858658f80da5` / 8764 B | `1088c0a5b34b` / 12213 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 55 | 内容不同 | `src/test/portal-wallet-first-marketplace.test.tsx` | `f46b85f92f60` / 24200 B | `a449a80cfd29` / 26160 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 56 | 内容不同 | `src/test/subscriptions.test.ts` | `60944ddab60d` / 54505 B | `090040fe1997` / 54618 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 57 | 内容不同 | `src/test/third-party-admin-contract-integration.test.ts` | `c2c422aac1d2` / 8286 B | `3cea871bf869` / 7420 B | MAIN + PORT | canonical 以主仓为准；PORT（必须、无条件）：只搬 fix 分支的 skipIf 守卫（server/ 不在场时明确跳过）；新仓无 server/ 树，无此守卫该套件在新仓必失败。main 版其余内容为准。 |
| 58 | 内容不同 | `src/test/third-party-admin-entry.test.tsx` | `3c40d7c2d2f6` / 3653 B | `205b987bc462` / 2707 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 59 | 内容不同 | `src/test/third-party-node-names-entry.test.tsx` | `741a335e815f` / 3057 B | `8e707f6318e6` / 3077 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 60 | 内容不同 | `src/test/use-admin-user-monitor.test.tsx` | `05974fd73b8c` / 22057 B | `1c5c300a722e` / 21972 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 61 | 内容不同 | `src/test/user-commerce-client.test.ts` | `925ed75156c1` / 2759 B | `bc8919d0db9d` / 3749 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 62 | 内容不同 | `src/test/user-commerce-workspace.test.tsx` | `51c5a05d1663` / 3818 B | `4ac76a50939a` / 7224 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 63 | 内容不同 | `src/test/user-portal.test.tsx` | `529208ad803d` / 287249 B | `c1dddf7eef60` / 289870 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 64 | 内容不同 | `vite.config.ts` | `0e01c02bc34d` / 422 B | `7a8994932323` / 604 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 65 | 内容不同 | `vite.portal.config.ts` | `07e106c9ae9a` / 2331 B | `c201626c1679` / 3269 B | MAIN | canonical 以主仓为准；快照独有内容或为已退役行为（BWH 登录/旧 /api/portal/* 登录/旧试用注册回退），或为已被 main 重构/增强覆盖的旧实现（见逐文件审读记录），不搬。 |
| 66 | 仅快照有 | `src/app/admin-auth-client.ts` | `b766bd9a6940` / 7473 B | — | DROP | DROP：BWH 密码 + TOTP 会话客户端。main 已以 Cognito 登录（admin-cognito-auth.ts）全面取代，线上部署产物（6cccaa0a）即 Cognito 版；BWH 直连登录已退役，不搬。 |
| 67 | 仅快照有 | `src/app/admin-local-mirror-client.ts` | `754123684843` / 18598 B | — | DROP | DROP：调 /api/local-mirror/snapshot|sync 的客户端；唯一调用方是 local-mirror-panel；该接口只存在于预览 vite 插件内，生产不存在。 |
| 68 | 仅快照有 | `src/pages/admin-chart-range.tsx` | `5e5d040b9aba` / 7313 B | — | PORT（有条件） | PORT（有条件）：图表日期范围选择器（QuickRange/DateRangePicker）；随 Group R。 |
| 69 | 仅快照有 | `src/pages/admin-chart-tooltip.tsx` | `87729ed2cb2c` / 1154 B | — | PORT（有条件） | PORT（有条件）：图表十字准线与 tooltip；随 Group R。 |
| 70 | 仅快照有 | `src/pages/admin-composition-donut.tsx` | `053cd55bb4a3` / 3924 B | — | PORT（有条件） | PORT（有条件）：构成 donut 图；随 Group R。 |
| 71 | 仅快照有 | `src/pages/admin-dashboard-commerce.tsx` | `9b66513d9aee` / 9816 B | — | PORT（有条件） | PORT（有条件）：commerce 透镜面板（all/paid/renewed/lapsed）；随 Group R。 |
| 72 | 仅快照有 | `src/pages/admin-designed-preferences.ts` | `96047378c080` / 2685 B | — | DROP | DROP：随 designed-shell 丢弃（sample|mirror|live 偏好与 x-gcc-admin-data-mode 头只服务该壳）。 |
| 73 | 仅快照有 | `src/pages/admin-designed-shell.tsx` | `288a00638982` / 13637 B | — | DROP | DROP：三模预览壳（sample/mirror/live，内嵌 BWH 版 AuthBoundary + 镜像面板 + 工作台）。main 已有 admin-fixture-preview 样例预览与 production-baseline 对比壳；live/mirror 两模依赖已冻结的 BWH 直连与已退役的 BWH 密码登录，重建须基于 Cognito + D1 读路径另立项，不原样搬。 |
| 74 | 仅快照有 | `src/pages/admin-local-mirror-panel.tsx` | `7e2ce2082dae` / 8877 B | — | DROP | DROP：本地 SQLite 镜像面板；唯一挂载点是 designed-shell；上游模块 D4 已裁丢弃。 |
| 75 | 仅快照有 | `src/pages/admin-metric-card.tsx` | `9cc59883f2d3` / 1524 B | — | PORT（有条件） | PORT（有条件）：MetricCard/CensusStat；随 Group R。 |
| 76 | 仅快照有 | `src/pages/admin-quiet-swap.ts` | `55b3b956bd10` / 469 B | — | PORT（有条件） | PORT（有条件）：useQuietSwap（无闪切换）；随 Group R。 |
| 77 | 仅快照有 | `src/pages/admin-registration-bars.tsx` | `90cbdcf7d2fd` / 13239 B | — | PORT（有条件） | PORT（有条件）：注册柱状图；随 Group R。 |
| 78 | 仅快照有 | `src/pages/admin-registration-detail.tsx` | `a2d7dc8488cf` / 16573 B | — | PORT（有条件） | PORT（有条件）：按日注册详情钻取（含 fix 分支的 reduce<number> 类型修正）；须 registrations 接口；邮箱展示须过 Yi 的邮箱可见裁决。 |
| 79 | 仅快照有 | `src/pages/admin-registration-insight.tsx` | `bf893c11d35d` / 8136 B | — | PORT（有条件） | PORT（有条件）：注册洞察面板；随 Group R。 |
| 80 | 仅快照有 | `src/pages/admin-trend-board.tsx` | `f552964c5a8b` / 412 B | — | PORT（有条件） | PORT（有条件）：趋势板容器；随 Group R。 |
| 81 | 仅快照有 | `src/pages/admin-trend-metrics.ts` | `fae4b5eaba79` / 619 B | — | PORT（有条件） | PORT（有条件）：趋势指标清单；随 Group R。 |
| 82 | 仅快照有 | `src/pages/admin-user-monitor-view.ts` | `df19ee36ee24` / 11653 B | — | PORT（有条件） | PORT（有条件）：注册分析视图助手（列宽拖拽、bar/line 判定、span、tooltip 定位）；随 Group R 搬入，前置同 client。 |
| 83 | 仅快照有 | `src/test/admin-auth-client.test.ts` | `fcb964855ca9` / 8638 B | — | DROP | DROP：随 admin-auth-client 丢弃。 |
| 84 | 仅快照有 | `src/test/admin-auth-feedback.test.tsx` | `5bf5e6c699d6` / 3695 B | — | DROP | DROP：BWH 登录反馈测试；main 的 admin-auth-boundary.test.tsx 已覆盖 Cognito 版等价行为。 |
| 85 | 仅快照有 | `src/test/admin-designed-preferences.test.ts` | `5d8f643a8b49` / 1289 B | — | DROP | DROP：随 designed-preferences 丢弃。 |
| 86 | 仅快照有 | `src/test/admin-designed-shell.test.tsx` | `953a4f61652d` / 7686 B | — | DROP | DROP：随 designed-shell 丢弃。 |
| 87 | 仅快照有 | `src/test/admin-registration-detail.test.tsx` | `126ca87c26da` / 8877 B | — | PORT（有条件） | PORT（有条件）：随 registration-detail 搬入。 |
| 88 | 仅快照有 | `src/test/admin-user-monitor-view.test.ts` | `01661adebfaf` / 6226 B | — | PORT（有条件） | PORT（有条件）：随 admin-user-monitor-view 搬入。 |
| 89 | 仅快照有 | `src/user-monitor-preview-main.tsx` | `204455b84e32` / 10458 B | — | DROP | DROP：:4199 独立预览入口；随 designed-shell 丢弃。 |
| 90 | 仅快照有 | `user-monitor-preview.html` | `bea52981c67c` / 336 B | — | DROP | DROP：随预览入口丢弃。 |
| 91 | 仅快照有 | `vite.user-monitor-preview.config.ts` | `e89941efb0f1` / 5191 B | — | DROP | DROP：预览 vite 配置（含 localMirrorPlugin + previewApiGate 回环代理）；随预览入口丢弃。 |
| 92 | 仅主仓有 | `src/admin-simple-main.js` | — | `800638dc783f` / 1967 B | RETAIN | RETAIN：main 新增的简版入口。 |
| 93 | 仅主仓有 | `src/app/admin-cognito-auth.ts` | — | `304205c329e2` / 7447 B | RETAIN | RETAIN：Admin Cognito 登录（SRP + newPassword + totpSetup/totp），已部署的认证方式。 |
| 94 | 仅主仓有 | `src/app/operations-dashboard-client.ts` | — | `fa100078ec92` / 8247 B | RETAIN | RETAIN：main 新增的运营仪表盘客户端。 |
| 95 | 仅主仓有 | `src/features/ads-attribution-contract.ts` | — | `ff8e5bd4e5d2` / 634 B | RETAIN | RETAIN：广告归因契约。 |
| 96 | 仅主仓有 | `src/features/ads-attribution.ts` | — | `a6c7ca8616e1` / 13438 B | RETAIN | RETAIN：广告归因（Portal + 官网点击 handoff）。 |
| 97 | 仅主仓有 | `src/features/ads-consent-preference-panel.tsx` | — | `ee720001819a` / 11692 B | RETAIN | RETAIN：广告同意偏好面板。 |
| 98 | 仅主仓有 | `src/features/user-portal/email-masking.ts` | — | `87da1627c66c` / 3228 B | RETAIN | RETAIN：邮箱脱敏；与 Group R 的邮箱展示裁决直接相关——新仓默认只显脱敏邮箱。 |
| 99 | 仅主仓有 | `src/features/user-portal/portal-cognito-auth.ts` | — | `0719d31b8fa4` / 12449 B | RETAIN | RETAIN：Portal Cognito 登录。 |
| 100 | 仅主仓有 | `src/features/user-portal/secure-idempotency-key.ts` | — | `02959d357b2a` / 1622 B | RETAIN | RETAIN：幂等键。 |
| 101 | 仅主仓有 | `src/styles/ads-consent.css` | — | `1a6c4121668b` / 2407 B | RETAIN | RETAIN：广告同意样式。 |
| 102 | 仅主仓有 | `src/test/admin-cognito-auth.test.ts` | — | `141f390fe654` / 989 B | RETAIN | RETAIN：Cognito 登录测试。 |
| 103 | 仅主仓有 | `src/test/admin-operations-dashboard-integration.test.tsx` | — | `a6b94c92ae20` / 2931 B | RETAIN | RETAIN。 |
| 104 | 仅主仓有 | `src/test/ads-attribution.test.ts` | — | `797278fca41c` / 10472 B | RETAIN | RETAIN。 |
| 105 | 仅主仓有 | `src/test/ads-consent-preference-panel.test.tsx` | — | `1502b9879e3b` / 9062 B | RETAIN | RETAIN。 |
| 106 | 仅主仓有 | `src/test/email-masking.test.ts` | — | `0b24c83b84b8` / 5490 B | RETAIN | RETAIN。 |
| 107 | 仅主仓有 | `src/test/operations-dashboard-client.test.ts` | — | `61bcd5e83ec9` / 5398 B | RETAIN | RETAIN。 |
| 108 | 仅主仓有 | `src/test/password-normalization-vectors.ts` | — | `a8551a4340a7` / 1043 B | RETAIN | RETAIN：密码规范化向量。 |
| 109 | 仅主仓有 | `src/test/portal-ads-consent-client.test.ts` | — | `78f9bb735372` / 2878 B | RETAIN | RETAIN。 |
| 110 | 仅主仓有 | `src/test/portal-cognito-auth.test.ts` | — | `29a74aef5223` / 2400 B | RETAIN | RETAIN。 |
| 111 | 仅主仓有 | `src/test/portal-cognito-wiring.test.ts` | — | `d37d6f41f287` / 20625 B | RETAIN | RETAIN。 |
| 112 | 仅主仓有 | `vercel.json` | — | `9b2eda2bed5a` / 993 B | RETAIN | RETAIN：Vercel 构建/输出/rewrites 配置（build npm run build、output dist、/api → Worker relay）；快照无此文件。 |
