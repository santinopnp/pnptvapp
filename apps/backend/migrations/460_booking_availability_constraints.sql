-- Migration 460: Add missing unique constraint for holdSlot ON CONFLICT clause
-- Without this constraint, every holdSlot call crashes with a Postgres error

ALTER TABLE pnp_availability
  ADD CONSTRAINT uq_pnp_availability_model_slot UNIQUE (model_id, available_from);

-- Add idempotency constraint for booking notifications
ALTER TABLE booking_notifications
  ADD CONSTRAINT uq_booking_notif_slot UNIQUE (booking_id, type, recipient_type);
