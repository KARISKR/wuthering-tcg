import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseLatestTweetFromSyndicationHtml, onRequest } from '../functions/api/x-feed';

describe('X feed API (/api/x-feed)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses the newest tweet from __NEXT_DATA__ and strips trailing t.co link', () => {
    const mockNextData = {
      props: {
        pageProps: {
          timeline: {
            entries: [
              {
                content: {
                  tweet: {
                    id_str: '111111111111',
                    created_at: 'Mon Nov 10 09:00:00 +0000 2026',
                    full_text: '이전 고정 트윗입니다 https://t.co/old123',
                    user: { name: '【공식】UCP 카드 게임', screen_name: 'ucp_cardgame' },
                  },
                },
              },
              {
                content: {
                  tweet: {
                    id_str: '222222222222',
                    created_at: 'Thu Nov 19 12:00:00 +0000 2026',
                    full_text: '신규 부스터 팩 카드 공개 안내! https://t.co/new456',
                    user: { name: '【공식】UCP 카드 게임', screen_name: 'ucp_cardgame' },
                    entities: {
                      media: [{ media_url_https: 'https://pbs.twimg.com/media/sample.jpg' }],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    };
    const html = `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(mockNextData)}</script></body></html>`;

    const post = parseLatestTweetFromSyndicationHtml(html);
    expect(post).not.toBeNull();
    expect(post!.id).toBe('222222222222');
    expect(post!.text).toBe('신규 부스터 팩 카드 공개 안내!');
    expect(post!.url).toBe('https://x.com/ucp_cardgame/status/222222222222');
    expect(post!.mediaUrl).toBe('https://pbs.twimg.com/media/sample.jpg');
    expect(post!.mediaType).toBe('photo');
    expect(post!.mediaUrls).toEqual(['https://pbs.twimg.com/media/sample.jpg']);
  });

  it('extracts video (highest-bitrate mp4 + poster) and multiple photos from extended_entities.media', () => {
    const videoNextData = {
      props: {
        pageProps: {
          timeline: {
            entries: [
              {
                content: {
                  tweet: {
                    id_str: '333333333333',
                    created_at: 'Fri Nov 20 10:00:00 +0000 2026',
                    full_text: '신규 PV 공개! https://t.co/vid123',
                    user: { name: '【공식】UCP 카드 게임', screen_name: 'ucp_cardgame' },
                    extended_entities: {
                      media: [
                        {
                          type: 'video',
                          media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg',
                          video_info: {
                            variants: [
                              { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/playlist.m3u8' },
                              { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/low.mp4' },
                              { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/high.mp4' },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    };
    const videoHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(videoNextData)}</script></body></html>`;
    const videoPost = parseLatestTweetFromSyndicationHtml(videoHtml);
    expect(videoPost).not.toBeNull();
    expect(videoPost!.mediaType).toBe('video');
    expect(videoPost!.videoUrl).toBe('https://video.twimg.com/high.mp4');
    expect(videoPost!.mediaUrl).toBe('https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg');

    const photosNextData = {
      props: {
        pageProps: {
          timeline: {
            entries: [
              {
                content: {
                  tweet: {
                    id_str: '444444444444',
                    created_at: 'Sat Nov 21 10:00:00 +0000 2026',
                    full_text: '멀티 포토 안내 https://t.co/pho123',
                    user: { name: '【공식】UCP 카드 게임', screen_name: 'ucp_cardgame' },
                    extended_entities: {
                      media: [
                        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/one.jpg' },
                        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/two.jpg' },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    };
    const photosHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(photosNextData)}</script></body></html>`;
    const photosPost = parseLatestTweetFromSyndicationHtml(photosHtml);
    expect(photosPost).not.toBeNull();
    expect(photosPost!.mediaType).toBe('photo');
    expect(photosPost!.mediaUrl).toBe('https://pbs.twimg.com/media/one.jpg');
    expect(photosPost!.mediaUrls).toEqual([
      'https://pbs.twimg.com/media/one.jpg',
      'https://pbs.twimg.com/media/two.jpg',
    ]);
  });

  it('returns fallback cleanly when syndication is rate-limited and no D1 cache exists', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Rate limit exceeded', { status: 429 }))
    );

    const res = await onRequest({
      request: new Request('https://example.com/api/x-feed'),
      env: {},
    } as unknown as Parameters<typeof onRequest>[0]);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; source: string; post: { id: string; handle: string; url: string } };
    expect(body.ok).toBe(true);
    expect(body.source).toBe('fallback');
    expect(body.post.handle).toBe('ucp_cardgame');
    expect(body.post.id).toBe('2136379579766096296');
    expect(body.post.url).toBe('https://x.com/ucp_cardgame/status/2136379579766096296');
  });
});
