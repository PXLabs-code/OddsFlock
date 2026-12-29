-- Offline public evidence database. Never run against the application store.
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
-- Operational deadlines shared by CLI invocations using this public archive.
-- This table is not evidence and is never consulted by offline replays.
CREATE TABLE IF NOT EXISTS public_read_deadlines (
  upstream TEXT PRIMARY KEY, retry_at INTEGER NOT NULL CHECK(retry_at>0)
) STRICT;
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('A','B','C','D','review')),
  upstream TEXT NOT NULL, request TEXT NOT NULL, captured INTEGER NOT NULL,
  status INTEGER NOT NULL, checksum TEXT NOT NULL, bytes BLOB NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS request_history ON artifacts(source,request,captured DESC);
CREATE TRIGGER IF NOT EXISTS immutable_update BEFORE UPDATE ON artifacts
BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TRIGGER IF NOT EXISTS immutable_delete BEFORE DELETE ON artifacts
BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TABLE IF NOT EXISTS page_receipts (
  stream TEXT NOT NULL, step TEXT NOT NULL, next TEXT, complete INTEGER NOT NULL,
  artifact TEXT NOT NULL REFERENCES artifacts(id), saved INTEGER NOT NULL,
  PRIMARY KEY(stream,step)
) STRICT;
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, lane TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL,
  ready INTEGER NOT NULL, lease_until INTEGER, lease TEXT, attempts INTEGER NOT NULL,
  checkpoint TEXT NOT NULL, failure TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ready_jobs ON jobs(state,ready,priority);
CREATE TABLE IF NOT EXISTS blocks (
  chain INTEGER NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL, parent TEXT NOT NULL,
  at INTEGER NOT NULL, canonical INTEGER NOT NULL, proof TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY(chain,height,hash)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS canonical_chain ON blocks(chain,height) WHERE canonical=1;
CREATE TABLE IF NOT EXISTS reorgs (
  id INTEGER PRIMARY KEY, chain INTEGER NOT NULL, height INTEGER NOT NULL, discovered INTEGER NOT NULL,
  prior TEXT NOT NULL,replacement TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS raw_chain_events (
  chain INTEGER NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL,
  tx TEXT NOT NULL, log_index INTEGER NOT NULL, sub_index INTEGER NOT NULL,
  payload TEXT NOT NULL, proof TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY(chain,hash,tx,log_index,sub_index),
  FOREIGN KEY(chain,height,hash) REFERENCES blocks(chain,height,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS assessments (
  id TEXT PRIMARY KEY, wallet TEXT NOT NULL, period TEXT NOT NULL, since INTEGER NOT NULL,
  cutoff INTEGER NOT NULL, height INTEGER NOT NULL, version TEXT NOT NULL, checked INTEGER NOT NULL,
  status TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL, revoked INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS results ON assessments(wallet,period,cutoff DESC);
CREATE TABLE IF NOT EXISTS reviews (
  assessment TEXT NOT NULL REFERENCES assessments(id), reason TEXT NOT NULL,
  PRIMARY KEY(assessment,reason)
) STRICT;
CREATE TABLE IF NOT EXISTS ledger_entries (
  assessment TEXT NOT NULL REFERENCES assessments(id), tx TEXT NOT NULL, ordinal INTEGER NOT NULL,
  height INTEGER NOT NULL, tx_index INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL,
  token TEXT, asset_deltas TEXT NOT NULL, evidence TEXT NOT NULL, metadata TEXT NOT NULL,
  PRIMARY KEY(assessment,tx,ordinal)
) STRICT;
CREATE INDEX IF NOT EXISTS chronological ON ledger_entries(assessment,height,tx_index,ordinal);
CREATE INDEX IF NOT EXISTS by_token ON ledger_entries(assessment,token,height);
CREATE TABLE IF NOT EXISTS checkpoints (
  wallet TEXT NOT NULL, height INTEGER NOT NULL, block_hash TEXT NOT NULL,
  version TEXT NOT NULL, assessment TEXT NOT NULL REFERENCES assessments(id),
  snapshot TEXT NOT NULL, PRIMARY KEY(wallet,height,block_hash,version,assessment)
) STRICT;
CREATE TABLE IF NOT EXISTS approvals (
  input_digest TEXT NOT NULL, purpose TEXT NOT NULL, proof TEXT NOT NULL REFERENCES artifacts(id),
  review TEXT NOT NULL REFERENCES artifacts(id), reviewed_at INTEGER NOT NULL,
  PRIMARY KEY(input_digest,purpose,proof,review)
) STRICT;
CREATE TABLE IF NOT EXISTS work_items (
  job TEXT PRIMARY KEY REFERENCES jobs(id), command TEXT NOT NULL,
  result TEXT, completed INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS inputs (
  assessment TEXT PRIMARY KEY REFERENCES assessments(id),
  digest TEXT NOT NULL, bundle TEXT NOT NULL
) STRICT;
-- Staging is local to this archive. It never opens or writes the app store.
CREATE TABLE IF NOT EXISTS staged (
  stream TEXT NOT NULL, generation INTEGER NOT NULL, cutoff INTEGER NOT NULL,
  expires INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, revoked INTEGER,
  PRIMARY KEY(stream,generation)
) STRICT;
CREATE TABLE IF NOT EXISTS constituents (
  assessment TEXT NOT NULL REFERENCES assessments(id), stream TEXT NOT NULL,
  generation INTEGER NOT NULL, PRIMARY KEY(assessment,stream,generation),
  FOREIGN KEY(stream,generation) REFERENCES staged(stream,generation)
) STRICT;
CREATE TABLE IF NOT EXISTS roster_sources (
  stream TEXT NOT NULL, generation INTEGER NOT NULL, page INTEGER NOT NULL,
  proof TEXT NOT NULL REFERENCES artifacts(id), PRIMARY KEY(stream,generation,page),
  FOREIGN KEY(stream,generation) REFERENCES staged(stream,generation)
) STRICT;
CREATE TRIGGER IF NOT EXISTS revoke_frames AFTER UPDATE OF revoked ON assessments
WHEN NEW.revoked IS NOT NULL
BEGIN
  UPDATE staged SET revoked=NEW.revoked WHERE (stream,generation) IN (
    SELECT stream,generation FROM constituents WHERE assessment=NEW.id
  ) AND revoked IS NULL;
END;
