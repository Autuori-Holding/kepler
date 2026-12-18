-- Seeding used to create the full agent roster for every organization row, including the
-- "Default Organization" from migration 0003 that no user belongs to. Agents belong to a tenant
-- someone can sign in to; drop rows that no membership can ever reach.
DELETE FROM agent_registrations a
WHERE NOT EXISTS (
    SELECT 1 FROM memberships m WHERE m.organization_id = a.organization_id
);
