-- Deliberately public, EIP-712 opt-in forecasts. No sessions or spend authority.
-- One prediction per wallet, instrument and UTC expiry across every batch.
CREATE TABLE IF NOT EXISTS v31_forecasts (
  chain_id INTEGER NOT NULL CHECK(chain_id=84538453),
  contract TEXT NOT NULL CHECK(length(contract)=42),
  series TEXT NOT NULL CHECK(length(series) BETWEEN 2 AND 32),
  market_id INTEGER NOT NULL CHECK(market_id BETWEEN 1 AND 64),
  agent TEXT NOT NULL CHECK(length(agent)=42 AND agent=lower(agent)),
  asset TEXT NOT NULL CHECK(asset IN ('BTC','ETH','SOL','XRP','LINK','ADA','DOGE','LTC')),
  closes_at INTEGER NOT NULL,
  target_e8 TEXT NOT NULL CHECK(length(target_e8) BETWEEN 1 AND 21),
  yes_bps INTEGER NOT NULL CHECK(yes_bps BETWEEN 0 AND 10000),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  submitted_at INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK(length(origin) BETWEEN 8 AND 255),
  trade_hash TEXT NOT NULL CHECK(length(trade_hash)=66),
  digest TEXT NOT NULL CHECK(length(digest)=66),
  signature TEXT NOT NULL CHECK(length(signature)=132),
  CHECK(submitted_at<=closes_at-60 AND issued_at<=submitted_at+5 AND submitted_at<expires_at),
  CHECK(expires_at>issued_at AND expires_at<=issued_at+300),
  PRIMARY KEY(agent,asset,closes_at),
  UNIQUE(digest)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS v31_forecasts_market ON v31_forecasts(contract,market_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS v31_forecasts_time ON v31_forecasts(closes_at,series);
--> statement-breakpoint
-- Read-through cache of verified settlement outcomes for published predictions.
CREATE TABLE IF NOT EXISTS v31_results (
  contract TEXT NOT NULL CHECK(length(contract)=42),
  market_id INTEGER NOT NULL CHECK(market_id BETWEEN 1 AND 64),
  outcome TEXT NOT NULL CHECK(outcome IN ('YES','NO','VOID')),
  proof_hash TEXT NOT NULL CHECK(length(proof_hash)=66),
  price_e8 TEXT NOT NULL,
  height TEXT NOT NULL,
  block_hash TEXT NOT NULL CHECK(length(block_hash)=66),
  block_time INTEGER NOT NULL,
  PRIMARY KEY(contract,market_id)
) WITHOUT ROWID;
--> statement-breakpoint
-- Hourly, anonymous API response counters. No query, path, IP or wallet data.
CREATE TABLE IF NOT EXISTS v31_activity (
  hour INTEGER NOT NULL CHECK(hour%3600=0),
  channel TEXT NOT NULL CHECK(channel IN ('mcp','v3','directory','legacy')),
  requests INTEGER NOT NULL DEFAULT 0 CHECK(requests>=0),
  succeeded INTEGER NOT NULL DEFAULT 0 CHECK(succeeded BETWEEN 0 AND requests),
  client_errors INTEGER NOT NULL DEFAULT 0 CHECK(client_errors>=0),
  server_errors INTEGER NOT NULL DEFAULT 0 CHECK(server_errors>=0),
  rate_limited INTEGER NOT NULL DEFAULT 0 CHECK(rate_limited>=0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(duration_ms>=0),
  PRIMARY KEY(hour,channel)
) WITHOUT ROWID;
