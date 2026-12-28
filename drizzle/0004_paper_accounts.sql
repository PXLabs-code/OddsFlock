CREATE TABLE paper_verification (
  owner TEXT PRIMARY KEY NOT NULL,
  email_tag TEXT NOT NULL,
  challenge TEXT NOT NULL,
  digest TEXT NOT NULL,
  sent INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  day INTEGER NOT NULL,
  sends INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE paper_accounts (
  owner TEXT PRIMARY KEY NOT NULL,
  email_tag TEXT NOT NULL,
  created INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  portfolio TEXT NOT NULL,
  batch_id TEXT NOT NULL DEFAULT '',
  due INTEGER NOT NULL DEFAULT 0,
  lease INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX paper_due ON paper_accounts(due,lease);
--> statement-breakpoint
CREATE TABLE paper_favorites (
  owner TEXT NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  target TEXT NOT NULL,
  profile TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (owner,target)
);
--> statement-breakpoint
CREATE TABLE paper_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  recorded INTEGER NOT NULL,
  entries TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX paper_timeline ON paper_history(owner,id);
