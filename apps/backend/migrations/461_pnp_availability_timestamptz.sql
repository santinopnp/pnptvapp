-- Migration 461: Convert pnp_availability timestamps to timestamptz
-- The Docker container runs UTC so existing values are preserved on cast.
-- This eliminates local-time slot generation drift between services.

ALTER TABLE pnp_availability
  ALTER COLUMN available_from TYPE timestamptz USING available_from AT TIME ZONE 'UTC',
  ALTER COLUMN available_to   TYPE timestamptz USING available_to   AT TIME ZONE 'UTC';

-- Also convert pnp_bookings booking_time if it exists as timestamp without tz
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name='pnp_bookings' AND column_name='booking_time'
       AND data_type='timestamp without time zone'
  ) THEN
    ALTER TABLE pnp_bookings
      ALTER COLUMN booking_time TYPE timestamptz USING booking_time AT TIME ZONE 'UTC';
  END IF;
END$$;
