'use server'

import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { MAX_BACKGROUNDS_PER_FOLDER } from '@/utils/backgrounds'

export async function createRoom(formData: FormData) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return { error: 'Not authenticated' }
  }

  // Enforce Max 3 Rooms Rule
  const { count, error: countError } = await supabase
    .from('rooms')
    .select('*', { count: 'exact', head: true })
    .eq('created_by', user.id)

  if (countError) {
    return { error: 'Failed to check room limits' }
  }

  if (count && count >= 3) {
    return { error: 'You can only have up to 3 active rooms at a time.' }
  }

  const name = formData.get('name') as string
  const background_urls = formData.getAll('background_urls') as string[]

  if (background_urls.length > MAX_BACKGROUNDS_PER_FOLDER) {
    return { error: `You can only set up to ${MAX_BACKGROUNDS_PER_FOLDER} backgrounds per room.` }
  }

  if (!name || name.trim() === '') {
    return { error: 'Room name is required' }
  }

  const { data: room, error } = await supabase
    .from('rooms')
    .insert({
      name,
      background_urls: background_urls.length > 0 ? background_urls : [],
      created_by: user.id
    })
    .select()
    .single()

  if (error) {
    return { error: error.message }
  }

  // No revalidatePath here: the caller navigates straight to the new room,
  // and revalidating /lobby while CreateRoomModal is still mounted there
  // forces an immediate refetch/re-render of the lobby route mid-navigation,
  // which remounts the modal back to its empty state right before the room
  // page takes over. The lobby is dynamically rendered per-request anyway,
  // so it picks up the new room next time it's visited without this.
  return { success: true, room }
}

export async function updateRoomBackgrounds(roomId: string, background_urls: string[]) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return { error: 'Not authenticated' }
  }

  const { data: room, error: fetchError } = await supabase
    .from('rooms')
    .select('created_by')
    .eq('id', roomId)
    .single()

  if (fetchError || !room) {
    return { error: 'Room not found' }
  }

  if (room.created_by !== user.id) {
    return { error: 'Only the host can update backgrounds' }
  }

  if (background_urls.length > MAX_BACKGROUNDS_PER_FOLDER) {
    return { error: `You can only set up to ${MAX_BACKGROUNDS_PER_FOLDER} backgrounds per room.` }
  }

  const { error } = await supabase
    .from('rooms')
    .update({ background_urls })
    .eq('id', roomId)

  if (error) {
    return { error: error.message }
  }

  // No revalidatePath needed for lobby since background_urls aren't critical there,
  // but let's do it anyway just to be safe.
  revalidatePath('/lobby')
  return { success: true }
}

export async function addToQueue(
  roomId: string,
  song: {
    videoId: string;
    title: string;
    artist: string;
    artwork: string;
    duration: number;
  }
) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const position = await nextQueuePosition(supabase, roomId)

  // Insert into queue with rich metadata
  const { data: inserted, error: insertError } = await supabase
    .from('queue')
    .insert({
      room_id: roomId,
      video_url: `https://www.youtube.com/watch?v=${song.videoId}`,
      video_id: song.videoId,
      title: song.title,
      artist: song.artist,
      artwork: song.artwork,
      duration_ms: song.duration,
      added_by: user.id,
      position
    })
    .select()
    .single();

  if (insertError) return { error: insertError.message }

  await startIfSilent(supabase, roomId, inserted as QueueRow | null);

  return { success: true, item: inserted }
}

// Legacy support: add a raw YouTube URL to the queue (fallback)
export async function addUrlToQueue(roomId: string, videoUrl: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // Extract video ID from URL
  const videoIdMatch = videoUrl.match(/(?:youtu\.be\/|v=)([^&\s]+)/);
  const videoId = videoIdMatch ? videoIdMatch[1] : null;

  // Fetch YouTube title using oEmbed
  let title = "Unknown Song";
  try {
    const oembedRes = await fetch(`https://www.youtube.com/oembed?url=${videoUrl}&format=json`);
    if (oembedRes.ok) {
      const data = await oembedRes.json();
      title = data.title;
    }
  } catch (e) {
    console.error("Failed to fetch title", e);
  }

  const position = await nextQueuePosition(supabase, roomId)

  // Insert into queue
  const { data: insertedRow, error: insertError } = await supabase
    .from('queue')
    .insert({
      room_id: roomId,
      video_url: videoUrl,
      video_id: videoId,
      title: title,
      added_by: user.id,
      position
    })
    .select()
    .single();

  if (insertError) return { error: insertError.message }

  await startIfSilent(supabase, roomId, insertedRow as QueueRow | null);

  return { success: true }
}

type QueueRow = {
  id: string | number;
  video_url: string;
  video_id?: string | null;
  title: string;
  artist?: string | null;
  artwork?: string | null;
  position?: number | null;
};

export async function nextQueuePosition(supabase: Awaited<ReturnType<typeof createClient>>, roomId: string): Promise<number> {
  // `position` is a double, so a timestamp works as a position: it always sorts
  // after earlier adds without reading the current max first (that
  // read-then-write let two simultaneous adds claim the same slot). The random
  // fraction keeps two adds in the same millisecond distinct.
  void supabase; void roomId;
  return Date.now() + Math.random();
}

type Supabase = Awaited<ReturnType<typeof createClient>>

// Who may control playback in this room. Everyone can, unless the host has
// turned on DJ mode — then only the host and the DJs they picked can; everyone
// else votes to skip or just adds songs. If the room can't be read (or the
// role columns don't exist yet because migration 08 hasn't run) this fails open,
// i.e. behaves like before roles existed.
async function getRoomAccess(supabase: Supabase, roomId: string, userId: string) {
  const { data, error } = await supabase
    .from('rooms')
    .select('created_by, dj_ids, dj_mode')
    .eq('id', roomId)
    .maybeSingle()
  if (error || !data) return { isHost: false, isDj: false, canControl: true }
  const isHost = data.created_by === userId
  const isDj = Array.isArray(data.dj_ids) && data.dj_ids.includes(userId)
  return { isHost, isDj, canControl: !data.dj_mode || isHost || isDj }
}

const NOT_ALLOWED_MSG = 'Only the host and DJs can do that in this room'

// Nothing playing: no current song, not playing. Keeps the queue itself.
async function clearCurrentSong(supabase: Awaited<ReturnType<typeof createClient>>, roomId: string) {
  await supabase.from('rooms').update({
    skip_votes: [],
    current_song_url: null,
    current_song_video_id: null,
    current_song_title: null,
    current_song_artist: null,
    current_song_artwork: null,
    current_song_started_at: null,
    current_queue_id: null,
    is_playing: false,
  }).eq('id', roomId);
}

// If the room is silent (queue finished, or nothing yet), start the song that
// was just added. Without this, a finished room kept its last song loaded and
// pressing play replayed it instead of the newly queued songs.
export async function startIfSilent(supabase: Awaited<ReturnType<typeof createClient>>, roomId: string, song: QueueRow | null) {
  if (!song) return;
  const { data: room } = await supabase.from('rooms').select('current_song_url').eq('id', roomId).single();
  if (room && !room.current_song_url) {
    // expectedQueueId null = only if still nothing current, so two adds at
    // once can't both take over.
    await setAsCurrentSong(supabase, roomId, song, null);
  }
}

// `expectedQueueId` makes the switch a compare-and-set: it only applies if the
// room is still on that queue row. When many listeners' players report "song
// ended" at once, exactly one call wins and the rest become no-ops, instead of
// each skipping ahead another song. Returns whether the switch was applied.
async function setAsCurrentSong(supabase: Awaited<ReturnType<typeof createClient>>, roomId: string, song: QueueRow, expectedQueueId?: string | number | null): Promise<boolean> {
  // Songs stay in the queue permanently (playlist-style) — we just point
  // current_queue_id at whichever row is playing so playNextSong knows
  // where to resume from, and so replaying an already-played song is just
  // "point here again" rather than needing to re-insert it.
  let query = supabase.from('rooms').update({
    skip_votes: [],
    current_song_url: song.video_url,
    current_song_video_id: song.video_id || null,
    current_song_title: song.title,
    current_song_artist: song.artist || null,
    current_song_artwork: song.artwork || null,
    current_song_started_at: new Date().toISOString(),
    current_queue_id: song.id,
    is_playing: true
  }).eq('id', roomId);

  if (expectedQueueId !== undefined) {
    query = expectedQueueId === null
      ? query.is('current_queue_id', null)
      : query.eq('current_queue_id', expectedQueueId);
  }

  const { data } = await query.select('id');
  return (data?.length ?? 0) > 0;
}

// `endedQueueId`: pass the queue row that just finished when this comes from a
// player's "ended" event. If the room has already moved on (another listener's
// call got there first), this does nothing.
export async function playNextSong(roomId: string, endedQueueId?: string | number | null) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // A player's "song ended" report (endedQueueId set) is always allowed — it
  // is the room moving on by itself. A manual skip needs control rights.
  if (endedQueueId === undefined) {
    const access = await getRoomAccess(supabase, roomId, user.id)
    if (!access.canControl) return { error: NOT_ALLOWED_MSG }
  }

  const { data: room } = await supabase
    .from('rooms')
    .select('current_queue_id')
    .eq('id', roomId)
    .single();

  if (endedQueueId !== undefined && String(room?.current_queue_id ?? '') !== String(endedQueueId ?? '')) {
    return { success: true, skipped: true };
  }

  let currentPosition: number | null = null;
  if (room?.current_queue_id) {
    const { data: currentItem } = await supabase
      .from('queue')
      .select('position')
      .eq('id', room.current_queue_id)
      .maybeSingle();
    currentPosition = currentItem?.position ?? null;
  }

  // Find the next item in queue order after the currently playing one
  // (or the very first item, if nothing has played yet).
  let query = supabase
    .from('queue')
    .select('*')
    .eq('room_id', roomId)
    .order('position', { ascending: true })
    .limit(1);

  if (currentPosition !== null) {
    query = query.gt('position', currentPosition);
  }

  const { data: nextSong, error: qError } = await query.maybeSingle();

  if (qError || !nextSong) {
    // Reached the end of the queue: nothing is playing any more (the queue
    // itself stays). Clearing the current song, rather than leaving the last
    // one paused, means songs added next start playing instead of the last
    // song being replayed.
    await clearCurrentSong(supabase, roomId);
    return { success: true, message: 'End of queue' };
  }

  await setAsCurrentSong(supabase, roomId, nextSong, endedQueueId);

  return { success: true };
}

// Moving one song only needs one write: give it a position between its new
// neighbours (positions are doubles), instead of renumbering the whole queue.
export async function moveQueueItem(roomId: string, queueItemId: string | number, newPosition: number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  if (!Number.isFinite(newPosition)) return { error: 'Invalid position' }
  if (!(await getRoomAccess(supabase, roomId, user.id)).canControl) return { error: NOT_ALLOWED_MSG }

  const { error } = await supabase
    .from('queue')
    .update({ position: newPosition })
    .eq('id', queueItemId)
    .eq('room_id', roomId);

  if (error) return { error: error.message }
  return { success: true }
}

export async function reorderQueue(roomId: string, orderedIds: (string | number)[]) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  if (!(await getRoomAccess(supabase, roomId, user.id)).canControl) return { error: NOT_ALLOWED_MSG }

  const updates = orderedIds.map((id, index) =>
    supabase.from('queue').update({ position: index + 1 }).eq('id', id).eq('room_id', roomId)
  );

  const results = await Promise.all(updates);
  const failed = results.find(r => r.error);
  if (failed?.error) return { error: failed.error.message };

  return { success: true };
}

export async function playSongNow(roomId: string, queueItemId: string | number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  if (!(await getRoomAccess(supabase, roomId, user.id)).canControl) return { error: NOT_ALLOWED_MSG }

  const { data: song, error: qError } = await supabase
    .from('queue')
    .select('*')
    .eq('id', queueItemId)
    .eq('room_id', roomId)
    .single();

  if (qError || !song) return { error: 'Song not found in queue' }

  await setAsCurrentSong(supabase, roomId, song);

  return { success: true };
}

export async function removeFromQueue(roomId: string, queueItemId: string | number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  // In DJ mode listeners may only remove songs they added themselves.
  const access = await getRoomAccess(supabase, roomId, user.id)
  if (!access.canControl) {
    const { data: row } = await supabase
      .from('queue')
      .select('added_by')
      .eq('id', queueItemId)
      .eq('room_id', roomId)
      .maybeSingle()
    if (!row || row.added_by !== user.id) return { error: NOT_ALLOWED_MSG }
  }

  // If the song being removed is the one currently playing, move on to the
  // next queued song (or clear the player if there is none) before deleting.
  const { data: room } = await supabase
    .from('rooms')
    .select('current_queue_id')
    .eq('id', roomId)
    .single();

  const isCurrent = room?.current_queue_id != null && String(room.current_queue_id) === String(queueItemId);

  if (isCurrent) {
    const { data: removed } = await supabase
      .from('queue')
      .select('position')
      .eq('id', queueItemId)
      .eq('room_id', roomId)
      .maybeSingle();

    let nextSong: QueueRow | null = null;
    if (removed) {
      const { data } = await supabase
        .from('queue')
        .select('*')
        .eq('room_id', roomId)
        .neq('id', queueItemId)
        .gt('position', removed.position)
        .order('position', { ascending: true })
        .limit(1)
        .maybeSingle();
      nextSong = data;
    }

    if (nextSong) {
      await setAsCurrentSong(supabase, roomId, nextSong);
    } else {
      await clearCurrentSong(supabase, roomId);
    }
  }

  const { error } = await supabase
    .from('queue')
    .delete()
    .eq('id', queueItemId)
    .eq('room_id', roomId)

  if (error) return { error: error.message }
  return { success: true }
}

export async function setPlayPause(roomId: string, isPlaying: boolean) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  if (!(await getRoomAccess(supabase, roomId, user.id)).canControl) return { error: NOT_ALLOWED_MSG }

  // Caller passes the desired state directly (derived from local room state,
  // which is already kept in sync via realtime) so this is a single atomic
  // write instead of a read-then-write race.
  const { error } = await supabase.from('rooms').update({
    is_playing: isPlaying
  }).eq('id', roomId)

  if (error) return { error: error.message }
  return { success: true, is_playing: isPlaying }
}

// Cast your vote to skip the song that is playing. The caller works out how
// many votes make a majority (it knows who is in the room) and advances the
// room itself once it has them; this only records the vote.
export async function voteSkip(roomId: string, queueItemId: string | number) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { data, error } = await supabase.rpc('cast_skip_vote', { p_room_id: roomId, p_queue_id: queueItemId })
  if (error) return { error: error.message }
  // No row back means the song already changed — nothing to vote on.
  if (data === null) return { success: true, votes: [] as string[], stale: true }
  return { success: true, votes: data as string[] }
}

export async function setDjMode(roomId: string, enabled: boolean) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { data, error } = await supabase
    .from('rooms')
    .update({ dj_mode: enabled })
    .eq('id', roomId)
    .eq('created_by', user.id)
    .select('id')
  if (error) return { error: error.message }
  if (!data || data.length === 0) return { error: 'Only the host can change this' }
  return { success: true }
}

export async function setDj(roomId: string, targetUserId: string, makeDj: boolean) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { data: room } = await supabase
    .from('rooms')
    .select('created_by, dj_ids')
    .eq('id', roomId)
    .maybeSingle()
  if (!room) return { error: 'Room not found' }
  if (room.created_by !== user.id) return { error: 'Only the host can change DJs' }
  if (targetUserId === room.created_by) return { error: 'The host already has full control' }

  const current: string[] = Array.isArray(room.dj_ids) ? room.dj_ids : []
  const next = makeDj
    ? (current.includes(targetUserId) ? current : [...current, targetUserId])
    : current.filter(id => id !== targetUserId)

  // Only the host writes dj_ids, so read-modify-write can't race another editor.
  const { error } = await supabase.from('rooms').update({ dj_ids: next }).eq('id', roomId)
  if (error) return { error: error.message }
  return { success: true }
}

export async function sendMessage(roomId: string, content: string, messageId?: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  if (!content.trim()) return { error: 'Message cannot be empty' }

  const { error } = await supabase
    .from('messages')
    .insert({
      id: messageId || undefined,
      room_id: roomId,
      user_id: user.id,
      user_email: user.email,
      content: content.trim()
    })

  if (error) return { error: error.message }
  return { success: true }
}

export async function destroyRoom(roomId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { error } = await supabase
    .from('rooms')
    .delete()
    .eq('id', roomId)
    .eq('created_by', user.id)

  if (error) return { error: error.message }
  
  revalidatePath('/lobby')
  return { success: true }
}
