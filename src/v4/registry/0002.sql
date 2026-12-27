-- Versioned local declarations. v1 is the original listing, with the
-- original timestamp and no inferred category or automation.
CREATE TABLE releases (
  agentId TEXT NOT NULL REFERENCES agents(id),
  version INTEGER NOT NULL CHECK(version >= 1),
  publishedAt INTEGER NOT NULL CHECK(publishedAt >= 0),
  category TEXT NOT NULL CHECK(category IN ('unspecified','sports','politics','crypto','events','other')),
  method TEXT NOT NULL CHECK(method IN ('undeclared','manual','assisted','automated')),
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 180),
  changes TEXT NOT NULL CHECK(
    (version=1 AND changes='') OR (version>1 AND length(changes) BETWEEN 1 AND 120)
  ),
  PRIMARY KEY(agentId,version)
) STRICT;
INSERT INTO releases
  SELECT id,1,createdAt,'unspecified','undeclared',description,'' FROM agents;

CREATE TRIGGER release_order BEFORE INSERT ON releases WHEN
  NOT EXISTS(SELECT 1 FROM agents WHERE id=NEW.agentId AND archivedAt IS NULL
    AND createdAt<=NEW.publishedAt)
  OR NEW.version<>coalesce((SELECT max(version) FROM releases WHERE agentId=NEW.agentId),0)+1
  OR NEW.publishedAt<(SELECT publishedAt FROM releases WHERE agentId=NEW.agentId AND version=NEW.version-1)
BEGIN
  SELECT RAISE(ABORT,'invalid release sequence');
END;
CREATE TRIGGER initial_release AFTER INSERT ON agents BEGIN
  INSERT INTO releases VALUES(NEW.id,1,NEW.createdAt,'unspecified','undeclared',NEW.description,'');
END;
CREATE TRIGGER immutable_release BEFORE UPDATE ON releases BEGIN
  SELECT RAISE(ABORT,'permanent release');
END;
CREATE TRIGGER keep_release BEFORE DELETE ON releases BEGIN
  SELECT RAISE(ABORT,'permanent release');
END;
CREATE TRIGGER archive_after_release BEFORE UPDATE OF archivedAt ON agents
WHEN NEW.archivedAt<(SELECT publishedAt FROM releases WHERE agentId=NEW.id ORDER BY version DESC LIMIT 1)
BEGIN
  SELECT RAISE(ABORT,'archive before release');
END;

-- A question is scoped to an exact release. It cannot be reassigned if the
-- author publishes again. Only the two local demo roles can participate.
CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  agentId TEXT NOT NULL,
  version INTEGER NOT NULL,
  topic TEXT NOT NULL CHECK(topic IN ('control','operation','attribution','affiliation')),
  reporter TEXT NOT NULL CHECK(reporter IN ('demo-a','demo-b')),
  FOREIGN KEY(agentId,version) REFERENCES releases(agentId,version),
  UNIQUE(agentId,version,topic,reporter)
) STRICT;
CREATE TRIGGER external_question BEFORE INSERT ON reviews
WHEN NOT EXISTS (SELECT 1 FROM agents WHERE id=NEW.agentId AND creatorId<>NEW.reporter)
BEGIN
  SELECT RAISE(ABORT,'cannot question oneself');
END;
CREATE TRIGGER immutable_review BEFORE UPDATE ON reviews BEGIN
  SELECT RAISE(ABORT,'fixed question');
END;
CREATE TRIGGER keep_review BEFORE DELETE ON reviews BEGIN
  SELECT RAISE(ABORT,'fixed question');
END;

CREATE TABLE review_events (
  caseId TEXT NOT NULL REFERENCES reviews(id),
  seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND 4),
  at INTEGER NOT NULL CHECK(at>=0),
  actor TEXT NOT NULL CHECK(actor IN ('reporter','publisher')),
  action TEXT NOT NULL CHECK(action IN ('open','answer','withdraw','refer')),
  reason TEXT,
  PRIMARY KEY(caseId,seq),
  UNIQUE(caseId,action),
  CHECK((seq=1)=(action='open')),
  CHECK((action='answer' AND actor='publisher' AND reason IS NOT NULL
           AND reason IN ('contested','needs_context','updated_statement'))
     OR (action='open' AND actor='reporter' AND reason IS NOT NULL)
     OR (action='withdraw' AND actor='reporter' AND reason IS NULL)
     OR (action='refer' AND reason IS NULL))
) STRICT;
CREATE TRIGGER event_order BEFORE INSERT ON review_events WHEN
  NEW.seq<>coalesce((SELECT max(seq) FROM review_events WHERE caseId=NEW.caseId),0)+1
  OR NEW.at<(SELECT at FROM review_events WHERE caseId=NEW.caseId AND seq=NEW.seq-1)
  OR EXISTS (SELECT 1 FROM review_events WHERE caseId=NEW.caseId AND action='withdraw')
  OR NOT EXISTS (
    SELECT 1 FROM reviews q JOIN releases r ON q.agentId=r.agentId AND q.version=r.version
    WHERE q.id=NEW.caseId AND r.publishedAt<=NEW.at AND (
      NEW.action<>'open'
      OR (q.topic='control' AND NEW.reason IN ('controller_conflict','profile_mismatch'))
      OR (q.topic='operation' AND NEW.reason IN ('manual_overlap','missing_run_log'))
      OR (q.topic='attribution' AND NEW.reason IN ('prior_history','mixed_versions'))
      OR (q.topic='affiliation' AND NEW.reason IN ('missing_disclosure','shared_operator'))
    )
  )
BEGIN
  SELECT RAISE(ABORT,'invalid review sequence');
END;
CREATE TRIGGER immutable_event BEFORE UPDATE ON review_events BEGIN
  SELECT RAISE(ABORT,'permanent review event');
END;
CREATE TRIGGER keep_event BEFORE DELETE ON review_events BEGIN
  SELECT RAISE(ABORT,'permanent review event');
END;

-- No positive verdict exists in this prototype. Withdrawing a report after
-- referral does not count as an independent decision.
CREATE VIEW review_totals AS
  SELECT agentId,sum(n) AS events,sum(referred OR NOT withdrawn) AS outstanding FROM (
    SELECT q.agentId,q.id,count(*) AS n,max(e.action='refer') AS referred,
           max(e.action='withdraw') AS withdrawn
    FROM reviews q JOIN review_events e ON e.caseId=q.id GROUP BY q.id
  ) GROUP BY agentId;
PRAGMA user_version=2;
