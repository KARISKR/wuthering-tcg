// functions/api/x-feed.ts
// 【공식】UCP 카드 게임(@ucp_cardgame) 최신 X 게시글 조회 및 D1 캐시 API

interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  error?: string;
}

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run<T = unknown>(): Promise<D1Result<T>>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

interface Env {
  DB?: D1Database;
  ADMIN_KEY?: string;
}

export interface XFeedPost {
  id: string;
  handle: string;
  authorName: string;
  text: string;
  url: string;
  createdAt: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  mediaType?: 'photo' | 'video';
  videoUrl?: string;
  isPinned?: boolean;
}

interface MediaExtractResult {
  mediaUrl?: string;
  mediaUrls?: string[];
  mediaType?: 'photo' | 'video';
  videoUrl?: string;
}

interface RawMediaItem {
  type?: string;
  media_url_https?: string;
  video_info?: {
    variants?: Array<{ content_type?: string; url?: string; bitrate?: number }>;
  };
}

function pickBestMp4Url(
  variants?: Array<{ content_type?: string; type?: string; url?: string; src?: string; bitrate?: number }>
): string | undefined {
  if (!Array.isArray(variants) || variants.length === 0) return undefined;
  const mp4s = variants
    .map((v) => ({
      mime: v.content_type || v.type || '',
      url: v.url || v.src || '',
      bitrate: typeof v.bitrate === 'number' ? v.bitrate : 0,
    }))
    .filter((v) => v.url && v.mime.toLowerCase().includes('mp4'));
  if (mp4s.length === 0) return undefined;
  mp4s.sort((a, b) => b.bitrate - a.bitrate);
  return mp4s[0].url;
}

function extractMediaFromItems(items?: RawMediaItem[]): MediaExtractResult {
  if (!Array.isArray(items) || items.length === 0) return {};

  for (const item of items) {
    const isVideoType = item?.type === 'video' || item?.type === 'animated_gif';
    const mp4Url = pickBestMp4Url(item?.video_info?.variants);
    if (isVideoType || mp4Url) {
      if (mp4Url) {
        return {
          mediaType: 'video',
          videoUrl: mp4Url,
          ...(item.media_url_https ? { mediaUrl: item.media_url_https } : {}),
        };
      }
    }
  }

  const photoUrls = Array.from(
    new Set(
      items
        .map((item) => item?.media_url_https)
        .filter((u): u is string => typeof u === 'string' && u.length > 0)
    )
  );
  if (photoUrls.length > 0) {
    return {
      mediaType: 'photo',
      mediaUrls: photoUrls,
      mediaUrl: photoUrls[0],
    };
  }
  return {};
}

const DEFAULT_HANDLE = 'ucp_cardgame';
const CACHE_TTL_MS = 20 * 60 * 1000; // 20분 캐시 (X syndication 레이트리밋 방지)

const FALLBACK_POST: XFeedPost = {
  id: '2136379579766096296',
  handle: DEFAULT_HANDLE,
  authorName: '【공식】UCP 카드 게임',
  text: '방랑자 여러분,\n『명조: 배틀』 부스터 팩 제2탄의 상품 정보를 오늘 공개합니다!\n\n#명조 #명조배틀 #명조TCG #TCG #카드게임',
  url: `https://x.com/${DEFAULT_HANDLE}/status/2136379579766096296`,
  createdAt: '2026-12-25T08:32:38.000Z',
  mediaType: 'photo',
  mediaUrl: 'https://pbs.twimg.com/media/HaXx0s7a4AAYo1u.jpg?name=medium',
  mediaUrls: ['https://pbs.twimg.com/media/HaXx0s7a4AAYo1u.jpg?name=orig'],
};

const FX_USER_AGENT = 'WutheringTCG/1.0 (+https://wuthering-tcg.xyz)';

function computeSyndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

/** 단건 트윗 ID로 fxtwitter / syndication tweet-result 조회 (관리자 URL 등록·갱신용) */
export async function fetchTweetById(tweetId: string, handle = DEFAULT_HANDLE): Promise<XFeedPost | null> {
  const cleanId = tweetId.replace(/\D/g, '');
  if (!cleanId) return null;

  try {
    const r = await fetch(`https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${cleanId}`, {
      headers: {
        'User-Agent': FX_USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (r.ok) {
      const data = (await r.json()) as {
        tweet?: {
          id?: string;
          url?: string;
          text?: string;
          created_at?: string;
          author?: { name?: string; screen_name?: string };
          media?: {
            videos?: Array<{ url?: string; thumbnail_url?: string; type?: string }>;
            photos?: Array<{ url?: string }>;
            all?: Array<{ url?: string; thumbnail_url?: string; type?: string }>;
          };
        };
      };
      const tw = data?.tweet;
      if (tw?.id && tw?.text) {
        const allItems = Array.isArray(tw.media?.all) ? tw.media.all : [];
        const videoItem =
          tw.media?.videos?.[0] ||
          allItems.find((m) => m.type === 'video' || m.type === 'gif');
        const photoUrls = (
          tw.media?.photos?.length
            ? tw.media.photos.map((p) => p.url)
            : allItems.filter((m) => m.type === 'photo').map((m) => m.url)
        ).filter((u): u is string => typeof u === 'string' && u.length > 0);

        let mediaFields: MediaExtractResult = {};
        if (videoItem?.url) {
          const poster = videoItem.thumbnail_url || photoUrls[0];
          mediaFields = {
            mediaType: 'video',
            videoUrl: videoItem.url,
            ...(poster ? { mediaUrl: poster } : {}),
          };
        } else if (photoUrls.length > 0) {
          mediaFields = {
            mediaType: 'photo',
            mediaUrls: photoUrls,
            mediaUrl: photoUrls[0],
          };
        }

        return {
          id: String(tw.id),
          handle: tw.author?.screen_name || handle,
          authorName: tw.author?.name || FALLBACK_POST.authorName,
          text: String(tw.text).trim(),
          url: tw.url || `https://x.com/${handle}/status/${tw.id}`,
          createdAt: tw.created_at ? new Date(tw.created_at).toISOString() : new Date().toISOString(),
          ...mediaFields,
        };
      }
    }
  } catch {
    // fxtwitter 실패 시 tweet-result 폴백
  }

  try {
    const token = computeSyndicationToken(cleanId);
    const r = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${cleanId}&lang=ko&token=${token}`, {
      headers: { 'User-Agent': FX_USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      const tw = (await r.json()) as {
        id_str?: string;
        text?: string;
        created_at?: string;
        user?: { name?: string; screen_name?: string };
        video?: {
          poster?: string;
          variants?: Array<{ type?: string; src?: string; bitrate?: number }>;
        };
        photos?: Array<{ url?: string }>;
        mediaDetails?: RawMediaItem[];
        entities?: { media?: RawMediaItem[] };
      };
      if (tw?.id_str && tw?.text) {
        const sn = tw.user?.screen_name || handle;
        let mediaFields: MediaExtractResult = {};

        const directVideoUrl = pickBestMp4Url(tw.video?.variants);
        if (tw.video && directVideoUrl) {
          const poster =
            tw.video.poster ||
            tw.mediaDetails?.[0]?.media_url_https ||
            tw.photos?.[0]?.url ||
            tw.entities?.media?.[0]?.media_url_https;
          mediaFields = {
            mediaType: 'video',
            videoUrl: directVideoUrl,
            ...(poster ? { mediaUrl: poster } : {}),
          };
        } else {
          const fromDetails = extractMediaFromItems(tw.mediaDetails);
          if (fromDetails.mediaUrl || fromDetails.videoUrl) {
            mediaFields = fromDetails;
          } else if (Array.isArray(tw.photos) && tw.photos.length > 0) {
            const photoUrls = tw.photos
              .map((p) => p.url)
              .filter((u): u is string => typeof u === 'string' && u.length > 0);
            if (photoUrls.length > 0) {
              mediaFields = {
                mediaType: 'photo',
                mediaUrls: photoUrls,
                mediaUrl: photoUrls[0],
              };
            }
          } else {
            mediaFields = extractMediaFromItems(tw.entities?.media);
          }
        }

        return {
          id: String(tw.id_str),
          handle: sn,
          authorName: tw.user?.name || FALLBACK_POST.authorName,
          text: String(tw.text).replace(/\s*https:\/\/t\.co\/\w+\s*$/g, '').trim(),
          url: `https://x.com/${sn}/status/${tw.id_str}`,
          createdAt: tw.created_at ? new Date(tw.created_at).toISOString() : new Date().toISOString(),
          ...mediaFields,
        };
      }
    }
  } catch {
    // 무시
  }
  return null;
}

/** X syndication HTML에서 __NEXT_DATA__ JSON을 파싱해 최신 게시글 1건 추출 */
export function parseLatestTweetFromSyndicationHtml(html: string, handle = DEFAULT_HANDLE): XFeedPost | null {
  const marker = '__NEXT_DATA__';
  const markerIdx = html.indexOf(marker);
  if (markerIdx < 0) return null;
  const start = html.indexOf('>', markerIdx);
  const end = html.indexOf('</script>', start);
  if (start < 0 || end < 0) return null;

  try {
    const parsed = JSON.parse(html.slice(start + 1, end));
    const entries = parsed?.props?.pageProps?.timeline?.entries;
    if (!Array.isArray(entries)) return null;

    const tweets: Array<{
      id_str?: string;
      full_text?: string;
      text?: string;
      created_at?: string;
      retweeted_status?: unknown;
      user?: { name?: string; screen_name?: string };
      entities?: { media?: RawMediaItem[] };
      extended_entities?: { media?: RawMediaItem[] };
    }> = [];

    for (const ent of entries) {
      const tw = ent?.content?.tweet;
      if (!tw || typeof tw !== 'object' || !tw.id_str) continue;
      tweets.push(tw);
    }
    if (tweets.length === 0) return null;

    // 날짜 내림차순 정렬 (고정 트윗이 맨 위에 오더라도 실제 가장 최신 게시글 우선)
    tweets.sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      return tb - ta;
    });

    const latest = tweets[0];
    const rawText = String(latest.full_text || latest.text || '');
    // 트윗 끝의 https://t.co/... 미디어 단축 링크 제거 및 줄바꿈 정리
    const cleanText = rawText.replace(/\s*https:\/\/t\.co\/\w+\s*$/g, '').trim();
    const screenName = latest.user?.screen_name || handle;
    const mediaFields = extractMediaFromItems([
      ...(Array.isArray(latest.extended_entities?.media) ? latest.extended_entities.media : []),
      ...(Array.isArray(latest.entities?.media) ? latest.entities.media : []),
    ]);

    return {
      id: String(latest.id_str),
      handle: screenName,
      authorName: latest.user?.name || FALLBACK_POST.authorName,
      text: cleanText || FALLBACK_POST.text,
      url: `https://x.com/${screenName}/status/${latest.id_str}`,
      createdAt: latest.created_at ? new Date(latest.created_at).toISOString() : new Date().toISOString(),
      ...mediaFields,
    };
  } catch {
    return null;
  }
}

async function ensureXFeedTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS x_feed_cache (
        handle TEXT PRIMARY KEY,
        post_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      )`
    )
    .run();
}

export const onRequest: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
    'Cache-Control': 'public, max-age=120',
  });

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const url = new URL(request.url);
  const rawHandle = (url.searchParams.get('handle') || DEFAULT_HANDLE).replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '');
  const handle = rawHandle || DEFAULT_HANDLE;

  // 관리자 수동 갱신/고정 (POST)
  if (request.method === 'POST') {
    const adminKey = request.headers.get('X-Admin-Key')?.trim() || '';
    if (!env.ADMIN_KEY || adminKey !== env.ADMIN_KEY) {
      return new Response(JSON.stringify({ ok: false, error: '권한이 없습니다.' }), { status: 403, headers });
    }
    try {
      const body = (await request.json()) as Partial<XFeedPost>;
      const urlMatch = typeof body.url === 'string' ? body.url.match(/\/status\/(\d+)/) : null;
      const targetId = (typeof body.id === 'string' && body.id.trim()) || urlMatch?.[1] || '';
      const fetched = targetId ? await fetchTweetById(targetId, handle) : null;
      const bodyMediaUrls = Array.isArray(body.mediaUrls)
        ? body.mediaUrls.filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u))
        : undefined;
      const bodyMediaUrl = typeof body.mediaUrl === 'string' && /^https:\/\//.test(body.mediaUrl) ? body.mediaUrl : undefined;
      const bodyVideoUrl = typeof body.videoUrl === 'string' && /^https:\/\//.test(body.videoUrl) ? body.videoUrl : undefined;
      const bodyMediaType = body.mediaType === 'video' || body.mediaType === 'photo' ? body.mediaType : undefined;
      const post: XFeedPost = fetched
        ? { ...fetched, isPinned: body.isPinned ?? true }
        : {
            id: targetId,
            handle,
            authorName: typeof body.authorName === 'string' && body.authorName.trim() ? body.authorName.trim() : FALLBACK_POST.authorName,
            text: typeof body.text === 'string' && body.text.trim() ? body.text.trim().slice(0, 600) : FALLBACK_POST.text,
            url: targetId
              ? `https://x.com/${handle}/status/${targetId}`
              : typeof body.url === 'string' && /^https:\/\/(x|twitter)\.com\//.test(body.url.trim())
                ? body.url.trim()
                : `https://x.com/${handle}`,
            createdAt: typeof body.createdAt === 'string' && body.createdAt ? body.createdAt : new Date().toISOString(),
            ...(bodyMediaUrl ? { mediaUrl: bodyMediaUrl } : {}),
            ...(bodyMediaUrls && bodyMediaUrls.length > 0 ? { mediaUrls: bodyMediaUrls } : {}),
            ...(bodyMediaType ? { mediaType: bodyMediaType } : {}),
            ...(bodyVideoUrl ? { videoUrl: bodyVideoUrl } : {}),
            isPinned: Boolean(body.isPinned),
          };
      if (env.DB) {
        await ensureXFeedTable(env.DB);
        await env.DB.prepare(
          `INSERT INTO x_feed_cache (handle, post_json, fetched_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(handle) DO UPDATE SET post_json = excluded.post_json, fetched_at = excluded.fetched_at`
        )
          .bind(handle, JSON.stringify(post), new Date().toISOString())
          .run();
      }
      return new Response(JSON.stringify({ ok: true, source: 'admin', post }), { status: 200, headers });
    } catch {
      return new Response(JSON.stringify({ ok: false, error: '잘못된 요청 형식입니다.' }), { status: 400, headers });
    }
  }

  // 1) D1 캐시 확인
  let cachedPost: XFeedPost | null = null;
  let cacheAgeMs = Infinity;

  if (env.DB) {
    try {
      await ensureXFeedTable(env.DB);
      const row = await env.DB.prepare('SELECT post_json, fetched_at FROM x_feed_cache WHERE handle = ?1')
        .bind(handle)
        .first<{ post_json: string; fetched_at: string }>();
      if (row?.post_json) {
        cachedPost = JSON.parse(row.post_json) as XFeedPost;
        cacheAgeMs = Date.now() - Date.parse(row.fetched_at || '');
        if (cachedPost.isPinned && cachedPost.id && !cachedPost.mediaUrl && !cachedPost.videoUrl) {
          const backfilled =
            (await fetchTweetById(cachedPost.id, handle)) ||
            (cachedPost.id === FALLBACK_POST.id ? FALLBACK_POST : null);
          if (backfilled && (backfilled.mediaUrl || backfilled.videoUrl)) {
            cachedPost = {
              ...cachedPost,
              authorName: backfilled.authorName || cachedPost.authorName,
              text: backfilled.text || cachedPost.text,
              url: backfilled.url || cachedPost.url,
              createdAt: backfilled.createdAt || cachedPost.createdAt,
              ...(backfilled.mediaUrl ? { mediaUrl: backfilled.mediaUrl } : {}),
              ...(backfilled.mediaUrls ? { mediaUrls: backfilled.mediaUrls } : {}),
              ...(backfilled.mediaType ? { mediaType: backfilled.mediaType } : {}),
              ...(backfilled.videoUrl ? { videoUrl: backfilled.videoUrl } : {}),
              isPinned: true,
            };
            try {
              await env.DB.prepare(
                `INSERT INTO x_feed_cache (handle, post_json, fetched_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(handle) DO UPDATE SET post_json = excluded.post_json, fetched_at = excluded.fetched_at`
              )
                .bind(handle, JSON.stringify(cachedPost), new Date().toISOString())
                .run();
            } catch {
              // 백필 캐시 저장 실패 무시
            }
          }
        }
        if (cachedPost.isPinned || (Number.isFinite(cacheAgeMs) && cacheAgeMs < CACHE_TTL_MS)) {
          return new Response(JSON.stringify({ ok: true, source: 'cache', post: cachedPost }), { status: 200, headers });
        }
      }
    } catch {
      // D1 조회 실패 시 실시간 조회로 폴백
    }
  }

  // 2) X syndication 엔드포인트에서 최신 게시글 조회 시도
  try {
    const resp = await fetch(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (resp.ok) {
      const html = await resp.text();
      const livePost = parseLatestTweetFromSyndicationHtml(html, handle);
      const minId = cachedPost?.id || FALLBACK_POST.id;
      const isNewerOrEqual =
        livePost &&
        (!minId || !/^\d+$/.test(livePost.id) || !/^\d+$/.test(minId) || BigInt(livePost.id) >= BigInt(minId));
      if (livePost && isNewerOrEqual) {
        if (env.DB) {
          try {
            await ensureXFeedTable(env.DB);
            await env.DB.prepare(
              `INSERT INTO x_feed_cache (handle, post_json, fetched_at)
               VALUES (?1, ?2, ?3)
               ON CONFLICT(handle) DO UPDATE SET post_json = excluded.post_json, fetched_at = excluded.fetched_at`
            )
              .bind(handle, JSON.stringify(livePost), new Date().toISOString())
              .run();
          } catch {
            // 캐시 저장 실패 무시
          }
        }
        return new Response(JSON.stringify({ ok: true, source: 'live', post: livePost }), { status: 200, headers });
      }
    }
  } catch {
    // 네트워크/타임아웃 시 캐시 또는 기본 폴백 사용
  }

  // 3) 레이트리밋/오류 시 이전 D1 캐시 또는 기본 안내 카드 반환
  if (cachedPost) {
    return new Response(JSON.stringify({ ok: true, source: 'stale-cache', post: cachedPost }), { status: 200, headers });
  }

  return new Response(
    JSON.stringify({
      ok: true,
      source: 'fallback',
      post: handle === DEFAULT_HANDLE ? FALLBACK_POST : { ...FALLBACK_POST, id: '', handle, url: `https://x.com/${handle}` },
    }),
    { status: 200, headers }
  );
};
