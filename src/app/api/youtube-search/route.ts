import { NextRequest, NextResponse } from 'next/server';
import { searchYouTube, filterEmbeddable } from '@/utils/youtubeSearch';

/**
 * YouTube Video Search API Route
 *
 * Uses multiple strategies to find YouTube video IDs:
 * 1. Invidious API instances (raced in parallel for speed)
 * 2. YouTube HTML scraping as final fallback
 *
 * Flow: iTunes search → user picks song → this route finds YouTube video ID → IFrame API plays it
 */

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const query = searchParams.get('q');

  if (!query) {
    return NextResponse.json(
      { error: 'Missing query parameter "q"' },
      { status: 400 }
    );
  }

  try {
    const results = await searchYouTube(query);

    if (results.length === 0) {
      return NextResponse.json(
        { error: 'No videos found', results: [] },
        { status: 404 }
      );
    }

    const embeddable = await filterEmbeddable(results);
    return NextResponse.json({ results: embeddable.length > 0 ? embeddable : results });
  } catch (err) {
    console.error('YouTube search error:', err);
    return NextResponse.json(
      { error: 'Search failed', results: [] },
      { status: 500 }
    );
  }
}
