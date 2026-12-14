// AI support assistant deterministic intent routing (2026-12-14).
//
// Workers AI tool calling is offered to the model, but account
// answers must never depend on the model choosing to call a tool:
// before the first model round the server classifies the last user
// message and pre-fetches the matching read-only, account-scoped
// tools, feeding the exact stored data to the model. The model
// then only phrases an answer from that data (and may still call
// tools itself for follow-ups). This keeps order/wallet/ticket
// answers grounded even if a model round emits no tool call.

const TICKET_ID_PATTERN = /supt_[a-z0-9]+_[a-z0-9]{6}/u;

const ORDER_WORDS = [
  "订单", "购买记录", "付款记录", "支付记录", "充值记录", "到账",
  "order", "orders", "payment status",
];
const LEDGER_WORDS = [
  "账变", "明细", "流水", "消费记录", "ledger", "transactions",
];
const WALLET_WORDS = [
  "余额", "钱包", "金币", "币还", "balance", "wallet", "coins",
];
const TICKET_WORDS = [
  "工单", "客服回复", "ticket", "tickets",
];
const TICKET_CREATE_WORDS = [
  "建工单", "创建工单", "提交工单", "开工单", "转人工", "人工客服",
  "找客服", "create a ticket", "open a ticket", "human agent",
];
const ENTITLEMENT_WORDS = [
  "到期", "权益", "我的套餐", "套餐什么时候", "还剩多少天", "有效期",
  "entitlement", "expiry", "expire", "my plan",
];
const USAGE_WORDS = [
  "流量", "用量", "用了多少", "剩余流量", "usage", "traffic used",
];
const CATALOG_WORDS = [
  "价格", "多少钱", "套餐目录", "有哪些套餐", "月卡", "年卡",
  "price", "pricing", "how much", "plans available",
];
const FAQ_WORDS = [
  "下载", "安装", "导入", "连接失败", "连不上", "泄露", "重置",
  "续费", "购买", "套餐", "怎么", "如何", "download", "install",
  "import", "connect", "leaked", "reset", "renew", "buy", "how",
];

function hasAny(text, words) {
  return words.some((word) => text.includes(word));
}

// Last user text -> ordered prefetch plan [{name, args}], at most
// 3 tools. Ticket creation preview is only pre-fetched when the
// user explicitly asks AND gives a usable description; otherwise
// the model asks for details and may call prepare_ticket_preview
// itself. Preview never creates a ticket (user confirms in UI).
export function planAssistantPrefetch(messages) {
  const last = [...(messages ?? [])].reverse()
    .find((message) => message.role === "user");
  const text = String(last?.text ?? "").trim();
  const lower = text.toLowerCase();
  if (!text) return [];

  const plan = [];
  const ticketId = TICKET_ID_PATTERN.exec(lower)?.[0];
  const wantsTicketCreate = hasAny(lower, TICKET_CREATE_WORDS);

  if (ticketId) {
    plan.push({ name: "get_my_ticket_detail", args: { ticketId } });
  } else if (hasAny(lower, TICKET_WORDS) && !wantsTicketCreate) {
    plan.push({ name: "get_my_tickets", args: { limit: 5 } });
  }
  if (hasAny(lower, ORDER_WORDS)) {
    plan.push({ name: "get_my_orders", args: { limit: 5 } });
  }
  if (hasAny(lower, LEDGER_WORDS)) {
    plan.push({ name: "get_my_wallet_ledger", args: { limit: 5 } });
  } else if (hasAny(lower, WALLET_WORDS)) {
    plan.push({ name: "get_my_wallet", args: {} });
  }

  if (wantsTicketCreate && [...text].length >= 12) {
    const description = text
      .replace(/^(请|麻烦)?(帮我)?(建|创建|提交|开)(一个)?工单[:：,，]?\s*/u, "")
      .trim();
    const message = [...description].length >= 6 ? description : text;
    plan.push({
      name: "prepare_ticket_preview",
      args: {
        category: hasAny(lower, ["连接", "连不上", "导入", "客户端", "connect", "import"])
          ? "client_import"
          : hasAny(lower, ["账号", "密码", "登录", "安全", "account", "login"])
            ? "account_security"
            : hasAny(lower, ["订阅", "套餐", "续费", "订单", "付款", "充值"])
              ? "subscription"
              : "other",
        title: [...message].slice(0, 60).join(""),
        message: [...message].slice(0, 1200).join(""),
      },
    });
  }

  if (hasAny(lower, ENTITLEMENT_WORDS)) {
    plan.push({ name: "get_my_entitlements", args: {} });
  }
  if (hasAny(lower, USAGE_WORDS)) {
    plan.push({ name: "get_my_usage", args: {} });
  }
  if (hasAny(lower, CATALOG_WORDS)) {
    plan.push({ name: "get_plan_catalog", args: {} });
  }

  if (plan.length === 0 && hasAny(lower, FAQ_WORDS)) {
    plan.push({
      name: "faq_search",
      args: { query: [...text].slice(0, 100).join("") },
    });
  }
  return plan.slice(0, 3);
}
