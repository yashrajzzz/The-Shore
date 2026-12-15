// Shared by the importer's server actions and its UI.

export type ImportSource = 'youtube' | 'spotify'

export type ParsedImportLink = { source: ImportSource; id: string }

/** A song ready to be saved into a playlist. */
export type ImportSong = {
  videoId: string
  title: string
  artist: string
  artwork: string
  duration: number // milliseconds (matches playlist_songs.duration_ms)
}

/** A track read from Spotify, before it has been matched to a YouTube video. */
export type SpotifyTrack = {
  title: string
  artist: string
  durationMs: number
}

/** A song we couldn't bring over, and why. */
export type MissingSong = {
  title: string
  artist: string
  reason: string
}

export type ReadImportResult = {
  error?: string
  source?: ImportSource
  name?: string
  /** YouTube: songs already resolved to playable videos (capped to the playlist limit). */
  songs?: ImportSong[]
  /** Spotify: playable tracks still to be matched to YouTube videos. */
  tracks?: SpotifyTrack[]
  /** Songs that could not be imported (deleted, private, unavailable). */
  missing?: MissingSong[]
  /** Songs left out only because a playlist is full. */
  overLimit?: number
}

export type MatchResult = {
  song?: ImportSong
  /** Matched, but the video's length or artist doesn't line up — might be another version. */
  uncertain?: boolean
  reason?: string
}

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'])
const YT_LIST_ID = /^[A-Za-z0-9_-]{13,64}$/
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/

/**
 * Works out which service a pasted link is for and pulls out the playlist id.
 * Only ever returns validated ids (letters/digits/-/_), so the id is safe to
 * put straight into a request URL.
 */
export function parseImportLink(input: string): ParsedImportLink | { error: string } {
  const raw = input.trim()
  if (!raw) return { error: 'Paste a Spotify or YouTube Music playlist link.' }

  const spotifyUri = raw.match(/^spotify:playlist:([A-Za-z0-9]+)$/)
  if (spotifyUri) {
    return SPOTIFY_ID.test(spotifyUri[1]) ? { source: 'spotify', id: spotifyUri[1] } : { error: 'That Spotify link doesn’t look right.' }
  }

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return { error: 'That doesn’t look like a link.' }
  }
  const host = url.hostname.toLowerCase()

  if (host === 'open.spotify.com') {
    // /playlist/ID, /intl-xx/playlist/ID, /embed/playlist/ID
    const m = url.pathname.match(/\/playlist\/([A-Za-z0-9]+)/)
    if (m) return SPOTIFY_ID.test(m[1]) ? { source: 'spotify', id: m[1] } : { error: 'That Spotify link doesn’t look right.' }
    if (/\/(album|track|artist|show|episode)\//.test(url.pathname)) {
      return { error: 'That’s not a playlist link. Open the playlist in Spotify and share its link.' }
    }
    return { error: 'That Spotify link doesn’t look like a playlist.' }
  }

  if (YT_HOSTS.has(host)) {
    let id = url.searchParams.get('list') ?? ''
    if (id.startsWith('VL')) id = id.slice(2)
    if (!id) return { error: 'That link has no playlist in it. Share the playlist itself, not a single song.' }
    if (/^(RD|LL|WL|LM)/.test(id)) {
      return { error: 'Auto-generated mixes, Liked Music and Watch Later can’t be imported. Use a regular public playlist.' }
    }
    if (!YT_LIST_ID.test(id)) return { error: 'That playlist link doesn’t look right.' }
    return { source: 'youtube', id }
  }

  return { error: 'Only Spotify and YouTube / YouTube Music playlist links work.' }
}
