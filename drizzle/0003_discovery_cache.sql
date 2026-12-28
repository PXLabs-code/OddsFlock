CREATE TABLE discovery_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  payload TEXT NOT NULL DEFAULT '',
  work TEXT NOT NULL DEFAULT '',
  retry_at INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL DEFAULT 0,
  lease INTEGER NOT NULL DEFAULT 0,
  owner TEXT NOT NULL DEFAULT '',
  failures INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  touched INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX discovery_cache_expiry ON discovery_cache(touched);
