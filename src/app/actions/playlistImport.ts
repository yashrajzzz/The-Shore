'use server'

import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { filterEmbeddable } from '@/utils/youtubeSearch'
import { MAX_PLAYLISTS, MAX_SONGS_PER_PLAYLIST } from '@/utils/playlists'
import {
  parseImportLink,
  type ImportSong,
  type MatchResult,
  type MissingSong,
  type ReadImportResult,
  type SpotifyTrack,
} from '@/utils/playlistImport'
import { matchTrackToYouTube, readSpotifyPlaylist, readYouTubePlaylist } from '@/utils/playlistSources'

// Most tracks matched per request. Matches run in parallel on the server, so a
// bigger batch is faster but takes longer before the progress bar moves.
const MATCH_BATCH_SIZE = 3

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/

async function requireUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return { supabase, user }
}

/**
 * Step 1 of an import: read the playlist behind a pasted link.
 *  - YouTube / YouTube Music: returns songs that can already be played, plus the
 *    ones that can't (deleted, private, embedding disabled).
 *  - Spotify: returns the track list; the caller then matches it to YouTube
 *    videos in batches with matchSpotifyTracks so it can show progress.
 */
export async function readImportLink(link: string): Promise<ReadImportResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { error: 'Not authenticated' }

  const parsed = parseImportLink(String(link ?? '').slice(0, 500))
  if ('error' in parsed) return { error: parsed.error }

  // Don't do the slow work if the playlist can't be saved anyway.
  const { count, error: countError } = await supabase
    .from('playlists')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', user.id)
  if (countError) return { error: 'Failed to check playlist limits' }
  if (count !== null && count >= MAX_PLAYLISTS) {
    return { error: `You can only have up to ${MAX_PLAYLISTS} playlists. Delete one to make room.` }
  }

  if (parsed.source === 'youtube') {
    const playlist = await readYouTubePlaylist(parsed.id)
    if ('error' in playlist) return { error: playlist.error }

    const missing: MissingSong[] = []
    const candidates = playlist.items.filter(item => {
      if (item.unavailable) {
        missing.push({ title: item.title || 'Unknown video', artist: item.artist, reason: 'Deleted or private video' })
        return false
      }
      return true
    })

    // Check every candidate can be embedded, since the room plays through the
    // embedded player. Videos with embedding turned off would sit silent.
    const playable = await filterEmbeddable(
      candidates.map(c => ({ videoId: c.videoId, title: c.title, duration: c.durationMs / 1000, uploaderName: c.artist, thumbnail: '' }))
    )
    const playableIds = new Set(playable.map(p => p.videoId))

    const songs: ImportSong[] = []
    for (const item of candidates) {
      if (!playableIds.has(item.videoId)) {
        missing.push({ title: item.title, artist: item.artist, reason: 'Can’t be played outside YouTube' })
        continue
      }
      songs.push({
        videoId: item.videoId,
        title: item.title,
        artist: item.artist,
        artwork: `https://i.ytimg.com/vi/${item.videoId}/mqdefault.jpg`,
        duration: item.durationMs,
      })
    }

    return {
      source: 'youtube',
      name: playlist.name,
      songs: songs.slice(0, MAX_SONGS_PER_PLAYLIST),
      missing,
      overLimit: Math.max(0, songs.length - MAX_SONGS_PER_PLAYLIST),
    }
  }

  const playlist = await readSpotifyPlaylist(parsed.id)
  if ('error' in playlist) return { error: playlist.error }

  const missing: MissingSong[] = []
  const tracks: SpotifyTrack[] = []
  for (const entry of playlist.entries) {
    if (!entry.isSong) {
      missing.push({ title: entry.title || 'Unknown', artist: entry.artist, reason: 'Not a song (podcast episode or video)' })
      continue
    }
    tracks.push({ title: entry.title, artist: entry.artist, durationMs: entry.durationMs })
  }
  return { source: 'spotify', name: playlist.name, tracks, missing }
}

/** Step 2 for Spotify: match a small batch of tracks to playable YouTube videos. */
export async function matchSpotifyTracks(tracks: SpotifyTrack[]): Promise<{ results?: MatchResult[]; error?: string }> {
  const { user } = await requireUser()
  if (!user) return { error: 'Not authenticated' }
  if (!Array.isArray(tracks) || tracks.length === 0 || tracks.length > MATCH_BATCH_SIZE) {
    return { error: 'Invalid batch' }
  }

  const clean: SpotifyTrack[] = tracks.map(t => ({
    title: String(t?.title ?? '').slice(0, 200),
    artist: String(t?.artist ?? '').slice(0, 200),
    durationMs: Number.isFinite(Number(t?.durationMs)) ? Math.max(0, Number(t.durationMs)) : 0,
  }))

  const results = await Promise.all(
    clean.map(track =>
      matchTrackToYouTube(track).catch((): MatchResult => ({ reason: 'Search failed — try again later' }))
    )
  )
  return { results }
}

/** Final step: create the playlist and put the imported songs in it. */
export async function savePlaylistImport(
  name: string,
  songs: ImportSong[]
): Promise<{ playlist?: { id: string; name: string }; saved?: number; error?: string }> {
  const { supabase, user } = await requireUser()
  if (!user) return { error: 'Not authenticated' }

  if (!Array.isArray(songs) || songs.length === 0) return { error: 'There are no songs to import.' }

  const cleanSongs = songs.slice(0, MAX_SONGS_PER_PLAYLIST).filter(s => VIDEO_ID.test(String(s?.videoId ?? '')))
  if (cleanSongs.length === 0) return { error: 'There are no playable songs to import.' }

  const { count, error: countError } = await supabase
    .from('playlists')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', user.id)
  if (countError) return { error: 'Failed to check playlist limits' }
  if (count !== null && count >= MAX_PLAYLISTS) {
    return { error: `You can only have up to ${MAX_PLAYLISTS} playlists. Delete one to make room.` }
  }

  const playlistName = String(name ?? '').trim().slice(0, 32) || 'Imported playlist'
  const { data: playlist, error: createError } = await supabase
    .from('playlists')
    .insert({ user_id: user.id, name: playlistName })
    .select('id, name')
    .single()
  if (createError || !playlist) return { error: createError?.message ?? 'Failed to create playlist' }

  const { error: songsError } = await supabase.from('playlist_songs').insert(
    cleanSongs.map((s, i) => ({
      playlist_id: playlist.id,
      video_id: s.videoId,
      title: String(s.title ?? '').slice(0, 300),
      artist: String(s.artist ?? '').slice(0, 200),
      artwork: String(s.artwork ?? '').slice(0, 500),
      duration_ms: Number.isFinite(Number(s.duration)) ? Math.max(0, Math.round(Number(s.duration))) : 0,
      position: i + 1,
    }))
  )
  if (songsError) {
    // Don't leave an empty playlist behind.
    await supabase.from('playlists').delete().eq('id', playlist.id).eq('user_id', user.id)
    return { error: songsError.message }
  }

  revalidatePath('/lobby')
  return { playlist, saved: cleanSongs.length }
}
