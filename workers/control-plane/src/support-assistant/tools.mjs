// AI support assistant read-only tools (2026-12-14).
// Tools are registered server-side only. The model can request a
// registered tool by name with schema-validated arguments; it cannot
// generate SQL, request arbitrary URLs, call unregistered APIs, pick
// an account, or perform any write. Every query is scoped to the
// account resolved from the verified Cognito binding. Ticket creation
// is preview-only here: the user confirms in the UI and the existing
// support create endpoint (Idempotency-Key + write gate) does the write.

import {
  SupportTicketRepository,
  SUPPORT_CATEGORIES,
  SUPPORT_PLATFORMS,
  SUPPORT_URGENCIES,
  projectTicketRow,
  projectMessageRow,
  summarizeTicket,
  validateMessageText,
  validateTicketTitle,
  validateTicketPlatform,
  validateTicketUrgency,
  validateRelatedOrderId,
  validateRelatedOrderKind,
} from "../repositories/support-ticket-repository.mjs";
import { redactSensitive } from "./context.mjs";
import { displayCycleUsageFromRollup } from "../../../../shared/domain/billing/usage-billing-cycle.mjs";
import { ASSISTANT_LIMITS } from "./validation.mjs";

export class AssistantToolError extends Error {
  constructor(code) {
    super(code);
    this.name = "AssistantToolError";
    this.code = code;
  }
}

// Authoritative FAQ knowledge source. Mirrors the portal FAQ
// (flylink-web-portal src/features/user-portal/support/support-faq.ts,
// 6 real entries); keep the two in sync. No entry may publish a
// support mailbox or invented policy/price content.
export const ASSISTANT_FAQ_ENTRIES = Object.freeze([
  {
    id: "download-install",
    questionZh: "如何下载安装客户端？",
    questionEn: "How do I download and install a client?",
    answerZh: "在指导中心里选择你的设备和客户端，即可看到对应客户端的真实下载地址与选包说明，下载安装后按指南继续导入订阅。",
    answerEn: "Pick your device and client in the guide center to see the real download links and package notes, then continue with importing your subscription.",
    keywords: "下载 安装 客户端 download install client clash hiddify",
  },
  {
    id: "import-subscription",
    questionZh: "如何导入订阅链接？",
    questionEn: "How do I import my subscription link?",
    answerZh: "先在指南中复制订阅链接，再按所选客户端的导入步骤粘贴导入。指南里有每个客户端的图文导入说明，请勿把订阅原始链接发到工单里。",
    answerEn: "Copy the subscription link in the guide, then follow the import steps for your client. The guide has illustrated steps per client; never paste the raw link into a ticket.",
    keywords: "导入 订阅 链接 import subscription link url 配置",
  },
  {
    id: "connection-fails",
    questionZh: "连接失败怎么办？",
    questionEn: "What if the connection fails?",
    answerZh: "先更新订阅，或换一条线路再试；同时确认客户端的系统代理或 VPN 权限已经开启。仍无法连接时，提交工单并写明客户端名称、版本和报错信息。",
    answerEn: "Update the subscription or switch to another line first, and make sure the system proxy or VPN permission is on. If it still fails, open a ticket with the client name, version, and error message.",
    keywords: "连接 失败 报错 线路 代理 vpn connect fail error",
  },
  {
    id: "link-leaked",
    questionZh: "订阅链接泄露了怎么办？",
    questionEn: "What if my subscription link leaked?",
    answerZh: "可以在指导中心中重置订阅链接。重置后旧链接失效；已经下载到客户端的配置不会仅因链接重置被远程删除，需要在客户端重新导入新链接。",
    answerEn: "Reset the subscription link in the guide center. The old link stops working; configs already downloaded are not remotely deleted, so re-import the new link in your client.",
    keywords: "泄露 重置 链接 安全 leaked reset link security",
  },
  {
    id: "buy-renew",
    questionZh: "如何购买或续费套餐？",
    questionEn: "How do I buy or renew a plan?",
    answerZh: "购买与续费在套餐商城完成，余额与充值在钱包余额页查看；已购买的订单状态可在订单流水中查看。",
    answerEn: "Buy or renew in the plan marketplace, check balance and top-ups in the wallet, and review order status in your order history.",
    keywords: "购买 续费 套餐 支付 充值 订单 buy renew plan payment order",
  },
  {
    id: "ticket-replies",
    questionZh: "工单回复在哪里看？",
    questionEn: "Where do I see ticket replies?",
    answerZh: "客服回复会显示在工单详情里，工单状态变为「已回复」时需要你补充信息；进度也可在支持中心与通知中心查看。",
    answerEn: "Replies appear in the ticket detail. When the status becomes Replied, we need more information from you; progress is also visible in the support center and the notification center.",
    keywords: "工单 回复 客服 进度 ticket reply support progress",
  },
]);

export function searchAssistantFaq(query) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return [];
  const terms = needle.split(/\s+/u).filter(Boolean);
  return ASSISTANT_FAQ_ENTRIES.filter((entry) => {
    const haystack = [
      entry.questionZh, entry.questionEn, entry.answerZh, entry.answerEn,
      entry.keywords,
    ].join(" ").toLowerCase();
    return terms.some((term) => haystack.includes(term))
      || haystack.includes(needle);
  }).map(({ keywords: _keywords, ...entry }) => entry);
}

const TICKET_ID_PATTERN = /^supt_[a-z0-9]+_[a-z0-9]{6}$/u;

function exactArgs(args, allowed, required) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new AssistantToolError("invalid_tool_args");
  }
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new AssistantToolError("invalid_tool_args");
  }
  for (const key of required) {
    if (!(key in args)) throw new AssistantToolError("invalid_tool_args");
  }
  return args;
}

function limitArg(args, fallback = 5, max = 10) {
  if (args.limit === undefined) return fallback;
  if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > max) {
    throw new AssistantToolError("invalid_tool_args");
  }
  return args.limit;
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

export const ASSISTANT_TOOL_DEFINITIONS = Object.freeze([
  {
    name: "faq_search",
    description: "Search the authoritative FlyLink FAQ. Returns matching entries, or an empty list when there is no reliable answer.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: 100 } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_my_orders",
    description: "List the signed-in user's own recent commerce and recharge orders with their exact statuses.",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 10 } },
      additionalProperties: false,
    },
  },
  {
    name: "get_my_wallet",
    description: "Get the signed-in user's wallet status and coin balances (available/held/pending as stored).",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_wallet_ledger",
    description: "List the signed-in user's recent wallet ledger entries as stored.",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 10 } },
      additionalProperties: false,
    },
  },
  {
    name: "get_my_tickets",
    description: "List the signed-in user's own support tickets (summary only).",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 10 } },
      additionalProperties: false,
    },
  },
  {
    name: "get_my_ticket_detail",
    description: "Get one of the signed-in user's own support tickets with its user-visible messages.",
    parameters: {
      type: "object",
      properties: { ticketId: { type: "string" } },
      required: ["ticketId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_my_entitlements",
    description: "List the signed-in user's plan entitlements with plan, status and validity window (expiry).",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_usage",
    description: "Get the signed-in user's current-cycle traffic usage per entitlement and quota counters.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_plan_catalog",
    description: "List published plan offers with exact coin price and delivery terms. The only source for prices.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "prepare_ticket_preview",
    description: "Prepare a support ticket preview for user confirmation. This never creates the ticket.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...SUPPORT_CATEGORIES] },
        title: { type: "string", minLength: 6, maxLength: 100 },
        message: { type: "string", minLength: 6, maxLength: 1200 },
        platform: { type: "string", enum: [...SUPPORT_PLATFORMS] },
        urgency: { type: "string", enum: [...SUPPORT_URGENCIES] },
        relatedOrderId: { type: "string" },
        relatedOrderKind: { type: "string", enum: ["commerce", "recharge"] },
      },
      required: ["category", "title", "message"],
      additionalProperties: false,
    },
  },
]);

// Registry bound to one verified account. No tool accepts an account
// identifier; ownership is re-checked in every query predicate.
export function createAssistantToolRegistry({ db, accountId }) {
  const repo = new SupportTicketRepository(db);
  const tools = new Map();

  tools.set("faq_search", async (args) => {
    exactArgs(args, ["query"], ["query"]);
    if (typeof args.query !== "string"
        || [...args.query.trim()].length < 1
        || [...args.query.trim()].length > 100) {
      throw new AssistantToolError("invalid_tool_args");
    }
    const entries = searchAssistantFaq(args.query);
    return {
      entries,
      note: entries.length === 0
        ? "No reliable FAQ answer. Say so plainly; do not invent policy or prices."
        : "Answer only from these entries.",
    };
  });

  tools.set("get_my_orders", async (args) => {
    exactArgs(args, ["limit"], []);
    const limit = limitArg(args);
    const commerce = await db
      .prepare(
        `SELECT order_ref, amount_units, payment_status, created_at, updated_at
           FROM platform_coin_commerce_orders
          WHERE account_id = ?
          ORDER BY created_at DESC, order_ref DESC LIMIT ?`,
      )
      .bind(accountId, limit)
      .all();
    const recharge = await db
      .prepare(
        `SELECT payment_order_ref, expected_paid_coin_units, amount_minor,
                currency, status, created_at, updated_at
           FROM platform_payment_orders
          WHERE account_id = ?
          ORDER BY created_at DESC, payment_order_ref DESC LIMIT ?`,
      )
      .bind(accountId, limit)
      .all();
    return {
      commerceOrders: (commerce.results ?? []).map((row) => ({
        id: row.order_ref,
        kind: "commerce",
        amountUnits: num(row.amount_units),
        paymentStatus: row.payment_status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      rechargeOrders: (recharge.results ?? []).map((row) => ({
        id: row.payment_order_ref,
        kind: "recharge",
        expectedPaidCoinUnits: num(row.expected_paid_coin_units),
        amountMinor: num(row.amount_minor),
        currency: row.currency,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      note: "Statuses are exact stored values. Creation, payment and arrival are distinct; do not infer a state that is not shown. amountUnits and expectedPaidCoinUnits are coin units. amountMinor is minor currency units (divide by 100 for the major unit, e.g. 1000 minor = 10.00 CNY); never report amountMinor as the major amount.",
    };
  });

  tools.set("get_my_wallet", async (args) => {
    exactArgs(args, [], []);
    const wallet = await db
      .prepare(
        `SELECT wallet_ref, status, version, created_at, updated_at
           FROM platform_coin_wallets WHERE account_id = ?`,
      )
      .bind(accountId)
      .first();
    if (!wallet) return { wallet: null, balances: [] };
    const { results } = await db
      .prepare(
        `SELECT coin_type, SUM(available_units) AS available_units,
                SUM(held_units) AS held_units, SUM(pending_units) AS pending_units
           FROM platform_coin_lots WHERE wallet_ref = ?
          GROUP BY coin_type ORDER BY coin_type`,
      )
      .bind(wallet.wallet_ref)
      .all();
    return {
      wallet: { status: wallet.status, version: num(wallet.version) },
      balances: (results ?? []).map((row) => ({
        coinType: row.coin_type,
        availableUnits: num(row.available_units) ?? 0,
        heldUnits: num(row.held_units) ?? 0,
        pendingUnits: num(row.pending_units) ?? 0,
      })),
      note: "Balances are stored projections; do not compute settlement state.",
    };
  });

  tools.set("get_my_wallet_ledger", async (args) => {
    exactArgs(args, ["limit"], []);
    const limit = limitArg(args);
    const wallet = await db
      .prepare("SELECT wallet_ref FROM platform_coin_wallets WHERE account_id = ?")
      .bind(accountId)
      .first();
    if (!wallet) return { entries: [] };
    const { results } = await db
      .prepare(
        `SELECT ledger.entry_ref, ledger.operation, ledger.amount_units,
                ledger.order_ref, ledger.source_type,
                ledger.resulting_wallet_status, ledger.occurred_at, lot.coin_type
           FROM platform_coin_ledger_entries ledger
           JOIN platform_coin_lots lot ON lot.lot_ref = ledger.lot_ref
          WHERE ledger.wallet_ref = ?
          ORDER BY ledger.occurred_at DESC, ledger.entry_ref DESC LIMIT ?`,
      )
      .bind(wallet.wallet_ref, limit)
      .all();
    return {
      entries: (results ?? []).map((row) => ({
        entryRef: row.entry_ref,
        operation: row.operation,
        coinType: row.coin_type,
        amountUnits: num(row.amount_units),
        orderRef: row.order_ref,
        sourceType: row.source_type,
        resultingWalletStatus: row.resulting_wallet_status,
        occurredAt: row.occurred_at,
      })),
    };
  });

  tools.set("get_my_tickets", async (args) => {
    exactArgs(args, ["limit"], []);
    const limit = limitArg(args);
    const page = await repo.listUserTickets({
      accountId, status: null, category: null, q: null, cursor: null, limit,
    });
    const items = [];
    for (const row of page.items) {
      const ticket = projectTicketRow(row);
      const [firstMessageLength, messageCount] = await Promise.all([
        repo.firstUserVisibleMessageLength(ticket.id),
        repo.countMessages(ticket.id, "user_visible"),
      ]);
      const { safety: _safety, contactEmail: _email, ...summary } = summarizeTicket(
        ticket,
        { firstMessageLength, messageCount, forAdmin: false },
      );
      items.push(summary);
    }
    return { tickets: items };
  });

  tools.set("get_my_ticket_detail", async (args) => {
    exactArgs(args, ["ticketId"], ["ticketId"]);
    if (typeof args.ticketId !== "string" || !TICKET_ID_PATTERN.test(args.ticketId)) {
      throw new AssistantToolError("invalid_tool_args");
    }
    const ticket = await repo.findTicketById(args.ticketId);
    // Another account's ticket is indistinguishable from absent.
    if (!ticket || ticket.accountId !== accountId) {
      return { found: false };
    }
    const page = await repo.listMessages({
      ticketId: ticket.id, visibility: "user_visible", cursor: null, limit: 20,
    });
    const [firstMessageLength, messageCount] = await Promise.all([
      repo.firstUserVisibleMessageLength(ticket.id),
      repo.countMessages(ticket.id, "user_visible"),
    ]);
    const { safety: _safety, contactEmail: _email, ...summary } = summarizeTicket(
      ticket,
      { firstMessageLength, messageCount, forAdmin: false },
    );
    return {
      found: true,
      ticket: summary,
      messages: page.items.map((row) => {
        const message = projectMessageRow(row);
        return {
          authorRole: message.authorRole,
          body: redactSensitive(String(message.body ?? "")).slice(0, 500),
          createdAt: message.createdAt,
        };
      }),
    };
  });

  tools.set("get_my_entitlements", async (args) => {
    exactArgs(args, [], []);
    const { results } = await db
      .prepare(
        `SELECT plan, status, valid_from, valid_until,
                max_devices, traffic_limit_bytes
           FROM platform_entitlements
          WHERE account_id = ?
          ORDER BY valid_until DESC, id DESC
          LIMIT 20`,
      )
      .bind(accountId)
      .all();
    return {
      entitlements: (results ?? []).map((row) => ({
        plan: row.plan,
        status: row.status,
        validFrom: row.valid_from,
        validUntil: row.valid_until,
        maxDevices: num(row.max_devices),
        trafficLimitBytes: num(row.traffic_limit_bytes),
      })),
      note: "Statuses and validity are exact stored values. trafficLimitBytes is bytes; convert to GB (1 GB = 1000000000 bytes) when reporting. Do not infer remaining days beyond the dates shown.",
    };
  });

  tools.set("get_my_usage", async (args) => {
    exactArgs(args, [], []);
    // Same current-cycle aggregation as GET /v1/me/usage: rollups are
    // cumulative, subtract each row's cycle baseline; legacy rows
    // without a baseline are unknown and flagged, never reported as
    // current usage. Credential / channel refs never leave the Worker.
    const { results: rollupRows } = await db
      .prepare(
        `SELECT r.entitlement_id, r.upload_bytes, r.download_bytes,
                r.total_bytes, r.last_observed_at, r.cycle_started_at,
                r.cycle_baseline_upload_bytes, r.cycle_baseline_download_bytes,
                r.cycle_baseline_total_bytes,
                e.plan, e.valid_from, e.valid_until, e.traffic_limit_bytes
           FROM platform_usage_rollups r
           LEFT JOIN platform_entitlements e ON e.id = r.entitlement_id
          WHERE r.account_id = ?
          ORDER BY r.entitlement_id LIMIT 500`,
      )
      .bind(accountId)
      .all();
    const byEntitlement = new Map();
    const nowIso = new Date().toISOString();
    for (const r of rollupRows ?? []) {
      const cycle = displayCycleUsageFromRollup(r, {
        plan: r.plan, validFrom: r.valid_from, validUntil: r.valid_until,
      }, nowIso);
      const agg = byEntitlement.get(r.entitlement_id) ?? {
        plan: r.plan ?? null,
        validUntil: r.valid_until ?? null,
        trafficLimitBytes: num(r.traffic_limit_bytes),
        uploadBytes: 0, downloadBytes: 0, totalBytes: 0,
        lastObservedAt: null, cycleUnknown: false, legacyHistoryBytes: 0,
      };
      agg.uploadBytes += cycle.uploadBytes;
      agg.downloadBytes += cycle.downloadBytes;
      agg.totalBytes += cycle.totalBytes;
      agg.cycleUnknown ||= cycle.cycleUnknown;
      agg.legacyHistoryBytes += cycle.legacyHistoryBytes;
      if (!agg.lastObservedAt || r.last_observed_at > agg.lastObservedAt) {
        agg.lastObservedAt = r.last_observed_at;
      }
      byEntitlement.set(r.entitlement_id, agg);
    }
    return {
      usage: [...byEntitlement.values()].slice(0, 20),
      note: "Current-cycle usage in bytes; convert to GB (1 GB = 1000000000 bytes) when reporting. Remaining = trafficLimitBytes - totalBytes only when trafficLimitBytes is not null; never invent a limit. When cycleUnknown is true, part of the historical cumulative has no cycle baseline: current-cycle usage is unknown (totalBytes counts only rows with a baseline) and legacyHistoryBytes is abnormal historical cumulative pending cleanup; say the current usage cannot be determined for that part instead of reporting zero or the historical figure as current usage.",
    };
  });

  tools.set("get_plan_catalog", async (args) => {
    exactArgs(args, [], []);
    const { results } = await db
      .prepare(
        `SELECT offer_ref, category, title_zh, title_en, base_coin_units,
                reference_currency, reference_amount_minor, delivery_kind,
                duration_days, monthly_traffic_gb, traffic_gb, never_expires,
                discount_basis_points
           FROM platform_coin_commerce_offer_versions
          WHERE status = 'published'
            AND version = (SELECT MAX(version)
                             FROM platform_coin_commerce_offer_versions v2
                            WHERE v2.offer_ref = platform_coin_commerce_offer_versions.offer_ref
                              AND v2.status = 'published')
          ORDER BY offer_ref LIMIT 50`,
      )
      .bind()
      .all();
    return {
      offers: (results ?? []).map((row) => ({
        offerRef: row.offer_ref,
        category: row.category,
        titleZh: row.title_zh,
        titleEn: row.title_en,
        baseCoinUnits: num(row.base_coin_units),
        referencePrice: {
          currency: row.reference_currency,
          amountMinor: num(row.reference_amount_minor),
        },
        deliveryKind: row.delivery_kind,
        durationDays: num(row.duration_days),
        monthlyTrafficGb: num(row.monthly_traffic_gb),
        trafficGb: num(row.traffic_gb),
        neverExpires: row.never_expires === 1,
        discountBasisPoints: num(row.discount_basis_points),
      })),
      note: "Prices are exact published values: baseCoinUnits is Coins; referencePrice.amountMinor is minor currency units (divide by 100). Quote only these; never invent discounts or prices.",
    };
  });

  tools.set("prepare_ticket_preview", async (args) => {
    exactArgs(
      args,
      ["category", "title", "message", "platform", "urgency",
        "relatedOrderId", "relatedOrderKind"],
      ["category", "title", "message"],
    );
    if (!SUPPORT_CATEGORIES.includes(args.category)) {
      throw new AssistantToolError("invalid_tool_args");
    }
    let title;
    let message;
    let platform = null;
    let urgency = "general";
    try {
      title = validateTicketTitle(args.title);
      message = validateMessageText(args.message);
      if (args.platform !== undefined) platform = validateTicketPlatform(args.platform);
      if (args.urgency !== undefined) urgency = validateTicketUrgency(args.urgency);
    } catch {
      throw new AssistantToolError("invalid_tool_args");
    }
    if (!title || !message) throw new AssistantToolError("invalid_tool_args");
    let relatedOrder = null;
    if (args.relatedOrderId !== undefined || args.relatedOrderKind !== undefined) {
      let relatedOrderId;
      let relatedOrderKind;
      try {
        relatedOrderId = validateRelatedOrderId(args.relatedOrderId);
        relatedOrderKind = validateRelatedOrderKind(args.relatedOrderKind);
      } catch {
        throw new AssistantToolError("invalid_tool_args");
      }
      relatedOrder = await repo.findOwnedRelatedOrder({
        accountId, relatedOrderId, relatedOrderKind,
      });
      if (!relatedOrder) {
        return { preview: null, error: "related_order_not_found" };
      }
    }
    return {
      preview: {
        category: args.category,
        title,
        message: redactSensitive(message),
        platform,
        urgency,
        relatedOrderId: relatedOrder?.id ?? null,
        relatedOrderKind: relatedOrder?.kind ?? null,
      },
      requiresConfirmation: true,
      note: "Preview only. The ticket is created only after the user confirms in the UI.",
    };
  });

  return tools;
}

// Execute one registered tool with timeout + result-size limits.
// Unknown tools and invalid args are tool errors fed back to the
// model, never executed. Result text is scrubbed before provider use.
export async function executeAssistantTool(registry, name, args, options = {}) {
  const tool = registry.get(name);
  if (!tool) return { ok: false, error: "unknown_tool" };
  const timeoutMs = options.timeoutMs ?? ASSISTANT_LIMITS.toolTimeoutMs;
  let timer;
  try {
    const result = await Promise.race([
      tool(args ?? {}),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new AssistantToolError("tool_timeout")),
          timeoutMs,
        );
      }),
    ]);
    const serialized = redactSensitive(JSON.stringify(result));
    if (serialized.length > ASSISTANT_LIMITS.maxToolResultChars) {
      return {
        ok: true,
        result: JSON.parse(
          serialized.slice(0, ASSISTANT_LIMITS.maxToolResultChars),
        ),
        truncated: true,
      };
    }
    return { ok: true, result: JSON.parse(serialized) };
  } catch (error) {
    if (error instanceof AssistantToolError) {
      return { ok: false, error: error.code };
    }
    if (error instanceof SyntaxError) {
      // Truncation cut the JSON; return a bounded text form instead.
      return { ok: false, error: "tool_result_too_large" };
    }
    return { ok: false, error: "tool_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}
