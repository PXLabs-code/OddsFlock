-- Optional local developer bios. Clearing the bio removes the values but
-- retains the edit counter so a stale page cannot recreate a removed bio.
CREATE TABLE publishers (
  viewer TEXT PRIMARY KEY CHECK(viewer IN ('demo-a','demo-b')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  updatedAt INTEGER NOT NULL CHECK(updatedAt>=0),
  alias TEXT,
  aliasKey TEXT UNIQUE,
  bio TEXT,
  CHECK((alias IS NULL AND aliasKey IS NULL AND bio IS NULL)
     OR (alias IS NOT NULL AND aliasKey IS NOT NULL AND bio IS NOT NULL
       AND length(alias) BETWEEN 2 AND 36 AND length(bio) BETWEEN 1 AND 200))
) STRICT;
CREATE TRIGGER publisher_owner BEFORE INSERT ON publishers
WHEN NOT EXISTS(SELECT 1 FROM agents WHERE creatorId=NEW.viewer)
BEGIN
  SELECT RAISE(ABORT,'publisher has no listings');
END;
CREATE TRIGGER publisher_update BEFORE UPDATE ON publishers
WHEN NEW.viewer<>OLD.viewer OR NEW.revision<>OLD.revision+1 OR NEW.updatedAt<OLD.updatedAt
BEGIN
  SELECT RAISE(ABORT,'invalid publisher revision');
END;

-- Local, free subscriptions to future release notes only. The two version
-- numbers are inclusive cursors, scoped to an exact subscription identity.
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  viewer TEXT NOT NULL CHECK(viewer IN ('demo-a','demo-b')),
  agentId TEXT NOT NULL,
  subscribedAt INTEGER NOT NULL CHECK(subscribedAt>=0),
  sinceVersion INTEGER NOT NULL CHECK(sinceVersion>=1),
  readThrough INTEGER NOT NULL CHECK(readThrough>=sinceVersion),
  FOREIGN KEY(agentId,sinceVersion) REFERENCES releases(agentId,version),
  FOREIGN KEY(agentId,readThrough) REFERENCES releases(agentId,version),
  UNIQUE(viewer,agentId)
) STRICT;
CREATE TRIGGER start_subscription BEFORE INSERT ON subscriptions
WHEN NEW.readThrough<>NEW.sinceVersion OR NOT EXISTS (
  SELECT 1 FROM agents a JOIN releases r ON a.id=r.agentId
  WHERE a.id=NEW.agentId AND a.archivedAt IS NULL AND a.creatorId<>NEW.viewer
    AND r.version=NEW.sinceVersion AND r.publishedAt<=NEW.subscribedAt
    AND r.version=(SELECT max(version) FROM releases WHERE agentId=NEW.agentId)
)
BEGIN
  SELECT RAISE(ABORT,'subscription not available');
END;
CREATE TRIGGER subscription_cursor BEFORE UPDATE ON subscriptions
WHEN NEW.id<>OLD.id OR NEW.viewer<>OLD.viewer OR NEW.agentId<>OLD.agentId
  OR NEW.subscribedAt<>OLD.subscribedAt OR NEW.sinceVersion<>OLD.sinceVersion
  OR NEW.readThrough<OLD.readThrough OR NOT EXISTS (
    SELECT 1 FROM releases WHERE agentId=NEW.agentId AND version=NEW.readThrough
  )
BEGIN
  SELECT RAISE(ABORT,'invalid subscription cursor');
END;
PRAGMA user_version=3;
