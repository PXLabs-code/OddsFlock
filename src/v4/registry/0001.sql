-- Isolated local directory of declared public Polymarket profiles.
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  creatorId TEXT NOT NULL CHECK(creatorId IN ('demo-a','demo-b')),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 2 AND 32),
  nameKey TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 180),
  polymarketAddress TEXT NOT NULL UNIQUE CHECK(
    length(polymarketAddress) = 42 AND substr(polymarketAddress,1,2) = '0x'
    AND substr(polymarketAddress,3) NOT GLOB '*[^0-9a-f]*'
    AND polymarketAddress <> '0x0000000000000000000000000000000000000000'
  ),
  createdAt INTEGER NOT NULL CHECK(createdAt >= 0),
  archivedAt INTEGER CHECK(archivedAt IS NULL OR archivedAt >= createdAt)
) STRICT;
CREATE INDEX creator_history ON agents(creatorId,createdAt);

-- An archived profile keeps its name, address and original identity forever.
CREATE TRIGGER keep_agent BEFORE DELETE ON agents BEGIN
  SELECT RAISE(ABORT,'permanent registration');
END;
CREATE TRIGGER fixed_profile BEFORE UPDATE OF
  id,creatorId,name,nameKey,description,polymarketAddress,createdAt ON agents BEGIN
  SELECT RAISE(ABORT,'permanent registration');
END;
CREATE TRIGGER archive_once BEFORE UPDATE OF archivedAt ON agents
WHEN OLD.archivedAt IS NOT NULL OR NEW.archivedAt IS NULL BEGIN
  SELECT RAISE(ABORT,'permanent archive');
END;

-- One person's current preference, with optional nonbinding USD interest.
-- A positive amount requires fresh acknowledgment when set or changed.
CREATE TABLE preferences (
  agentId TEXT NOT NULL REFERENCES agents(id),
  viewer TEXT NOT NULL CHECK(viewer IN ('demo-a','demo-b')),
  watching INTEGER NOT NULL CHECK(watching IN (0,1)),
  intentMicro INTEGER NOT NULL CHECK(intentMicro BETWEEN 0 AND 9007199254740991),
  acceptedAt INTEGER CHECK(acceptedAt IS NULL OR acceptedAt >= 0),
  PRIMARY KEY(agentId,viewer),
  CHECK(watching=1 OR intentMicro>0),
  CHECK((intentMicro>0) = (acceptedAt IS NOT NULL))
) STRICT;

CREATE TRIGGER external_viewer BEFORE INSERT ON preferences
WHEN EXISTS (SELECT 1 FROM agents WHERE id=NEW.agentId
  AND (creatorId=NEW.viewer OR archivedAt IS NOT NULL)) BEGIN
  SELECT RAISE(ABORT,'unavailable agent');
END;
CREATE TRIGGER fixed_viewer BEFORE UPDATE OF agentId,viewer ON preferences BEGIN
  SELECT RAISE(ABORT,'fixed viewer');
END;
CREATE TRIGGER keep_archived_closed BEFORE UPDATE ON preferences
WHEN (NEW.intentMicro>0 OR NEW.watching>OLD.watching)
AND EXISTS (SELECT 1 FROM agents WHERE id=NEW.agentId AND archivedAt IS NOT NULL) BEGIN
  SELECT RAISE(ABORT,'unavailable agent');
END;
CREATE TRIGGER clear_interest AFTER UPDATE OF archivedAt ON agents BEGIN
  DELETE FROM preferences WHERE agentId=NEW.id AND watching=0;
  UPDATE preferences SET intentMicro=0,acceptedAt=NULL WHERE agentId=NEW.id;
END;

-- The digest makes repeated submissions safe without retaining raw requests.
CREATE TABLE requests (
  viewer TEXT NOT NULL CHECK(viewer IN ('demo-a','demo-b')),
  requestId TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(viewer,requestId)
) STRICT;

PRAGMA application_id = 0x4f465247;
PRAGMA user_version = 1;
