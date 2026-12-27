-- Private local virtual accounts. Separate file, identity space, and
-- retention from public observations, agent registrations and subscriptions.
CREATE TABLE books (
  id TEXT PRIMARY KEY,
  viewer TEXT NOT NULL CHECK(viewer IN ('demo-a','demo-b')),
  version TEXT NOT NULL CHECK(version='public-print-v1'),
  source TEXT NOT NULL CHECK(length(source)=42 AND substr(source,1,2)='0x'
    AND substr(source,3) NOT GLOB '*[^0-9a-f]*'
    AND source <> '0x0000000000000000000000000000000000000000'),
  mode TEXT NOT NULL CHECK(mode IN ('forward','replay')),
  status TEXT NOT NULL CHECK(status IN ('active','complete','stopped','limited')),
  revision INTEGER NOT NULL CHECK(revision>=0),
  createdAt INTEGER NOT NULL CHECK(createdAt>0),
  updatedAt INTEGER NOT NULL CHECK(updatedAt>=createdAt),
  start INTEGER NOT NULL CHECK(start>0),
  end INTEGER,
  rules TEXT NOT NULL CHECK(json_valid(rules)),
  ledger TEXT NOT NULL CHECK(json_valid(ledger)),
  CHECK((mode='forward' AND end IS NULL AND start=createdAt) OR
        (mode='replay' AND end IS NOT NULL AND end=start+3600 AND end<createdAt)),
  CHECK(mode='replay' OR status<>'complete'),
  CHECK(json_type(ledger,'$.cursor')='integer' AND json_extract(ledger,'$.cursor')>=start),
  CHECK(json_type(ledger,'$.cashMicro')='integer' AND json_extract(ledger,'$.cashMicro')>=0)
) STRICT;
CREATE INDEX viewer_books ON books(viewer,createdAt DESC,id);

CREATE TRIGGER immutable_terms BEFORE UPDATE OF
  id,viewer,version,source,mode,createdAt,start,end,rules ON books BEGIN
  SELECT RAISE(ABORT,'fixed paper terms');
END;
CREATE TRIGGER advance_once BEFORE UPDATE ON books
WHEN OLD.status <> 'active' OR NEW.revision <> OLD.revision+1
 OR NEW.updatedAt < OLD.updatedAt
 OR json_extract(NEW.ledger,'$.cursor') < json_extract(OLD.ledger,'$.cursor')
BEGIN SELECT RAISE(ABORT,'stale paper update'); END;
CREATE TRIGGER freeze_first BEFORE DELETE ON books WHEN OLD.status='active'
BEGIN SELECT RAISE(ABORT,'stop paper simulation first'); END;

CREATE TABLE journal (
  book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK(seq>0),
  entry TEXT NOT NULL CHECK(json_valid(entry)),
  PRIMARY KEY(book,seq)
) STRICT;
CREATE TABLE checkpoints (
  book TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>0),
  point TEXT NOT NULL CHECK(json_valid(point)),
  PRIMARY KEY(book,revision)
) STRICT;

CREATE TABLE receipts (
  viewer TEXT NOT NULL CHECK(viewer IN ('demo-a','demo-b')),
  requestId TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  book TEXT REFERENCES books(id) ON DELETE SET NULL,
  PRIMARY KEY(viewer,requestId)
) STRICT;
CREATE INDEX book_receipts ON receipts(book);

PRAGMA application_id = 0x4f465050;
PRAGMA user_version = 1;
