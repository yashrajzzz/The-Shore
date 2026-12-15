-- Migration 08: DJ roles
-- Run this in the Supabase SQL editor. Safe to run multiple times.

-- rooms: the DJs the host picked
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS dj_ids UUID[] NOT NULL DEFAULT '{}';
-- When true, only the host and DJs control playback and the queue order.
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS dj_mode BOOLEAN NOT NULL DEFAULT false;

-- Reload schema cache
NOTIFY pgrst, 'reload schema';
