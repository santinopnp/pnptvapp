-- Migration 439: reposts_count trigger
-- Maintains social_posts.reposts_count automatically via DB trigger,
-- replacing manual UPDATE statements in application code (toggleRepost,
-- createQuotePost, deletePost, and the createPost repost path).
--
-- Pure repost:  repost_of_id IS NOT NULL AND (content IS NULL OR content = '') AND quoted_post_id IS NULL
-- Quote post:   quoted_post_id IS NOT NULL
--
-- Events handled:
--   INSERT of a non-deleted pure repost     → +1 on repost_of_id
--   INSERT of a non-deleted quote post      → +1 on quoted_post_id
--   UPDATE is_deleted false→true pure repost → -1 on repost_of_id
--   UPDATE is_deleted false→true quote post  → -1 on quoted_post_id
--   UPDATE is_deleted true→false pure repost → +1 on repost_of_id
--   UPDATE is_deleted true→false quote post  → +1 on quoted_post_id
--
-- All deltas are applied with GREATEST(0, reposts_count + delta) to
-- prevent negative counts.

-- ── Up ────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION fn_reposts_count()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_delta     INT;
  v_target_id BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Only act on non-deleted rows that are pure reposts or quote posts
    IF NEW.is_deleted = true THEN
      RETURN NEW;
    END IF;

    IF NEW.repost_of_id IS NOT NULL
       AND (NEW.content IS NULL OR NEW.content = '')
       AND NEW.quoted_post_id IS NULL
    THEN
      -- Pure repost
      UPDATE social_posts
         SET reposts_count = GREATEST(0, reposts_count + 1)
       WHERE id = NEW.repost_of_id;
    ELSIF NEW.quoted_post_id IS NOT NULL THEN
      -- Quote post
      UPDATE social_posts
         SET reposts_count = GREATEST(0, reposts_count + 1)
       WHERE id = NEW.quoted_post_id;
    END IF;

    RETURN NEW;

  ELSIF TG_OP = 'UPDATE' THEN
    -- Only react when is_deleted actually changed
    IF OLD.is_deleted = NEW.is_deleted THEN
      RETURN NEW;
    END IF;

    -- Determine direction: soft-delete → -1, un-delete → +1
    v_delta := CASE WHEN NEW.is_deleted THEN -1 ELSE 1 END;

    IF NEW.repost_of_id IS NOT NULL
       AND (NEW.content IS NULL OR NEW.content = '')
       AND NEW.quoted_post_id IS NULL
    THEN
      -- Pure repost
      UPDATE social_posts
         SET reposts_count = GREATEST(0, reposts_count + v_delta)
       WHERE id = NEW.repost_of_id;
    ELSIF NEW.quoted_post_id IS NOT NULL THEN
      -- Quote post
      UPDATE social_posts
         SET reposts_count = GREATEST(0, reposts_count + v_delta)
       WHERE id = NEW.quoted_post_id;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reposts_count ON social_posts;

CREATE TRIGGER trg_reposts_count
AFTER INSERT OR UPDATE OF is_deleted
ON social_posts
FOR EACH ROW
EXECUTE FUNCTION fn_reposts_count();

-- ── Down ──────────────────────────────────────────────────────────────────────
-- DROP TRIGGER IF EXISTS trg_reposts_count ON social_posts;
-- DROP FUNCTION IF EXISTS fn_reposts_count();
