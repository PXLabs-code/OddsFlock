CREATE TABLE wallet_logins (
  challenge_digest TEXT PRIMARY KEY NOT NULL,
  session_digest TEXT UNIQUE,
  origin TEXT NOT NULL,
  address TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  nonce TEXT UNIQUE,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
);
--> statement-breakpoint
CREATE INDEX wallet_logins_expiry ON wallet_logins(expires_at);
--> statement-breakpoint
CREATE TABLE wallet_limits (
  bucket TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX wallet_limits_expiry ON wallet_limits(expires_at);
--> statement-breakpoint
CREATE TABLE wallet_saved_contracts (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  origin TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  contract TEXT NOT NULL,
  UNIQUE(origin, owner_address, chain_id, contract)
);
