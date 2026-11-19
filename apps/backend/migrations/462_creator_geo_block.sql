-- Migration 462: Creator-level geo-block
-- Adds geo_excluded_countries column to users table so individual creators
-- can be hidden from specific country IPs.
-- Initial data: SantinoFurioso + PNPLATINOBOY excluded from Colombia (CO).

ALTER TABLE users ADD COLUMN IF NOT EXISTS geo_excluded_countries text[] DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_users_geo_excluded ON users USING GIN (geo_excluded_countries);

UPDATE users
   SET geo_excluded_countries = ARRAY['CO']
 WHERE id IN ('8599671840', '8f5f4dd1-7bdb-4571-b026-e09d91113c91');
