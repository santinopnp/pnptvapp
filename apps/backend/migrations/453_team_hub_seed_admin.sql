-- Migration 453: Seed Santino as team admin
-- Santino (user_id 8599671840) gets admin role automatically

INSERT INTO team_members (user_id, role, assigned_by, notes)
VALUES ('8599671840', 'admin', '8599671840', 'Platform founder — auto-seeded')
ON CONFLICT (user_id) DO NOTHING;
