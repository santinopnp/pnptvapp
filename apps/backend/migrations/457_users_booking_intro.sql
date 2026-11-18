-- Migration 457: Add booking_intro column to users
-- Separate from users.bio: booking_intro is the "about this call" blurb shown
-- on /book/:handle, while bio is the generic profile bio shown on /c/:username.
-- Creators edit it from Creator Studio Settings.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS booking_intro TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_name = 'users' AND constraint_name = 'users_booking_intro_len'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_booking_intro_len
      CHECK (booking_intro IS NULL OR char_length(booking_intro) <= 280);
  END IF;
END $$;
