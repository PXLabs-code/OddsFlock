-- Public projections only. No registered names, viewer IDs, sessions,
-- intentions, trading credentials, order IDs or unfiltered API responses.
CREATE TABLE members (
  address TEXT PRIMARY KEY,
  initialOrder INTEGER UNIQUE NOT NULL CHECK(initialOrder BETWEEN 1 AND 500)
) STRICT;

CREATE TABLE rounds (
  seq INTEGER PRIMARY KEY CHECK(seq>=0),
  started INTEGER NOT NULL CHECK(started>0),
  finished INTEGER NOT NULL CHECK(finished>=started),
  returned INTEGER CHECK(returned BETWEEN 0 AND 1000),
  requests INTEGER NOT NULL CHECK(requests>=0),
  positionReads INTEGER NOT NULL CHECK(positionReads>=0),
  failures INTEGER NOT NULL CHECK(failures>=0),
  throttled INTEGER NOT NULL CHECK(throttled>=0),
  peak INTEGER NOT NULL CHECK(peak>=0),
  decodedBytes INTEGER NOT NULL CHECK(decodedBytes>=0)
) STRICT;

-- Directory slots are UTC hours, study slots are sequential round ids.
-- For the study every original member has a row even when absent or offline.
CREATE TABLE observations (
  source TEXT NOT NULL CHECK(source IN ('directory','cohort')),
  slot INTEGER NOT NULL CHECK(slot>=0),
  address TEXT NOT NULL CHECK(length(address)=42 AND substr(address,1,2)='0x' AND substr(address,3) NOT GLOB '*[^a-f0-9]*'),
  period TEXT NOT NULL CHECK(period IN ('day','week','month','all')),
  asOf INTEGER NOT NULL CHECK(asOf>0),
  fetchedAt INTEGER CHECK(fetchedAt>0),
  standing TEXT NOT NULL CHECK(standing IN ('found','unranked','not_seen','unavailable')),
  pnlMicro INTEGER,
  platformRank INTEGER CHECK(platformRank>0),
  state TEXT NOT NULL CHECK(state IN ('ok','empty','unknown_cost','cost_gap','invalid','read_failed','page_limit','not_sampled')),
  roiBps INTEGER,
  checked INTEGER CHECK(checked>=0),
  missingCost INTEGER CHECK(missingCost BETWEEN 0 AND checked),
  realizedMicro INTEGER,
  costMicro INTEGER,
  winRateBps INTEGER CHECK(winRateBps BETWEEN 0 AND 10000),
  formula TEXT NOT NULL DEFAULT 'closed-v1',
  PRIMARY KEY(source,slot,address,period),
  CHECK((standing='found')=(pnlMicro IS NOT NULL)),
  CHECK((state='ok')=(roiBps IS NOT NULL)),
  CHECK(state!='ok' OR (costMicro IS NOT NULL AND costMicro>0 AND realizedMicro IS NOT NULL AND checked IS NOT NULL AND checked>0 AND missingCost=0)),
  CHECK(source!='cohort' OR period='week')
) STRICT;
CREATE INDEX history ON observations(address,period,asOf DESC);
CREATE INDEX directory_age ON observations(slot) WHERE source='directory';
PRAGMA application_id = 0x4f464556;
PRAGMA user_version = 1;
