// Server-side readers for playlist links, plus the Spotify → YouTube matcher.
//
// Neither source is an official API:
//  - YouTube / YouTube Music: a playlist is a normal YouTube playlist, so we read
//    the public playlist page (the same approach the song search already uses).
//  - Spotify: since Spotify's February 2026 API changes, playlist contents are
//    only available through the API to the playlist's owner. The public embed
//    page still lists the tracks of any public playlist, so we read that.
// Both can break if the sites change their pages; callers show a clear error then.

import { filterEmbeddable, searchYouTube, type YouTubeResult } from '@/utils/youtubeSearch'
import type { ImportSong, MatchResult, SpotifyTrack } from '@/utils/playlistImport'

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'

// ── YouTube playlist ────────────────────────────────────────────────────────

export type YouTubePlaylistItem = {
  videoId: string
  title: string
  artist: string
  durationMs: number
  /** Deleted or private: the playlist still lists it, but there is nothing to play. */
  unavailable: boolean
}

function parseClock(text: string | undefined): number {
  if (!text) return 0
  const parts = text.split(':').map(Number)
  if (parts.some(n => !Number.isFinite(n))) return 0
  return parts.reduce((total, n) => total * 60 + n, 0) * 1000
}

function cleanChannel(name: string): string {
  return name.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim()
}

type Json = Record<string, unknown>
const asObj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)

// Finds every video entry in the page data. YouTube has used two layouts for
// playlist rows (lockupViewModel now, playlistVideoRenderer before), so both
// are understood.
function collectVideoRows(root: unknown): YouTubePlaylistItem[] {
  const rows: YouTubePlaylistItem[] = []
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i])
      continue
    }
    const obj = asObj(node)
    if (!obj) continue

    const lockup = asObj(obj.lockupViewModel)
    if (lockup && lockup.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' && typeof lockup.contentId === 'string') {
      const meta = asObj(asObj(lockup.metadata)?.lockupMetadataViewModel)
      const title = String(asObj(meta?.title)?.content ?? '')
      const metaRows = asObj(asObj(meta?.metadata)?.contentMetadataViewModel)?.metadataRows
      const firstRow = Array.isArray(metaRows) ? asObj(metaRows[0]) : null
      const firstPart = Array.isArray(firstRow?.metadataParts) ? asObj(firstRow.metadataParts[0]) : null
      const channel = String(asObj(firstPart?.text)?.content ?? '')
      let durationText: string | undefined
      const overlays = asObj(asObj(lockup.contentImage)?.thumbnailViewModel)?.overlays
      if (Array.isArray(overlays)) {
        for (const overlay of overlays) {
          const badges = asObj(asObj(overlay)?.thumbnailBottomOverlayViewModel)?.badges
          if (Array.isArray(badges) && badges.length > 0) {
            durationText = String(asObj(asObj(badges[0])?.thumbnailBadgeViewModel)?.text ?? '')
            break
          }
        }
      }
      const durationMs = parseClock(durationText)
      rows.push({
        videoId: lockup.contentId,
        title,
        artist: cleanChannel(channel),
        durationMs,
        unavailable: durationMs === 0 || /^\[?(deleted|private) video\]?$/i.test(title.trim()),
      })
      continue
    }

    const legacy = asObj(obj.playlistVideoRenderer)
    if (legacy && typeof legacy.videoId === 'string') {
      const runs = asObj(legacy.title)?.runs
      const title = String((Array.isArray(runs) ? asObj(runs[0])?.text : asObj(legacy.title)?.simpleText) ?? '')
      const byline = asObj(legacy.shortBylineText)?.runs
      const channel = String((Array.isArray(byline) ? asObj(byline[0])?.text : '') ?? '')
      const durationMs = Number(legacy.lengthSeconds ?? 0) * 1000
      rows.push({
        videoId: legacy.videoId,
        title,
        artist: cleanChannel(channel),
        durationMs,
        unavailable: legacy.isPlayable === false || durationMs === 0 || /^\[?(deleted|private) video\]?$/i.test(title.trim()),
      })
      continue
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') stack.push(value)
    }
  }
  return rows
}

/** Reads the first page (up to 100 videos) of a public YouTube / YouTube Music playlist. */
export async function readYouTubePlaylist(id: string): Promise<{ name: string; items: YouTubePlaylistItem[] } | { error: string }> {
  let html: string
  try {
    const res = await fetch(`https://www.youtube.com/playlist?list=${id}`, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) return { error: 'Couldn’t find that playlist. It may be private or deleted.' }
    html = await res.text()
  } catch {
    return { error: 'Couldn’t reach YouTube right now. Try again in a moment.' }
  }

  const match = html.match(/var ytInitialData = ({.*?});<\/script>/s)
  if (!match) return { error: 'Couldn’t read that playlist from YouTube.' }

  let data: Json
  try {
    data = JSON.parse(match[1])
  } catch {
    return { error: 'Couldn’t read that playlist from YouTube.' }
  }

  const items = collectVideoRows(data.contents).slice(0, 100)
  const name = String(asObj(asObj(data.metadata)?.playlistMetadataRenderer)?.title ?? '').trim()

  if (items.length === 0) {
    return { error: 'Couldn’t find any songs in that playlist. It may be private, deleted or empty.' }
  }
  return { name, items }
}

// ── Spotify playlist ────────────────────────────────────────────────────────

export type SpotifyEntry = SpotifyTrack & { isSong: boolean }

/** Reads the track list (up to 100) of a public Spotify playlist from its embed page. */
export async function readSpotifyPlaylist(id: string): Promise<{ name: string; entries: SpotifyEntry[] } | { error: string }> {
  let html: string
  try {
    const res = await fetch(`https://open.spotify.com/embed/playlist/${id}`, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) return { error: 'Couldn’t open that Spotify playlist. Make sure it’s public.' }
    html = await res.text()
  } catch {
    return { error: 'Couldn’t reach Spotify right now. Try again in a moment.' }
  }

  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s)
  if (!match) return { error: 'Couldn’t read that Spotify playlist. Make sure it’s public.' }

  let entity: Json | null = null
  try {
    const data = JSON.parse(match[1]) as Json
    entity = asObj(asObj(asObj(asObj(asObj(data.props)?.pageProps)?.state)?.data)?.entity)
  } catch {
    entity = null
  }
  const trackList = entity?.trackList
  if (!entity || !Array.isArray(trackList)) {
    return { error: 'Couldn’t read that Spotify playlist. Make sure it’s public.' }
  }

  const entries: SpotifyEntry[] = []
  for (const raw of trackList) {
    const t = asObj(raw)
    if (!t) continue
    entries.push({
      title: String(t.title ?? '').trim(),
      artist: String(t.subtitle ?? '').replace(/ /g, ' ').replace(/\s*,\s*/g, ', ').trim(),
      durationMs: Number(t.duration ?? 0) || 0,
      isSong: typeof t.uri === 'string' && t.uri.startsWith('spotify:track:'),
    })
  }
  if (entries.length === 0) return { error: 'That Spotify playlist looks empty.' }

  return { name: String(entity.name ?? '').trim(), entries }
}

// ── Spotify track → YouTube video ───────────────────────────────────────────

const VARIANT = /karaoke|instrumental|\bcover\b|remix|\blive\b|slowed|reverb|sped up|nightcore|8d|reaction|acoustic|mashup|tribute|lullaby/i

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ऀ-ॿ\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// "Song (feat. X)" / "Song - Remastered 2011" → "Song"
function bareTitle(title: string): string {
  return title.replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s-\s.*$/, '').replace(/\s+/g, ' ').trim() || title
}

const ACCEPT_SCORE = 50

function scoreCandidate(hit: YouTubeResult, index: number, track: SpotifyTrack) {
  const haystack = new Set(normalize(`${hit.title} ${hit.uploaderName}`).split(' '))
  const titleTokens = normalize(bareTitle(track.title)).split(' ').filter(Boolean)
  const titleRatio = titleTokens.length ? titleTokens.filter(t => haystack.has(t)).length / titleTokens.length : 0

  const firstArtist = track.artist.split(',')[0] ?? ''
  const artistTokens = normalize(firstArtist).split(' ').filter(t => t.length >= 2)
  const artistHit = artistTokens.length > 0 && artistTokens.some(t => haystack.has(t))

  const wantSec = track.durationMs ? track.durationMs / 1000 : null
  const diff = wantSec && hit.duration ? Math.abs(hit.duration - wantSec) : null

  let score = titleRatio * 40
  if (artistHit) score += 20
  if (diff !== null) {
    if (diff <= 3) score += 30
    else if (diff <= 8) score += 20
    else if (diff <= 15) score += 8
    else if (diff > 30) score -= 25
  }
  if (VARIANT.test(hit.title) && !VARIANT.test(track.title)) score -= 40
  if (/-\s*topic$/i.test(hit.uploaderName)) score += 6
  if (/vevo$/i.test(hit.uploaderName)) score += 3
  if (/official/i.test(hit.title)) score += 3
  score -= index * 1.5

  return { hit, score, titleRatio, artistHit, diff }
}

/** Finds the best playable YouTube video for a Spotify track, or says why not. */
export async function matchTrackToYouTube(track: SpotifyTrack): Promise<MatchResult> {
  if (!track.title) return { reason: 'No title' }
  const firstArtist = track.artist.split(',')[0]?.trim() ?? ''
  const queries = [`${firstArtist} ${bareTitle(track.title)}`.trim(), bareTitle(track.title)]
    .filter((q, i, all) => q && all.indexOf(q) === i)

  let foundAnything = false
  let blockedByEmbedding = false
  for (const query of queries) {
    const results = await searchYouTube(query)
    if (results.length === 0) continue
    foundAnything = true

    const ranked = results
      .map((hit, i) => scoreCandidate(hit, i, track))
      .filter(c => c.score >= ACCEPT_SCORE)
      .sort((a, b) => b.score - a.score)

    for (const candidate of ranked.slice(0, 3)) {
      // Plenty of label uploads can't be embedded, so the room couldn't play them.
      const playable = (await filterEmbeddable([candidate.hit])).length > 0
      if (!playable) { blockedByEmbedding = true; continue }
      const song: ImportSong = {
        videoId: candidate.hit.videoId,
        title: track.title,
        artist: track.artist,
        artwork: `https://i.ytimg.com/vi/${candidate.hit.videoId}/mqdefault.jpg`,
        duration: track.durationMs || (candidate.hit.duration ?? 0) * 1000,
      }
      const uncertain = candidate.titleRatio < 1 || !candidate.artistHit || (candidate.diff !== null && candidate.diff > 12)
      return { song, uncertain }
    }
  }

  if (blockedByEmbedding) return { reason: 'Can’t be played outside YouTube' }
  return { reason: foundAnything ? 'No close match on YouTube' : 'Not found on YouTube' }
}
