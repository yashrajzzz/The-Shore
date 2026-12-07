-- Migration 08: skip votes, DJ roles
-- Run this in the Supabase SQL editor. Safe to run multiple times.

-- rooms: DJ roles + skip votes for the current song
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS dj_ids UUID[] NOT NULL DEFAULT '{}';
-- When true, only the host and DJs control playback/queue; listeners vote instead.
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS dj_mode BOOLEAN NOT NULL DEFAULT false;
-- Users who voted to skip the current song. Cleared whenever the song changes.
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS skip_votes UUID[] NOT NULL DEFAULT '{}';

-- Adds the caller's skip vote, only if `p_queue_id` is still the playing song
-- (a late vote for a song that already ended must not count toward the next one).
CREATE OR REPLACE FUNCTION public.cast_skip_vote(p_room_id UUID, p_queue_id UUID)
RETURNS UUID[]
LANGUAGE sql
SECURITY INVOKER
AS $$
  UPDATE public.rooms
  SET skip_votes = CASE
    WHEN auth.uid() = ANY(skip_votes) THEN skip_votes
    ELSE array_append(skip_votes, auth.uid())
  END
  WHERE id = p_room_id AND current_queue_id = p_queue_id
  RETURNING skip_votes;
$$;

-- Reload schema cache
NOTIFY pgrst, 'reload schema';
