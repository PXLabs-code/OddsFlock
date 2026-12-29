-- Public projections only. No account keys, raw evidence or mutable user data.
CREATE TABLE pnl_publications (
  stream TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  cutoff INTEGER NOT NULL CHECK(cutoff <= generation),
  expires INTEGER NOT NULL CHECK(expires > generation),
  digest TEXT NOT NULL CHECK(length(digest) = 64),
  payload TEXT NOT NULL CHECK(length(payload) <= 1000000),
  revoked INTEGER,
  PRIMARY KEY (stream, generation)
);
--> statement-breakpoint
CREATE INDEX pnl_publication_expiry ON pnl_publications(expires);
--> statement-breakpoint
CREATE INDEX pnl_publication_cutoff ON pnl_publications(stream, cutoff);
