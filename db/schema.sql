-- Enchiridion trade log — one row per position, updated across its lifecycle
-- (opened on deploy, filled in on close). Mirrors the fields already tracked
-- in state.js (trackPosition) and lessons.js (recordPerformance).

CREATE TABLE IF NOT EXISTS trades (
  position            TEXT PRIMARY KEY,        -- on-chain position address
  pool                TEXT NOT NULL,            -- pool address
  pool_name           TEXT,                     -- e.g. "Mustard-SOL"
  base_mint           TEXT,
  strategy             TEXT,                     -- "spot" | "curve" | "bid_ask"
  status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),

  -- ── Deploy-time (entry) ──────────────────────────────────────
  bin_lower            INTEGER,
  bin_upper            INTEGER,
  bin_step             INTEGER,
  active_bin_at_deploy INTEGER,
  amount_sol           NUMERIC(20, 9),
  amount_x             NUMERIC(20, 9),
  volatility            NUMERIC(10, 4),
  fee_tvl_ratio_entry   NUMERIC(10, 4),
  organic_score         NUMERIC(6, 2),
  initial_value_usd     NUMERIC(20, 6),
  entry_mcap            NUMERIC(20, 2),
  entry_tvl             NUMERIC(20, 2),
  entry_volume          NUMERIC(20, 2),
  entry_holders         INTEGER,
  deployed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- ── Close-time (exit) ────────────────────────────────────────
  final_value_usd        NUMERIC(20, 6),
  fees_earned_usd         NUMERIC(20, 6),
  pnl_usd                 NUMERIC(20, 6),
  pnl_pct                 NUMERIC(10, 4),
  minutes_held             INTEGER,
  minutes_in_range         INTEGER,
  range_efficiency          NUMERIC(6, 2),        -- minutes_in_range / minutes_held * 100
  close_reason              TEXT,                  -- "stop loss" | "take profit" | "PEAK_FLOOR" | etc.
  closed_at                 TIMESTAMPTZ,

  -- ── Freeform ─────────────────────────────────────────────────
  signal_snapshot            JSONB,                 -- raw screening signals at entry (heterogeneous, source varies)
  notes                      TEXT,

  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_trades_status ON trades (status);
CREATE INDEX IF NOT EXISTS idx_trades_pool ON trades (pool);
CREATE INDEX IF NOT EXISTS idx_trades_deployed_at ON trades (deployed_at);
CREATE INDEX IF NOT EXISTS idx_trades_closed_at ON trades (closed_at);

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_trades_updated_at ON trades;
CREATE TRIGGER trg_trades_updated_at
  BEFORE UPDATE ON trades
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
