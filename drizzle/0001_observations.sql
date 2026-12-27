-- One immutable, public observation for all strike prices of the same instrument and cutoff.
-- This table stores no wallet session, request data, or signing material.
CREATE TABLE IF NOT EXISTS v3_observations (
  chain_id INTEGER NOT NULL CHECK(chain_id = 84538453),
  oracle TEXT NOT NULL,
  asset TEXT NOT NULL,
  closes_at INTEGER NOT NULL,
  observation TEXT NOT NULL CHECK(length(observation) BETWEEN 2 AND 1024),
  -- Initially empty while the service signs the persisted winner. Set once via a conditional write.
  proof TEXT CHECK(proof IS NULL OR (typeof(proof) = 'text' AND length(proof) = 386 AND substr(proof,1,2) = '0x')),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id,oracle,asset,closes_at)
) WITHOUT ROWID;
