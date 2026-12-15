'use client';

import { useRef, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { Button } from './Button';
import { readImportLink, matchSpotifyTracks, savePlaylistImport } from '@/app/actions/playlistImport';
import { MAX_SONGS_PER_PLAYLIST } from '@/utils/playlists';
import type { ImportSong, MissingSong } from '@/utils/playlistImport';

// Keep in step with MATCH_BATCH_SIZE in the server action.
const MATCH_BATCH_SIZE = 3;

type Phase = 'idle' | 'reading' | 'matching' | 'saving';

type ImportSummary = {
  playlistName: string;
  saved: number;
  missing: MissingSong[];
  uncertain: MissingSong[];
  overLimit: number;
};

function SongList({ songs }: { songs: MissingSong[] }) {
  return (
    <ul className="mt-1.5 max-h-40 overflow-y-auto flex flex-col gap-1 pr-1">
      {songs.map((s, i) => (
        <li key={i} className="text-[10px] font-mono leading-snug">
          <span className="font-bold">{s.title}</span>
          {s.artist && <span className="text-ink-soft"> · {s.artist}</span>}
          <span className="block text-ink-soft/70">{s.reason}</span>
        </li>
      ))}
    </ul>
  );
}

export function ImportPlaylist({ disabled, onImported }: { disabled?: boolean; onImported: () => void }) {
  const [link, setLink] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState('');
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const cancelRef = useRef(false);
  const busy = phase !== 'idle';

  const fail = (message: string) => {
    setError(message);
    setPhase('idle');
  };

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || disabled || !link.trim()) return;
    cancelRef.current = false;
    setError('');
    setSummary(null);
    setProgress({ done: 0, total: 0 });
    setPhase('reading');

    const read = await readImportLink(link);
    if (cancelRef.current) return setPhase('idle');
    if (read.error || !read.source) return fail(read.error ?? 'Couldn’t read that link.');

    const songs: ImportSong[] = [...(read.songs ?? [])];
    const missing: MissingSong[] = [...(read.missing ?? [])];
    const uncertain: MissingSong[] = [];
    let overLimit = read.overLimit ?? 0;

    if (read.source === 'spotify') {
      // Spotify can't play in the room, so each track is matched to a YouTube
      // video, a few at a time so the progress bar keeps moving.
      const tracks = read.tracks ?? [];
      setPhase('matching');
      setProgress({ done: 0, total: tracks.length });
      let next = 0;
      while (next < tracks.length && songs.length < MAX_SONGS_PER_PLAYLIST) {
        if (cancelRef.current) return setPhase('idle');
        const batch = tracks.slice(next, next + Math.min(MATCH_BATCH_SIZE, MAX_SONGS_PER_PLAYLIST - songs.length));
        const res = await matchSpotifyTracks(batch);
        if (cancelRef.current) return setPhase('idle');
        if (res.error || !res.results) return fail(res.error ?? 'Matching songs failed.');
        res.results.forEach((r, i) => {
          const track = batch[i];
          if (r.song) {
            songs.push(r.song);
            if (r.uncertain) uncertain.push({ title: track.title, artist: track.artist, reason: 'Might be a different version (live, remix or another cut)' });
          } else {
            missing.push({ title: track.title, artist: track.artist, reason: r.reason ?? 'Not found on YouTube' });
          }
        });
        next += batch.length;
        setProgress({ done: next, total: tracks.length });
      }
      overLimit = tracks.length - next;
    }

    const playlistName = (read.name || 'Imported playlist').slice(0, 32);
    if (songs.length === 0) {
      setSummary({ playlistName, saved: 0, missing, uncertain, overLimit });
      setPhase('idle');
      return;
    }

    setPhase('saving');
    const saved = await savePlaylistImport(read.name ?? '', songs);
    if (saved.error || !saved.playlist) return fail(saved.error ?? 'Couldn’t save the playlist.');

    setSummary({ playlistName: saved.playlist.name, saved: saved.saved ?? songs.length, missing, uncertain, overLimit });
    setLink('');
    setPhase('idle');
    onImported();
  };

  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="flex flex-col gap-2 border-t-[1.5px] border-ink/10 pt-4">
      <div className="text-[9px] uppercase tracking-widest font-mono text-ink-soft/70 font-bold">
        Import from Spotify or YouTube Music
      </div>

      <form onSubmit={run} className="flex gap-2">
        <input
          type="text"
          inputMode="url"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="Paste a playlist link"
          maxLength={300}
          disabled={busy || disabled}
          aria-label="Playlist link"
          className="flex-1 min-w-0 bg-paper border-[2px] border-ink rounded-lg px-3 py-2 text-base sm:text-sm font-mono focus:outline-none focus:ring-2 focus:ring-teal-2 disabled:opacity-50"
        />
        <Button type="submit" variant="primary" className="px-3" disabled={busy || disabled || !link.trim()} aria-label="Import playlist">
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} strokeWidth={3} />}
        </Button>
      </form>

      {disabled && (
        <p className="text-[10px] font-mono text-ink-soft">Delete a playlist to make room for an import.</p>
      )}

      {busy && (
        <div className="flex flex-col gap-1.5" role="status">
          <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-ink-soft">
            <span>
              {phase === 'reading' && 'Reading playlist…'}
              {phase === 'matching' && `Finding songs on YouTube… ${progress.done}/${progress.total}`}
              {phase === 'saving' && 'Saving playlist…'}
            </span>
            {phase !== 'saving' && (
              <button type="button" onClick={() => { cancelRef.current = true; setPhase('idle'); }} className="font-bold underline hover:text-ink">
                Cancel
              </button>
            )}
          </div>
          {phase === 'matching' && (
            <div className="h-2 rounded-full border-[1.5px] border-ink bg-paper overflow-hidden">
              <div className="h-full bg-coral transition-[width] duration-300" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}

      {error && <div className="bg-pink border-2 border-ink p-2 rounded text-xs text-center">{error}</div>}

      {summary && !busy && (
        <div className="bg-cream/60 border-2 border-ink rounded-xl p-3 flex flex-col gap-2" role="status">
          <div className="text-xs font-mono font-bold">
            {summary.saved > 0
              ? `Imported ${summary.saved} song${summary.saved === 1 ? '' : 's'} into “${summary.playlistName}”`
              : 'None of the songs could be imported'}
          </div>

          {summary.overLimit > 0 && (
            <p className="text-[10px] font-mono text-ink-soft leading-snug">
              {summary.overLimit} more song{summary.overLimit === 1 ? '' : 's'} weren’t imported because a playlist holds up to {MAX_SONGS_PER_PLAYLIST}.
            </p>
          )}

          {summary.missing.length > 0 && (
            <details open>
              <summary className="cursor-pointer text-[11px] font-mono font-bold">
                {summary.missing.length} song{summary.missing.length === 1 ? '' : 's'} couldn’t be imported
              </summary>
              <SongList songs={summary.missing} />
            </details>
          )}

          {summary.uncertain.length > 0 && (
            <details>
              <summary className="cursor-pointer text-[11px] font-mono font-bold">
                {summary.uncertain.length} might be a different version
              </summary>
              <SongList songs={summary.uncertain} />
            </details>
          )}

          <Button type="button" variant="secondary" className="w-full py-1.5" onClick={() => setSummary(null)}>
            Done
          </Button>
        </div>
      )}
    </div>
  );
}
