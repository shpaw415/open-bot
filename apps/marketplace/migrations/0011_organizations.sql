CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE organization_admins (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES market_users(id),
  PRIMARY KEY (organization_id,user_id)
);
CREATE INDEX organizations_by_admin ON organization_admins(user_id);
CREATE TABLE organization_instances (
  key_id TEXT PRIMARY KEY REFERENCES api_keys(id),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  UNIQUE (organization_id,name)
);
CREATE TABLE organization_allocations (
  key_id TEXT NOT NULL REFERENCES organization_instances(key_id) ON DELETE CASCADE ON UPDATE CASCADE,
  plugin_id TEXT NOT NULL,
  seats INTEGER NOT NULL CHECK(seats > 0),
  PRIMARY KEY (key_id,plugin_id)
);
ALTER TABLE purchases ADD COLUMN organization_id TEXT REFERENCES organizations(id);
ALTER TABLE purchases ADD COLUMN organization_model TEXT;
ALTER TABLE purchases ADD COLUMN seats INTEGER;
CREATE INDEX organization_purchases ON purchases(organization_id,plugin_id,status);

CREATE VIEW organization_capacity AS
SELECT organization_id, plugin_id,
  CASE WHEN MAX(organization_model='unlimited') THEN NULL ELSE SUM(seats) END AS capacity
FROM purchases WHERE organization_id IS NOT NULL AND status='paid' AND is_gift=0
GROUP BY organization_id,plugin_id;

CREATE VIEW organization_usage AS
SELECT i.organization_id,a.plugin_id,a.key_id,a.seats FROM organization_allocations a
JOIN organization_instances i USING(key_id) JOIN api_keys k ON k.id=i.key_id WHERE k.revoked_at IS NULL;
