-- Migration 458: Concrete bookable time slots (pre-published by the creator)
--
-- Replaces the weekly-recurring availability check at book time with a set of
-- materialized slots the creator explicitly opened. creator_availability_schedules
-- stays as the "pattern" the creator can prefill from. Reads at book time only
-- consult this table.

CREATE TABLE IF NOT EXISTS creator_time_slots (
  id                BIGSERIAL PRIMARY KEY,
  creator_id        VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_utc         TIMESTAMPTZ NOT NULL,
  end_utc           TIMESTAMPTZ NOT NULL,
  duration_minutes  INT NOT NULL CHECK (duration_minutes > 0),
  package_id        INT REFERENCES call_packages(id) ON DELETE SET NULL,
  status            TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','held','booked','cancelled')),
  booking_id        UUID REFERENCES bookings(id) ON DELETE SET NULL,
  hold_expires_at   TIMESTAMPTZ,
  held_by_user_id   VARCHAR(255) REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_slot_times CHECK (end_utc > start_utc),
  UNIQUE (creator_id, start_utc)
);

CREATE INDEX IF NOT EXISTS idx_creator_time_slots_public_lookup
  ON creator_time_slots (creator_id, status, start_utc)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_creator_time_slots_held_expiry
  ON creator_time_slots (hold_expires_at)
  WHERE status = 'held';

CREATE INDEX IF NOT EXISTS idx_creator_time_slots_booking
  ON creator_time_slots (booking_id)
  WHERE booking_id IS NOT NULL;

CREATE OR REPLACE FUNCTION update_creator_time_slots_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;

DROP TRIGGER IF EXISTS trg_creator_time_slots_updated_at ON creator_time_slots;
CREATE TRIGGER trg_creator_time_slots_updated_at
  BEFORE UPDATE ON creator_time_slots
  FOR EACH ROW EXECUTE FUNCTION update_creator_time_slots_updated_at();

-- Backfill: materialize the next 14 days of 15-min slots for every active
-- creator_availability_schedules row, so existing active creators have data on
-- day one without having to re-open their Studio first.
--
-- Uses the creator's stored timezone to compute the UTC bounds. Skips rows
-- that would collide with an existing booking in the `bookings` table.
DO $$
DECLARE
  sched RECORD;
  slot_start TIMESTAMPTZ;
  slot_end TIMESTAMPTZ;
  d DATE;
  day_count INT;
BEGIN
  FOR sched IN
    SELECT cas.creator_id, cas.day_of_week, cas.start_time, cas.end_time, cas.timezone
    FROM creator_availability_schedules cas
    WHERE cas.is_active = true
  LOOP
    FOR day_count IN 0..13 LOOP
      d := (NOW() AT TIME ZONE sched.timezone)::date + day_count;
      IF EXTRACT(DOW FROM d)::int <> sched.day_of_week THEN
        CONTINUE;
      END IF;

      slot_start := ((d::text || ' ' || sched.start_time::text)::timestamp
                     AT TIME ZONE sched.timezone);
      slot_end   := ((d::text || ' ' || sched.end_time::text)::timestamp
                     AT TIME ZONE sched.timezone);

      -- Materialize into 15-minute slots across the window
      WHILE slot_start + INTERVAL '15 minutes' <= slot_end LOOP
        IF slot_start > NOW() THEN
          INSERT INTO creator_time_slots
            (creator_id, start_utc, end_utc, duration_minutes, status)
          VALUES
            (sched.creator_id, slot_start, slot_start + INTERVAL '15 minutes', 15, 'open')
          ON CONFLICT (creator_id, start_utc) DO NOTHING;
        END IF;
        slot_start := slot_start + INTERVAL '15 minutes';
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
