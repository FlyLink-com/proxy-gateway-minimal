-- AI support assistant daily neuron budget (2026-12-14).
-- One row per UTC day: Workers AI neurons used/reserved by the
-- support assistant, self-capped below the 10,000 neurons/day free
-- allocation so no paid Workers AI call can occur. Stores only day
-- totals: no conversation content, no account ids. Applying this
-- file to production D1 is a separate gated step (bookmark first);
-- mounting the code alone creates nothing, and the assistant fails
-- closed (ticket fallback) while the table is absent.

CREATE TABLE IF NOT EXISTS platform_support_assistant_daily_usage (
  day TEXT PRIMARY KEY,
  used_neurons INTEGER NOT NULL DEFAULT 0 CHECK (used_neurons >= 0),
  reserved_neurons INTEGER NOT NULL DEFAULT 0
    CHECK (reserved_neurons >= 0),
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TEXT NOT NULL
);
