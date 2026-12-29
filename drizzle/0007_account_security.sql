CREATE TABLE paper_passwords (
  owner TEXT PRIMARY KEY NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  salt TEXT NOT NULL,
  digest TEXT NOT NULL,
  iterations INTEGER NOT NULL CHECK(typeof(iterations) = 'integer' AND iterations > 0),
  changed INTEGER NOT NULL CHECK(typeof(changed) = 'integer')
);
--> statement-breakpoint
CREATE TABLE paper_password_grants (
  session_digest TEXT PRIMARY KEY NOT NULL REFERENCES paper_sessions(digest) ON DELETE CASCADE,
  owner TEXT NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  expires INTEGER NOT NULL CHECK(typeof(expires) = 'integer')
);
--> statement-breakpoint
CREATE TABLE paper_test_accounts (
  owner TEXT PRIMARY KEY NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  run TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(typeof(slot) = 'integer' AND slot BETWEEN 1 AND 100),
  created INTEGER NOT NULL CHECK(typeof(created) = 'integer'),
  expires INTEGER NOT NULL CHECK(typeof(expires) = 'integer'),
  UNIQUE(run,slot)
);
--> statement-breakpoint
CREATE TABLE paper_test_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL REFERENCES paper_test_accounts(owner) ON DELETE CASCADE,
  recorded INTEGER NOT NULL CHECK(typeof(recorded) = 'integer'),
  kind TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(typeof(payload) = 'text' AND length(payload) > 0 AND json_valid(payload))
);
--> statement-breakpoint
CREATE INDEX paper_test_events_owner ON paper_test_events(owner,id);
--> statement-breakpoint
CREATE INDEX paper_test_events_time ON paper_test_events(recorded);
