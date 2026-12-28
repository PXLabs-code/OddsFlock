CREATE UNIQUE INDEX paper_account_email ON paper_accounts(email_tag);
--> statement-breakpoint
CREATE TABLE paper_sessions (
  digest TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL REFERENCES paper_accounts(owner) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  label TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX paper_session_expiry ON paper_sessions(expires);
--> statement-breakpoint
CREATE TABLE paper_mail_limits (
  bucket TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX paper_mail_expiry ON paper_mail_limits(expires);
