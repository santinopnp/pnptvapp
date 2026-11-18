-- Migration 459: Per-item flag to surface creator media on /book/:handle
--
-- NULL (default) = inherit: show when is_premium = FALSE.
-- TRUE/FALSE     = creator explicitly opted in / out.

ALTER TABLE creator_media
  ADD COLUMN IF NOT EXISTS show_on_booking_page BOOLEAN;

CREATE INDEX IF NOT EXISTS idx_creator_media_booking_page
  ON creator_media (creator_id, sort_order)
  WHERE (show_on_booking_page = TRUE)
     OR (show_on_booking_page IS NULL AND is_premium = FALSE);
