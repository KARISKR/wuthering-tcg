import React, { useState, useEffect, Suspense, lazy } from 'react';
import DOMPurify from 'dompurify';
import { BgmPlayer } from './BgmPlayer';
import { CURRENT_GAME_VERSION } from '../data/gameVersion';
import type { CustomDeckConfig } from '../types/tcg';
import { useVisitorStats } from '../utils/visitorStats';
import { getAdminKey } from '../utils/feedbackManager';
import { roomDirectoryService } from '../services/roomDirectoryService';
import type { AiLevel } from '../engine/aiPlayer';

const DeckSelectModal = lazy(() => import('./DeckSelectModal').then((m) => ({ default: m.DeckSelectModal })));
const OfficialManualModal = lazy(() => import('./OfficialManualModal').then((m) => ({ default: m.OfficialManualModal })));
const CardCatalogModal = lazy(() => import('./CardCatalogModal').then((m) => ({ default: m.CardCatalogModal })));
const VideoGuideModal = lazy(() => import('./VideoGuideModal').then((m) => ({ default: m.VideoGuideModal })));
const PatchNotesModal = lazy(() => import('./PatchNotesModal').then((m) => ({ default: m.PatchNotesModal })));
const SfxGuideModal = lazy(() => import('./SfxGuideModal').then((m) => ({ default: m.SfxGuideModal })));
const CommunityDeckModal = lazy(() => import('./CommunityDeckModal').then((m) => ({ default: m.CommunityDeckModal })));
const BattleReplayModal = lazy(() => import('./BattleReplayModal').then((m) => ({ default: m.BattleReplayModal })));
const InteractiveTutorialModal = lazy(() => import('./InteractiveTutorialModal').then((m) => ({ default: m.InteractiveTutorialModal })));
const MultiplayerLobbyModal = lazy(() => import('./MultiplayerLobbyModal').then((m) => ({ default: m.MultiplayerLobbyModal })));
const AppInstallModal = lazy(() => import('./AppInstallModal').then((m) => ({ default: m.AppInstallModal })));
const OfflinePackModal = lazy(() => import('./OfflinePackSection').then((m) => ({ default: m.OfflinePackModal })));
const AttackFxStudioModal = lazy(() => import('./attackMotions/AttackFxStudioModal').then((m) => ({ default: m.AttackFxStudioModal })));
import type { MultiplayerRole } from '../types/multiplayer';
import {
  ChevronRight,
  Volume2,
  Sliders,
  Sparkles,
  Download,
  HardDriveDownload,
  X,
  ExternalLink,
} from 'lucide-react';

import { BattleReplayData } from '../utils/replayManager';
import {
  LobbyLayoutEditor,
  loadLobbyLayout,
  saveLobbyLayout,
  DEFAULT_LOBBY_LAYOUT,
  type LobbyLayoutConfig,
} from './LobbyLayoutEditor';

interface LobbyNoticeSummary {
  id: string;
  title: string;
  contact?: string;
  createdAt: string;
  commentCount?: number;
  content?: string;
}

interface LobbyXFeedPost {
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
}

const LOBBY_NOTICE_CACHE_KEY = 'wuthering_lobby_notice_cache_v1';
const LOBBY_X_FEED_CACHE_KEY = 'wuthering_x_feed_cache_v6';
const DEFAULT_X_FEED_POST: LobbyXFeedPost = {
  id: '2136379579766096296',
  handle: 'ucp_cardgame',
  authorName: '【공식】UCP 카드 게임',
  text: '방랑자 여러분,\n『명조: 배틀』 부스터 팩 제2탄의 상품 정보를 오늘 공개합니다!\n\n#명조 #명조배틀 #명조TCG #TCG #카드게임',
  url: 'https://x.com/ucp_cardgame/status/2136379579766096296',
  createdAt: '2026-12-25T08:32:38.000Z',
  mediaType: 'photo',
  mediaUrl: 'https://pbs.twimg.com/media/HaXx0s7a4AAYo1u.jpg?name=medium',
  mediaUrls: ['https://pbs.twimg.com/media/HaXx0s7a4AAYo1u.jpg?name=orig'],
};
// [로비 개편 2026-11] 튜토리얼을 한 번 시작하거나 안내를 닫았는지
const TUTORIAL_SEEN_KEY = 'wtcg_tutorial_seen';

// 공지 본문 간단 정리 (기존 로비 패널과 같은 규칙)
// 위험한 태그·속성 제거는 DOMPurify가 맡는다 (예전 정규식은 따옴표 없는 onerror= 를 통과시켰다)
export const sanitizeNotice = (raw: string) =>
  DOMPurify.sanitize(
    raw
      .replace(/\r\n/g, '\n')
      .replace(/!\[(.*?)\]\((.*?)\)/g, '<img src="$2" alt="$1" class="my-1.5 rounded-lg max-h-24 object-contain" />')
      .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
  );

interface LobbyProps {
  onStartGame: (
    mode: 'AI' | 'SOLO_DUAL',
    myDeck?: CustomDeckConfig,
    opponentDeck?: CustomDeckConfig,
    aiLevel?: AiLevel
  ) => void;
  onStartMultiplayerMatch?: (role: MultiplayerRole, myDeck?: CustomDeckConfig | null, opponentDeck?: CustomDeckConfig | null) => void;
  onOpenDeckBuilder: () => void;
  onOpenBoard?: (postId?: string) => void;
  onStartTutorial?: () => void;
  onStartBattleWithCustomDeck?: (deck: CustomDeckConfig) => void;
  onPlayBattleReplay?: (replay: BattleReplayData) => void;
}

export const Lobby: React.FC<LobbyProps> = ({
  onStartGame,
  onStartMultiplayerMatch,
  onOpenDeckBuilder,
  onOpenBoard,
  onStartTutorial,
  onStartBattleWithCustomDeck,
  onPlayBattleReplay,
}) => {
  const [isManualOpen, setIsManualOpen] = useState(false);
  const [isVideoOpen, setIsVideoOpen] = useState(false);
  const [isCatalogOpen, setIsCatalogOpen] = useState(false);
  const [isPatchNotesOpen, setIsPatchNotesOpen] = useState(false);
  const [isInteractiveTutorialOpen, setIsInteractiveTutorialOpen] = useState(false);
  const [isSfxGuideOpen, setIsSfxGuideOpen] = useState(false);
  const [isAppInstallOpen, setIsAppInstallOpen] = useState(false);
  const [isDataPackOpen, setIsDataPackOpen] = useState(false);
  const [isCommunityDeckOpen, setIsCommunityDeckOpen] = useState(false);
  const [isMultiplayerModalOpen, setIsMultiplayerModalOpen] = useState(false);
  const [latestNotice, setLatestNotice] = useState<LobbyNoticeSummary | null>(() => {
    try {
      const raw = localStorage.getItem(LOBBY_NOTICE_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed?.latestNotice || null;
    } catch {
      return null;
    }
  });
  const [hasNewBoardPosts, setHasNewBoardPosts] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(LOBBY_NOTICE_CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      return Boolean(parsed?.hasNewBoardPosts);
    } catch {
      return false;
    }
  });
  const [xFeedPost, setXFeedPost] = useState<LobbyXFeedPost>(() => {
    try {
      const raw = localStorage.getItem(LOBBY_X_FEED_CACHE_KEY);
      if (!raw) return DEFAULT_X_FEED_POST;
      const parsed = JSON.parse(raw);
      return parsed?.url && parsed?.text ? parsed : DEFAULT_X_FEED_POST;
    } catch {
      return DEFAULT_X_FEED_POST;
    }
  });
  const [isXMediaModalOpen, setIsXMediaModalOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<'notice' | 'x'>('notice');

  useEffect(() => {
    let cancelled = false;

    // 초기 로딩 대역폭 경합 방지를 위해 브라우저 유휴 시점에 백그라운드로 공지사항 & 공식 X 최신 글 로드
    const fetchNotice = () => {
      fetch('/api/community?type=board&lobby=1', {
        headers: { Accept: 'application/json' },
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          setLatestNotice(data.latestNotice || null);
          setHasNewBoardPosts(Boolean(data.hasNewBoardPosts));
          try {
            localStorage.setItem(LOBBY_NOTICE_CACHE_KEY, JSON.stringify(data));
          } catch {}
        })
        .catch(() => {});

      fetch('/api/x-feed', { headers: { Accept: 'application/json' } })
        .then((res) =>
          res.ok && res.headers.get('content-type')?.includes('application/json') ? res.json() : null
        )
        .then((data) => {
          if (cancelled || !data?.ok || !data?.post) return;
          setXFeedPost(data.post);
          try {
            localStorage.setItem(LOBBY_X_FEED_CACHE_KEY, JSON.stringify(data.post));
          } catch {}
        })
        .catch(() => {});
    };

    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      const handle = (window as any).requestIdleCallback(fetchNotice, { timeout: 3000 });
      return () => {
        cancelled = true;
        if ('cancelIdleCallback' in window) (window as any).cancelIdleCallback(handle);
      };
    } else {
      const timer = setTimeout(fetchNotice, 1200);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
  }, []);
  const [isReplayOpen, setIsReplayOpen] = useState(false);
  const [isFxStudioOpen, setIsFxStudioOpen] = useState(false);
  const [deckSelectMode, setDeckSelectMode] = useState<'AI' | 'SOLO_DUAL' | null>(null);
  const [isEditingLayout, setIsEditingLayout] = useState(false);
  const [layout, setLayout] = useState<LobbyLayoutConfig>(loadLobbyLayout);

  // 좌상단 명조배틀 로고 10회 클릭 시 개발자/화면편집 모드 활성화 (이스터에그)
  const [isDevMode, setIsDevMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('wuthering_dev_mode') === 'true';
    } catch {
      return false;
    }
  });
  const [devToastMessage, setDevToastMessage] = useState<string | null>(null);

  const handleLogoEasterEggClick = () => {
    const now = Date.now();
    const lastClick = (window as any).__lastLogoClick || 0;
    let count = (window as any).__logoClickCount || 0;

    // 3.5초 이내 연속 클릭 시 카운트 증가
    if (now - lastClick < 3500) {
      count += 1;
    } else {
      count = 1;
    }
    (window as any).__lastLogoClick = now;
    (window as any).__logoClickCount = count;

    if (count >= 10) {
      (window as any).__logoClickCount = 0;
      const nextMode = !isDevMode;
      setIsDevMode(nextMode);
      try {
        localStorage.setItem('wuthering_dev_mode', String(nextMode));
      } catch {}
      setDevToastMessage(
        nextMode
          ? '🛠️ 개발자 모드 활성화: [화면 편집] 및 [SFX] 도구가 표시됩니다!'
          : '🔒 개발자 모드가 비활성화되었습니다.'
      );
      setTimeout(() => setDevToastMessage(null), 3500);
    } else if (count >= 5) {
      setDevToastMessage(`🛠️ 개발자 도구 활성화까지 ${10 - count}회 남았습니다.`);
      setTimeout(() => setDevToastMessage(null), 1500);
    }
  };



  // 명조배틀 로고 마우스 휠 크기 조절
  const handleLogoWheel = (e: React.WheelEvent) => {
    if (!isEditingLayout) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.04 : -0.04;
    setLayout((prev) => {
      const nextScale = Math.max(0.5, Math.min(1.8, parseFloat((prev.logoScale + delta).toFixed(2))));
      const next = { ...prev, logoScale: nextScale };
      saveLobbyLayout(next);
      return next;
    });
  };

  // URL 해시 라우팅 지원 (각 모달 및 화면별 고유 URL 주소 제공)
  const setHash = (targetHash: string) => {
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  };

  const clearHash = () => {
    const hash = window.location.hash.toLowerCase().replace('#/', '#');
    if (
      hash === '#battle' ||
      hash === '#mode' ||
      hash === '#multiplayer' ||
      hash.startsWith('#multiplayer?') ||
      hash === '#card-gallery' ||
      hash === '#catalog' ||
      hash === '#gallery' ||
      hash === '#preset' ||
      hash === '#presets' ||
      hash === '#shared-decks' ||
      hash === '#shared' ||
      hash === '#community-decks' ||
      hash === '#replay' ||
      hash === '#replays' ||
      hash === '#rulebook' ||
      hash === '#manual' ||
      hash === '#faq' ||
      hash === '#guide' ||
      hash === '#video-guide' ||
      hash === '#tutorial' ||
      hash === '#interactive-tutorial' ||
      hash === '#patchnotes' ||
      hash === '#patch' ||
      hash === '#sfx' ||
      hash === '#fx' ||
      hash === '#fx-studio' ||
      hash === '#install' ||
      hash === '#app-install' ||
      hash === '#data'
    ) {
      history.pushState('', document.title, window.location.pathname + window.location.search);
    }
  };

  useEffect(() => {
    const syncHashToModals = () => {
      const hash = window.location.hash.toLowerCase().replace('#/', '#');
      if (hash === '#battle' || hash === '#mode') {
        setDeckSelectMode((prev) => prev ?? 'AI');
      } else {
        setDeckSelectMode(null);
      }
      setIsMultiplayerModalOpen(hash === '#multiplayer' || hash.startsWith('#multiplayer?') || hash.includes('room='));
      setIsCatalogOpen(hash === '#card-gallery' || hash === '#catalog' || hash === '#gallery');
      setIsCommunityDeckOpen(hash === '#shared-decks' || hash === '#shared' || hash === '#community-decks');
      setIsReplayOpen(hash === '#replay' || hash === '#replays');
      setIsManualOpen(hash === '#rulebook' || hash === '#manual' || hash === '#faq');
      setIsVideoOpen(hash === '#guide' || hash === '#video-guide');
      setIsInteractiveTutorialOpen(hash === '#tutorial' || hash === '#interactive-tutorial');
      setIsPatchNotesOpen(hash === '#patchnotes' || hash === '#patch');
      setIsSfxGuideOpen(hash === '#sfx');
      setIsFxStudioOpen(hash === '#fx' || hash === '#fx-studio');
      setIsAppInstallOpen(hash === '#install' || hash === '#app-install');
      setIsDataPackOpen(hash === '#data');
    };

    syncHashToModals();
    window.addEventListener('hashchange', syncHashToModals);
    return () => window.removeEventListener('hashchange', syncHashToModals);
  }, []);

  // [로비 개편 2026-11] 방문자 통계는 훅 하나만 사용 (훅마다 핑을 보내므로 한 곳에서만 호출)
  const visitor = useVisitorStats();

  // [로비 개편 2026-11] 튜토리얼 배너: 한 번 시작하거나 닫으면 메뉴 타일로만 남김
  const [tutorialSeen, setTutorialSeen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TUTORIAL_SEEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const markTutorialSeen = () => {
    setTutorialSeen(true);
    try {
      localStorage.setItem(TUTORIAL_SEEN_KEY, '1');
    } catch {}
  };
  const dismissTutorialBanner = () => markTutorialSeen();
  const startTutorial = () => {
    markTutorialSeen();
    if (onStartTutorial) {
      onStartTutorial();
    } else {
      setHash('#tutorial');
      setIsInteractiveTutorialOpen(true);
    }
  };

  // 게임 데이터(카드 그림·효과음·이펙트) 자동 받기: 첫 화면 로딩과 겹치지 않게 10초 뒤 시작, 로비를 떠나면(전투 등) 멈춘다
  useEffect(() => {
    let stop: (() => void) | null = null;
    let left = false;
    const timer = window.setTimeout(() => {
      import('../utils/offlinePack')
        .then((m) => {
          if (left) return;
          m.startAutoOfflinePack();
          stop = m.stopAutoOfflinePack;
        })
        .catch(() => {});
    }, 10000);
    return () => {
      left = true;
      window.clearTimeout(timer);
      stop?.();
    };
  }, []);

  // 멀티배틀 카드의 '대기 중인 방 N개'. 로비에 있을 때만 30초마다, 탭이 숨겨지면 건너뜀. 멀티 모달은 자체 폴링이 있어 그동안 멈춤
  const [waitingRoomCount, setWaitingRoomCount] = useState(0);
  useEffect(() => {
    if (isMultiplayerModalOpen) return;
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      roomDirectoryService.fetchRooms().then((rooms) => {
        if (alive) setWaitingRoomCount(rooms.filter((r) => r.status === 'WAITING').length);
      });
    };
    load();
    const timer = setInterval(load, 30000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [isMultiplayerModalOpen]);

  const openMultiplayer = () => {
    setHash('#multiplayer');
    setIsMultiplayerModalOpen(true);
  };
  const openNotice = () => {
    if (!onOpenBoard) return;
    if (latestNotice) onOpenBoard(latestNotice.id);
    else onOpenBoard();
  };
  const openPatchNotes = () => {
    setHash('#patchnotes');
    setIsPatchNotesOpen(true);
  };
  const openInstall = () => {
    setHash('#install');
    setIsAppInstallOpen(true);
  };

  const menuItems: { key: string; label: string; icon: string; fallbackIcon?: string; onClick: () => void; badge?: boolean }[] = [
    { key: 'deck', label: '내 덱', icon: '/images/menu_icons/deck-builder.webp?v=2', onClick: () => onOpenDeckBuilder() },
    { key: 'gallery', label: '카드 도감', icon: '/images/menu_icons/card-gallery.webp?v=2', fallbackIcon: '/images/menu_icons/deck-preset.webp', onClick: () => setHash('#card-gallery') },
    { key: 'board', label: '자유게시판', icon: '/images/menu_icons/board.webp?v=2', onClick: () => onOpenBoard && onOpenBoard(), badge: hasNewBoardPosts },
    { key: 'shared', label: '공유 덱', icon: '/images/menu_icons/shared-decks.webp?v=2', onClick: () => setHash('#shared-decks') },
    { key: 'replay', label: '리플레이', icon: '/images/menu_icons/replay.webp?v=2', onClick: () => setHash('#replay') },
    { key: 'rulebook', label: '룰북 & FAQ', icon: '/images/menu_icons/rulebook.webp?v=2', onClick: () => setHash('#rulebook') },
    { key: 'video', label: '영상 가이드', icon: '/images/menu_icons/video-guide.webp?v=2', onClick: () => setHash('#guide') },
    { key: 'tutorial', label: '튜토리얼', icon: '/images/menu_icons/tutorial.webp?v=2', fallbackIcon: '/images/tutorial/abby_guide.webp', onClick: startTutorial },
  ];

  type CardVariant = 'desktop' | 'mobile' | 'short';
  const CARD_SIZE: Record<CardVariant, { box: string; title: string; sub: string; badge: string }> = {
    desktop: { box: 'h-[260px] lg:h-[296px] 2xl:h-[344px] lg:[@media(max-height:760px)]:h-[268px] p-5 lg:p-6 rounded-[18px]', title: 'text-4xl lg:text-[42px]', sub: 'text-sm', badge: 'text-[11px] px-2.5 py-1' },
    mobile: { box: 'h-[132px] p-3 rounded-2xl', title: 'text-[21px]', sub: 'text-[11px]', badge: 'text-[10px] px-2 py-0.5' },
    short: { box: 'h-[148px] p-3.5 rounded-2xl', title: 'text-2xl', sub: 'text-xs', badge: 'text-[10px] px-2 py-0.5' },
  };

  const renderSingleCard = (variant: CardVariant) => {
    const s = CARD_SIZE[variant];
    return (
      <button
        onClick={() => {
          setHash('#battle');
          setDeckSelectMode((prev) => prev ?? 'AI');
        }}
        className={`group relative overflow-hidden ${s.box} border-2 border-amber-400 shadow-[0_0_28px_rgba(245,158,11,0.3)] hover:shadow-[0_0_40px_rgba(245,158,11,0.5)] hover:-translate-y-0.5 flex flex-col justify-between text-left cursor-pointer transition active:scale-[0.98]`}
      >
        <span
          className="absolute inset-0 bg-cover transition-transform duration-700 group-hover:scale-105"
          style={{ backgroundImage: `url('/images/bg-battle-rovers.webp')`, backgroundPosition: 'center 12%' }}
        />
        <span className="absolute inset-0 bg-gradient-to-t from-[#090b11] via-[#090b11]/55 to-transparent" />
        <span className={`relative self-start rounded-full bg-[#090b11]/75 border border-amber-400/50 font-black tracking-wider text-amber-300 ${s.badge}`}>
          SINGLE · AI
        </span>
        <span className="relative flex flex-col gap-1.5">
          <span className={`font-black text-white leading-none ${s.title}`}>싱글배틀</span>
          <span className={`text-slate-200 ${s.sub}`}>{variant === 'desktop' ? 'AI 대전 또는 1인 2역 연습. 덱을 고르고 바로 시작합니다.' : 'AI 대전 · 1인 2역'}</span>
          {variant === 'desktop' && (
            <span className="mt-2.5 self-start h-11 px-5 rounded-xl bg-amber-400 group-hover:bg-amber-300 text-slate-950 text-[15px] font-black flex items-center gap-1.5 transition">
              입장하기 <ChevronRight className="w-4 h-4 transition-transform group-hover:translate-x-1" />
            </span>
          )}
        </span>
      </button>
    );
  };

  const renderMultiCard = (variant: CardVariant) => {
    const s = CARD_SIZE[variant];
    const img = variant === 'desktop' ? '/images/bg-battle-multi.webp' : '/images/bg-battle-multi-640.webp';
    return (
      <button
        onClick={openMultiplayer}
        className={`group relative overflow-hidden ${s.box} border-2 border-violet-400 shadow-[0_0_28px_rgba(139,92,246,0.3)] hover:shadow-[0_0_40px_rgba(139,92,246,0.5)] hover:-translate-y-0.5 flex flex-col justify-between text-left cursor-pointer transition active:scale-[0.98]`}
      >
        <span
          className="absolute inset-0 bg-cover transition-transform duration-700 group-hover:scale-105"
          style={{ backgroundImage: `url('${img}')`, backgroundPosition: variant === 'desktop' ? '72% 30%' : '80% 22%' }}
        />
        <span className="absolute inset-0 bg-gradient-to-t from-[#120e24] via-[#120e24]/45 to-transparent" />
        <span className="absolute inset-0 bg-gradient-to-r from-[#120e24]/70 via-transparent to-transparent" />
        <span className={`relative self-start flex items-center gap-1.5 rounded-full bg-[#090b11]/75 border border-emerald-400/50 font-black tracking-wider text-emerald-300 ${s.badge}`}>
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
          ONLINE · 1:1
        </span>
        <span className="relative flex flex-col gap-1.5">
          {waitingRoomCount > 0 && (
            <span className="self-start whitespace-nowrap rounded-full bg-[#090b11]/80 border border-amber-400/50 px-2 py-0.5 text-[11px] font-black text-amber-300">
              대기 중인 방 {waitingRoomCount}개
            </span>
          )}
          <span className={`font-black text-white leading-none ${s.title}`}>멀티배틀</span>
          <span className={`text-violet-100 ${s.sub}`}>{variant === 'desktop' ? '친구와 실시간 1:1. 방을 만들거나 목록에서 입장합니다.' : '친구와 실시간 1:1'}</span>
          {variant === 'desktop' && (
            <span className="mt-2.5 self-start h-11 px-5 rounded-xl bg-violet-400 group-hover:bg-violet-300 text-[#160f2c] text-[15px] font-black flex items-center gap-1.5 transition">
              방 만들기 · 참가 <ChevronRight className="w-4 h-4 transition-transform group-hover:translate-x-1" />
            </span>
          )}
        </span>
      </button>
    );
  };

  const renderStatsLine = (extra: string) => (
    <span className={`flex items-center gap-1.5 text-slate-400 ${extra}`} title="실시간 접속 및 방문자 수">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
      {visitor.isLoading ? '접속자 확인 중' : `접속 중 ${visitor.online.toLocaleString()}명 · 오늘 ${visitor.today.toLocaleString()}명 · 누적 ${visitor.total.toLocaleString()}명`}
      {visitor.isExcluded && <span className="text-amber-400/80 ml-1">(집계 제외)</span>}
    </span>
  );
  return (
    <div className="relative min-h-screen w-full bg-[#080b13] text-slate-100 flex flex-col overflow-x-hidden selection:bg-amber-500/30 selection:text-amber-200">
      {/* 통짜 배경화면: 5K 원본 해상도 일러스트 (줌·위치·어둡기 사용자 제어) */}
      <div
        className="fixed inset-0 z-0 pointer-events-none transition-all duration-150"
        style={{
          backgroundImage: `url('/images/bg-lobby-main.jpg?v=6')`,
          backgroundPosition: `${layout.bgPosX ?? 50}% ${layout.bgPosY ?? 50}%`,
          backgroundSize: 'cover',
          backgroundRepeat: 'no-repeat',
          transform: (layout.bgScale ?? 1) !== 1 ? `scale(${layout.bgScale})` : undefined,
          transformOrigin: `${layout.bgPosX ?? 50}% ${layout.bgPosY ?? 50}%`,
          filter: (layout.bgBlur ?? 0) > 0 ? `blur(${layout.bgBlur}px)` : undefined,
        }}
      />
      {/* 배경 어둡기(Dim) 오버레이: 0%일 때 완전 투명(순수 원본 밝기 그대로) */}
      {(layout.bgDim ?? 0) > 0 && (
        <div
          className="fixed inset-0 z-0 bg-[#080b13] pointer-events-none transition-opacity duration-150"
          style={{ opacity: (layout.bgDim ?? 0) / 100 }}
        />
      )}

      {/* [로비 개편 2026-11] 상단 바: 로고 · 개발자 도구 · 앱 설치 · 축약형 BGM 플레이어 (가운데 탭 메뉴 제거) */}
      <header className="relative z-30 h-14 short:h-12 sm:h-15 border-b border-white/[0.08] bg-[#090b11]/85 backdrop-blur-xl px-3 sm:px-8 flex items-center justify-between gap-2">
        <div
          onClick={handleLogoEasterEggClick}
          className="flex items-center gap-2 sm:gap-3 shrink-0 cursor-pointer select-none"
          title="명조 배틀"
        >
          <img
            src="/images/logo-battle-trans.webp"
            alt="명조 배틀"
            className="h-7 sm:h-9 w-auto object-contain short:hidden"
          />
          <div className="hidden sm:flex short:flex flex-col justify-center">
            <span className="text-xs sm:text-sm font-black tracking-widest text-white uppercase">FAN-MADE ONLINE SIMULATOR</span>
            <span className="text-[10px] text-amber-400 font-bold tracking-wider short:hidden">NON-OFFICIAL PROJECT // 2026</span>
          </div>
        </div>

        <div className="flex items-center gap-2 min-w-0">
          {isDevMode && (
            <>
              <button
                onClick={() => setIsEditingLayout(!isEditingLayout)}
                className={`hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-black transition cursor-pointer ${
                  isEditingLayout
                    ? 'bg-amber-400 text-slate-950 border-amber-300'
                    : 'bg-slate-800/90 hover:bg-slate-700/90 text-amber-300 border-amber-500/40'
                }`}
                title="마우스로 직접 이미지 크기, 위치, UI 간격 조절"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>화면 편집</span>
              </button>
              <button
                onClick={() => setHash('#sfx')}
                className="hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 text-xs font-black transition cursor-pointer"
                title="효과음(SFX) 커스텀 및 가이드 열기"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>SFX</span>
              </button>
              <button
                onClick={() => setHash('#fx-studio')}
                className="hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-purple-500/15 hover:bg-purple-500/30 text-purple-300 border border-purple-500/40 text-xs font-black transition cursor-pointer"
                title="공격 이펙트 스프라이트(격돌/연격) 크기 및 위치 실시간 튜닝"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>FX 스튜디오</span>
              </button>
            </>
          )}

          <div className="min-w-0">
            <BgmPlayer compact />
          </div>

          <button
            onClick={() => setHash('#data')}
            className="shrink-0 h-9 sm:h-10 px-2.5 sm:px-3.5 flex items-center gap-1.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 text-xs sm:text-[13px] font-bold transition cursor-pointer"
            title="카드 그림·효과음·대사를 미리 받아 두기 (약 46MB)"
            aria-label="데이터 받기"
          >
            <HardDriveDownload className="w-4 h-4" />
            <span className="hidden md:inline short:hidden">데이터 받기</span>
          </button>
          <button
            onClick={openInstall}
            className="shrink-0 h-9 sm:h-10 px-2.5 sm:px-3.5 flex items-center gap-1.5 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-400/40 text-xs sm:text-[13px] font-bold transition cursor-pointer"
            title="모바일/PC 홈 화면에 앱으로 설치하기"
            aria-label="앱 설치"
          >
            <Download className="w-4 h-4" />
            <span className="hidden md:inline short:hidden">앱 설치</span>
          </button>
        </div>
      </header>

      {devToastMessage && (
        <div className="fixed top-18 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-slate-900/95 border border-amber-400/90 text-amber-300 text-xs font-black shadow-2xl backdrop-blur-md pointer-events-none">
          {devToastMessage}
        </div>
      )}

      <main
        className="relative z-20 flex-1 w-full max-w-[1440px] 2xl:max-w-[1640px] mx-auto px-4 sm:px-8 lg:px-10 short:px-5 pt-1 sm:pt-2 short:pt-2 pb-4 flex flex-col items-center justify-start"
        style={{
          zoom: typeof window !== 'undefined' && window.innerWidth >= 1024 && layout.uiScale !== 1 ? layout.uiScale : undefined,
        }}
      >
        {/* 히어로 로고 (대칭 중앙 정렬 + 다크 헤일로) */}
        <div className="short:hidden w-full flex justify-center pt-1 pb-1">
          <div
            onWheel={handleLogoWheel}
            className={`relative text-center flex flex-col items-center select-none ${
              isEditingLayout ? 'ring-2 ring-amber-400/60 ring-dashed rounded-2xl p-2 cursor-ns-resize' : ''
            }`}
            style={{ transform: layout.logoScale !== 1 ? `scale(${layout.logoScale})` : undefined, transformOrigin: 'top center' }}
            title={isEditingLayout ? '마우스 휠로 로고 크기 조절' : undefined}
          >
            <div className="pointer-events-none absolute inset-0 -mx-12 -my-3 rounded-full bg-[radial-gradient(ellipse_at_center,rgba(6,10,20,0.74)_0%,rgba(6,10,20,0.32)_52%,transparent_76%)]" aria-hidden="true" />
            <img
              src="/images/logo-battle-trans.webp"
              alt="명조 배틀"
              className="relative h-20 sm:h-24 lg:h-[104px] 2xl:h-[120px] lg:[@media(max-height:760px)]:h-[86px] w-auto max-w-[80vw] object-contain drop-shadow-[0_0_30px_rgba(255,255,255,0.3)]"
            />
            <span className="relative mt-1 text-[10px] sm:text-xs font-black tracking-[0.3em] text-white uppercase drop-shadow-[0_2px_10px_rgba(0,0,0,0.95)]">
              FAN MADE ONLINE BATTLE SIMULATOR
            </span>
          </div>
        </div>

        {/* ===================== 모바일 세로 ===================== */}
        <div className="w-full flex md:hidden short:hidden flex-col gap-3 mt-3 select-none">
          <button
            onClick={openNotice}
            className="w-full h-11 px-3 rounded-xl border border-amber-400/40 bg-[#0c111d]/90 flex items-center gap-2.5 text-left cursor-pointer active:scale-[0.99] transition"
          >
            <span className="shrink-0 px-2 py-0.5 rounded-md bg-amber-400/15 text-amber-300 text-[11px] font-black">공지</span>
            <span className="flex-1 min-w-0 text-[13px] font-semibold text-slate-100 truncate">
              {latestNotice?.title || `최신 업데이트 ${CURRENT_GAME_VERSION} 패치노트`}
            </span>
            <ChevronRight className="w-4 h-4 text-amber-400 shrink-0" />
          </button>

          {!tutorialSeen && (
            <div className="relative h-16 pl-2 pr-1 rounded-2xl border border-rose-400/55 bg-[#231221]/92 flex items-center gap-2.5">
              <img src="/images/tutorial/abby_guide.webp" alt="" className="h-[58px] w-auto self-end object-contain" />
              <button onClick={startTutorial} className="flex-1 min-w-0 text-left cursor-pointer">
                <span className="block text-sm font-black text-white">처음이신가요?</span>
                <span className="block text-xs text-rose-200/80">아브와 함께 튜토리얼부터</span>
              </button>
              <button onClick={startTutorial} className="h-9 px-3 rounded-lg bg-rose-400 text-[#1a0b12] text-xs font-black cursor-pointer">시작</button>
              <button onClick={dismissTutorialBanner} aria-label="튜토리얼 안내 닫기" className="w-9 h-9 flex items-center justify-center text-rose-200/80 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            {renderSingleCard('mobile')}
            {renderMultiCard('mobile')}
          </div>

          <nav aria-label="메뉴" className="grid grid-cols-4 gap-2">
            {menuItems.map((m) => (
              <button
                key={m.key}
                onClick={m.onClick}
                className="relative h-20 rounded-xl border border-amber-400/25 bg-[#0c111d]/88 flex flex-col items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition"
              >
                {m.badge && <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-rose-500" aria-label="새 글" />}
                <img
                  src={m.icon}
                  alt=""
                  className="w-[30px] h-[30px] object-contain"
                  onError={
                    m.fallbackIcon
                      ? (e) => {
                          const img = e.currentTarget;
                          if (!img.dataset.fallbackApplied) {
                            img.dataset.fallbackApplied = '1';
                            img.src = m.fallbackIcon!;
                          }
                        }
                      : undefined
                  }
                />
                <span className="text-[11px] font-bold text-slate-100">{m.label}</span>
              </button>
            ))}
          </nav>
        </div>

        {/* ===================== 모바일 가로 (높이 500px 이하) ===================== */}
        <div className="w-full hidden short:grid grid-cols-[190px_minmax(0,1fr)] gap-4 select-none">
          <div className="flex flex-col gap-2.5">
            <img src="/images/logo-battle-trans.webp" alt="명조 배틀" className="h-[88px] w-auto object-contain self-center" />
            <button
              onClick={openNotice}
              className="min-h-11 px-2.5 py-1.5 rounded-xl border border-amber-400/40 bg-[#0c111d]/90 text-left cursor-pointer"
            >
              <span className="block text-[10px] font-black text-amber-300">공지</span>
              <span className="block text-xs font-semibold text-slate-100 truncate">
                {latestNotice?.title || `${CURRENT_GAME_VERSION} 패치노트`}
              </span>
            </button>
            {!tutorialSeen && (
              <button
                onClick={startTutorial}
                className="h-11 px-2.5 rounded-xl border border-rose-400/55 bg-[#231221]/92 flex items-center justify-between text-xs font-black text-white cursor-pointer"
              >
                처음이세요? 튜토리얼
                <ChevronRight className="w-3.5 h-3.5 text-rose-300" />
              </button>
            )}
            {renderStatsLine('text-[11px]')}
          </div>
          <div className="flex flex-col gap-2.5 min-w-0">
            <div className="grid grid-cols-2 gap-2.5">
              {renderSingleCard('short')}
              {renderMultiCard('short')}
            </div>
            <nav aria-label="메뉴" className="grid grid-cols-4 gap-2">
              {menuItems.map((m) => (
                <button
                  key={m.key}
                  onClick={m.onClick}
                  className="relative h-12 px-2.5 rounded-xl border border-amber-400/25 bg-[#0c111d]/88 flex items-center gap-2 cursor-pointer active:scale-95 transition"
                >
                  {m.badge && <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-rose-500" aria-label="새 글" />}
                  <img
                    src={m.icon}
                    alt=""
                    className="w-[26px] h-[26px] object-contain shrink-0"
                    onError={
                      m.fallbackIcon
                        ? (e) => {
                            const img = e.currentTarget;
                            if (!img.dataset.fallbackApplied) {
                              img.dataset.fallbackApplied = '1';
                              img.src = m.fallbackIcon!;
                            }
                          }
                        : undefined
                    }
                  />
                  <span className="text-xs font-bold text-slate-100 truncate">{m.label}</span>
                </button>
              ))}
            </nav>
          </div>
        </div>

        {/* ===================== 데스크톱·태블릿 ===================== */}
        <div
          className="w-full hidden md:flex short:hidden flex-col gap-3.5 mt-2 select-none"
          style={{ marginTop: typeof window !== 'undefined' && window.innerWidth >= 768 ? `${layout.logoGap ?? 8}px` : undefined }}
        >
          {!tutorialSeen && (
            <div className="h-16 pl-5 pr-3 rounded-2xl border border-rose-400/55 bg-[#231221]/90 flex items-center gap-4">
              <img src="/images/tutorial/abby_guide.webp" alt="" className="h-14 w-auto self-end object-contain" />
              <div className="flex-1 min-w-0">
                <p className="text-[15px] font-black text-white truncate">처음이신가요? 아브와 함께 튜토리얼부터 해보세요</p>
                <p className="text-xs text-rose-200/80 truncate">규칙과 첫 전투를 실습으로 익힙니다. 한 번 시작하면 이 배너는 아래 메뉴로 들어갑니다.</p>
              </div>
              <button onClick={startTutorial} className="h-10 px-4 rounded-xl bg-rose-400 hover:bg-rose-300 text-[#1a0b12] text-[13px] font-black cursor-pointer transition shrink-0">
                튜토리얼 시작
              </button>
              <button onClick={dismissTutorialBanner} aria-label="튜토리얼 안내 닫기" className="w-10 h-10 flex items-center justify-center text-rose-200/80 hover:text-white cursor-pointer shrink-0">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(280px,340px)] gap-4">
            {renderSingleCard('desktop')}
            {renderMultiCard('desktop')}

            {/* 통합 우측 글래스 패널: 공지사항 / 공식 X 소식 */}
            <section className="col-span-2 lg:col-span-1 rounded-[18px] border border-white/15 bg-slate-950/65 backdrop-blur-xl shadow-[0_12px_36px_rgba(0,0,0,0.45)] p-4 flex flex-col gap-3 min-h-[200px] lg:h-[296px] 2xl:h-[344px] lg:[@media(max-height:760px)]:h-[268px]">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/10">
                <div className="flex items-center gap-1 bg-slate-900/75 p-0.5 rounded-lg border border-white/10">
                  <button
                    type="button"
                    onClick={() => setRightPanelTab('notice')}
                    className={`px-2.5 py-1 rounded-md text-xs font-black transition cursor-pointer ${
                      rightPanelTab === 'notice'
                        ? 'bg-amber-400/20 text-amber-200 border border-amber-400/40'
                        : 'text-slate-400 hover:text-white border border-transparent'
                    }`}
                  >
                    공지사항
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightPanelTab('x')}
                    className={`px-2.5 py-1 rounded-md text-xs font-black flex items-center gap-1.5 transition cursor-pointer ${
                      rightPanelTab === 'x'
                        ? 'bg-sky-400/20 text-sky-200 border border-sky-400/40'
                        : 'text-slate-400 hover:text-white border border-transparent'
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-sky-400 shrink-0" />
                    𝕏 공식 소식
                  </button>
                </div>

                {rightPanelTab === 'notice' ? (
                  <button
                    type="button"
                    onClick={() => onOpenBoard && onOpenBoard()}
                    className="text-xs text-slate-400 hover:text-amber-200 flex items-center gap-0.5 cursor-pointer shrink-0 transition"
                  >
                    자유게시판 <ChevronRight className="w-3 h-3" />
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {getAdminKey() && (
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const inputUrl = window.prompt('새 X 게시글 주소(URL)를 입력하세요:', xFeedPost.url);
                          if (!inputUrl || !inputUrl.trim()) return;
                          const trimmedUrl = inputUrl.trim();
                          const statusMatch = trimmedUrl.match(/\/status\/(\d+)/);
                          const handleMatch = trimmedUrl.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\//);
                          let clientPayload: Record<string, unknown> = { url: trimmedUrl, isPinned: true };
                          if (statusMatch?.[1]) {
                            const targetHandle = handleMatch?.[1] || 'ucp_cardgame';
                            try {
                              const fxRes = await fetch(`https://api.fxtwitter.com/${encodeURIComponent(targetHandle)}/status/${statusMatch[1]}`);
                              if (fxRes.ok) {
                                const fxData = await fxRes.json();
                                const tw = fxData?.tweet;
                                if (tw?.text) {
                                  const allMedia = Array.isArray(tw.media?.all) ? tw.media.all : [];
                                  const vid = tw.media?.videos?.[0] || allMedia.find((m: any) => m?.type === 'video' || m?.type === 'gif');
                                  const photos = (
                                    tw.media?.photos?.length
                                      ? tw.media.photos.map((p: any) => p?.url)
                                      : allMedia.filter((m: any) => m?.type === 'photo').map((m: any) => m?.url)
                                  ).filter((u: unknown): u is string => typeof u === 'string' && u.length > 0);
                                  clientPayload = {
                                    ...clientPayload,
                                    id: String(tw.id || statusMatch[1]),
                                    authorName: tw.author?.name,
                                    text: String(tw.text).trim(),
                                    createdAt: tw.created_at ? new Date(tw.created_at).toISOString() : undefined,
                                    ...(vid?.url
                                      ? { mediaType: 'video', videoUrl: vid.url, mediaUrl: vid.thumbnail_url || photos[0] }
                                      : photos.length > 0
                                        ? { mediaType: 'photo', mediaUrl: photos[0], mediaUrls: photos }
                                        : {}),
                                  };
                                }
                              }
                            } catch {
                              // 브라우저 직접 조회 실패 시 서버 fetchTweetById에 위임
                            }
                          }
                          try {
                            const res = await fetch('/api/x-feed', {
                              method: 'POST',
                              headers: {
                                'Content-Type': 'application/json',
                                'X-Admin-Key': getAdminKey(),
                              },
                              body: JSON.stringify(clientPayload),
                            });
                            const data = await res.json();
                            if (data?.ok && data?.post) {
                              setXFeedPost(data.post);
                              try {
                                localStorage.setItem(LOBBY_X_FEED_CACHE_KEY, JSON.stringify(data.post));
                              } catch {}
                            } else {
                              window.alert(data?.error || 'X 게시글 갱신에 실패했습니다.');
                            }
                          } catch {
                            window.alert('네트워크 오류로 X 게시글을 갱신하지 못했습니다.');
                          }
                        }}
                        className="px-1.5 py-0.5 rounded bg-amber-400/20 hover:bg-amber-400/35 text-amber-300 border border-amber-400/40 text-[10px] font-black cursor-pointer"
                        title="관리자: 새 X 게시글 URL로 즉시 교체"
                      >
                        URL 변경
                      </button>
                    )}
                    <a
                      href={xFeedPost.url || 'https://x.com/ucp_cardgame'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-sky-300/85 hover:text-sky-200 flex items-center gap-1 cursor-pointer transition"
                    >
                      X에서 보기 <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                )}
              </div>

              {rightPanelTab === 'notice' ? (
                latestNotice ? (
                  <button onClick={openNotice} className="flex-1 min-h-0 flex flex-col gap-2 text-left cursor-pointer group overflow-hidden">
                    <span className="text-base font-black text-white group-hover:text-amber-200 line-clamp-2 leading-snug">{latestNotice.title}</span>
                    <span className="text-[11px] text-slate-400">
                      {latestNotice.contact || '운영진'} · {new Date(latestNotice.createdAt).toLocaleDateString('ko-KR')}
                      {(latestNotice.commentCount || 0) > 0 ? ` · 댓글 ${latestNotice.commentCount}` : ''}
                    </span>
                    <span
                      className="text-[13px] text-slate-200/90 leading-relaxed line-clamp-6 whitespace-pre-wrap break-words"
                      dangerouslySetInnerHTML={{ __html: sanitizeNotice(latestNotice.content || '') }}
                    />
                  </button>
                ) : (
                  <div className="flex-1 flex flex-col gap-3">
                    <span className="text-xs text-slate-400">새 공지가 없어 최근 업데이트를 보여드려요.</span>
                    <button
                      onClick={openPatchNotes}
                      className="rounded-xl border border-amber-400/35 bg-amber-400/[0.06] hover:bg-amber-400/[0.12] p-3.5 flex flex-col gap-1.5 text-left cursor-pointer transition"
                    >
                      <span className="text-[11px] font-black tracking-wider text-amber-400">PATCH NOTE · {CURRENT_GAME_VERSION}</span>
                      <span className="text-sm font-black text-white">최신 업데이트 내용 보기</span>
                    </button>
                  </div>
                )
              ) : (
                <div className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-hidden">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-7 h-7 rounded-lg bg-white/[0.08] border border-white/15 flex items-center justify-center shrink-0 text-white">
                      <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 fill-current" aria-hidden="true">
                        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                      </svg>
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[13px] font-black text-white truncate">
                          {xFeedPost.authorName}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-sky-400/15 text-sky-300 text-[10px] font-black shrink-0">
                          최신글
                        </span>
                      </div>
                      <span className="block text-[11px] text-slate-400 truncate">
                        @{xFeedPost.handle}
                        {xFeedPost.createdAt
                          ? ` · ${new Date(xFeedPost.createdAt).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' })}`
                          : ''}
                      </span>
                    </div>
                  </div>

                  <p className="text-[12.5px] text-slate-200/90 leading-relaxed line-clamp-4 whitespace-pre-wrap break-words">
                    {xFeedPost.text}
                  </p>

                  {(xFeedPost.videoUrl || xFeedPost.mediaUrl) && (
                    <button
                      type="button"
                      onClick={() => setIsXMediaModalOpen(true)}
                      className="mt-auto w-full h-24 rounded-xl overflow-hidden border border-white/15 hover:border-sky-400/60 bg-slate-950 relative group/media cursor-pointer transition shrink-0"
                      title={xFeedPost.mediaType === 'video' ? '영상 크게 보기 (소리 포함)' : '이미지 크게 보기'}
                    >
                      {xFeedPost.mediaType === 'video' && xFeedPost.videoUrl ? (
                        <>
                          <video
                            src={xFeedPost.videoUrl}
                            poster={xFeedPost.mediaUrl}
                            muted
                            loop
                            playsInline
                            autoPlay
                            className="w-full h-full object-cover"
                          />
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 text-white text-[9px] font-black tracking-wide flex items-center gap-0.5">
                            ▶ VIDEO
                          </span>
                        </>
                      ) : (
                        xFeedPost.mediaUrl && (
                          <>
                            <img
                              src={xFeedPost.mediaUrl}
                              alt="X 게시글 첨부 이미지"
                              loading="lazy"
                              onError={(e) => {
                                e.currentTarget.style.display = 'none';
                              }}
                              className="w-full h-full object-cover transition-transform duration-300 group-hover/media:scale-105"
                            />
                            {(xFeedPost.mediaUrls?.length || 0) > 1 && (
                              <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/75 text-white text-[10px] font-black">
                                +{(xFeedPost.mediaUrls?.length || 1) - 1}
                              </span>
                            )}
                          </>
                        )
                      )}
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>

          <nav aria-label="메뉴" className="rounded-2xl border border-white/15 bg-slate-950/65 backdrop-blur-xl p-1.5 shadow-[0_10px_30px_rgba(0,0,0,0.45)] grid grid-cols-4 lg:grid-cols-8 gap-1.5">
            {menuItems.map((m) => (
              <button
                key={m.key}
                onClick={m.onClick}
                className="group relative h-[68px] rounded-xl border border-transparent hover:border-amber-400/45 bg-white/[0.03] hover:bg-amber-400/12 flex flex-col items-center justify-center gap-1 cursor-pointer transition"
              >
                {m.badge && (
                  <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[9px] font-black">NEW</span>
                )}
                <img
                  src={m.icon}
                  alt=""
                  className="w-[30px] h-[30px] object-contain group-hover:scale-105 transition-transform"
                  onError={
                    m.fallbackIcon
                      ? (e) => {
                          const img = e.currentTarget;
                          if (!img.dataset.fallbackApplied) {
                            img.dataset.fallbackApplied = '1';
                            img.src = m.fallbackIcon!;
                          }
                        }
                      : undefined
                  }
                />
                <span className="text-[12px] font-bold text-slate-100 group-hover:text-amber-200 transition">{m.label}</span>
              </button>
            ))}
          </nav>
        </div>
      </main>

      <footer className="relative z-20 mt-auto shrink-0 short:hidden h-10 sm:h-11 px-4 sm:px-8 border-t border-white/[0.08] bg-[#090b11]/65 backdrop-blur-md flex items-center justify-between gap-3 text-[11px] sm:text-xs text-slate-400">
        {renderStatsLine('')}
        <div className="flex items-center gap-2 min-w-0">
          <span className="hidden lg:inline truncate">Wuthering Waves: Battle TCG Simulator · 공식 카드 197종 ·</span>
          <button onClick={openPatchNotes} className="text-amber-400 hover:text-amber-300 font-bold cursor-pointer shrink-0">
            V4.0 패치노트
          </button>
        </div>
      </footer>

      {/* 비동기 지연 로드 모달 컴포넌트 풀 (Suspense) */}
      <Suspense fallback={null}>
        {/* 덱 선택 모달 (AI 봇 대전 / 1인 2역) */}
        {deckSelectMode !== null && (
          <DeckSelectModal
            isOpen={deckSelectMode !== null}
            mode={deckSelectMode ?? 'AI'}
            onModeChange={(nextMode) => setDeckSelectMode(nextMode)}
            onClose={() => {
              clearHash();
              setDeckSelectMode(null);
            }}
            onConfirm={(myDeck, oppDeck, chosenAiLevel) => {
              const m = deckSelectMode ?? 'AI';
              setDeckSelectMode(null);
              onStartGame(m, myDeck, oppDeck, chosenAiLevel);
            }}
          />
        )}

        {/* 온라인 1:1 멀티플레이 로비 모달 */}
        {isMultiplayerModalOpen && (
          <MultiplayerLobbyModal
            isOpen={isMultiplayerModalOpen}
            onClose={() => {
              clearHash();
              setIsMultiplayerModalOpen(false);
            }}
            onOpenDeckBuilder={() => {
              clearHash();
              setIsMultiplayerModalOpen(false);
              onOpenDeckBuilder();
            }}
            onStartMatch={(role, myDeck, opponentDeck) => {
              clearHash();
              setIsMultiplayerModalOpen(false);
              if (onStartMultiplayerMatch) {
                onStartMultiplayerMatch(role, myDeck, opponentDeck);
              }
            }}
          />
        )}

        {/* 공식 룰북 모달 */}
        {isManualOpen && (
          <OfficialManualModal
            isOpen={isManualOpen}
            onClose={() => {
              clearHash();
              setIsManualOpen(false);
            }}
            onOpenVideoGuide={() => {
              setHash('#guide');
              setIsVideoOpen(true);
            }}
          />
        )}

        {/* 공식 룰 동영상 가이드 전용 모달 */}
        {isVideoOpen && (
          <VideoGuideModal
            isOpen={isVideoOpen}
            onClose={() => {
              clearHash();
              setIsVideoOpen(false);
            }}
            onOpenManual={() => {
              setHash('#rulebook');
              setIsManualOpen(true);
            }}
          />
        )}

        {/* 카드 도감 모달 */}
        {isInteractiveTutorialOpen && (
          <InteractiveTutorialModal
            isOpen={isInteractiveTutorialOpen}
            onClose={() => {
              clearHash();
              setIsInteractiveTutorialOpen(false);
            }}
            onStartBattle={() => {
              clearHash();
              setIsInteractiveTutorialOpen(false);
              onStartGame('AI');
            }}
          />
        )}

        {isCatalogOpen && (
          <CardCatalogModal
            isOpen={isCatalogOpen}
            onClose={() => {
              clearHash();
              setIsCatalogOpen(false);
            }}
          />
        )}

        {/* 커뮤니티 공유 덱 라운지 모달 */}
        {isCommunityDeckOpen && (
          <CommunityDeckModal
            isOpen={isCommunityDeckOpen}
            onClose={() => {
              clearHash();
              setIsCommunityDeckOpen(false);
            }}
            onSelectAndBattle={(deck) => {
              clearHash();
              if (onStartBattleWithCustomDeck) {
                onStartBattleWithCustomDeck(deck);
              } else {
                onStartGame('AI', deck);
              }
            }}
            onSelectAndEdit={() => {
              clearHash();
              onOpenDeckBuilder();
            }}
            onSwitchHub={(t) => {
              if (t === 'mine') {
                setIsCommunityDeckOpen(false);
                onOpenDeckBuilder();
              }
            }}
          />
        )}

        {/* 패치노트 전용 모달 */}
        {isPatchNotesOpen && (
          <PatchNotesModal
            isOpen={isPatchNotesOpen}
            onClose={() => {
              clearHash();
              setIsPatchNotesOpen(false);
            }}
          />
        )}

        {/* 커스텀 효과음 가이드 모달 */}
        {isSfxGuideOpen && (
          <SfxGuideModal
            isOpen={isSfxGuideOpen}
            onClose={() => {
              clearHash();
              setIsSfxGuideOpen(false);
            }}
          />
        )}

        {/* 게임 데이터 미리 받기 (웹·앱 공통) */}
        {isDataPackOpen && (
          <OfflinePackModal
            onClose={() => {
              clearHash();
              setIsDataPackOpen(false);
            }}
          />
        )}

        {/* 앱(PWA) 설치 가이드 모달 */}
        {isAppInstallOpen && (
          <AppInstallModal
            isOpen={isAppInstallOpen}
            onClose={() => {
              clearHash();
              setIsAppInstallOpen(false);
            }}
          />
        )}

        {/* 대전 리플레이 & 복기 모달 */}
        {isReplayOpen && (
          <BattleReplayModal
            isOpen={isReplayOpen}
            onClose={() => {
              clearHash();
              setIsReplayOpen(false);
            }}
            onPlayBattleReplay={(record) => {
              clearHash();
              if (onPlayBattleReplay) {
                onPlayBattleReplay(record);
              }
            }}
          />
        )}

        {/* [WP5] 독립형 공격 이펙트 스프라이트 스튜디오 */}
        {isFxStudioOpen && (
          <AttackFxStudioModal
            onClose={() => {
              clearHash();
              setIsFxStudioOpen(false);
            }}
          />
        )}

        {/* X 미디어 확대/재생 모달 */}
        {isXMediaModalOpen && (xFeedPost.videoUrl || xFeedPost.mediaUrl) && (
          <div
            className="fixed inset-0 z-[100] bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
            onClick={() => setIsXMediaModalOpen(false)}
            role="dialog"
            aria-modal="true"
            aria-label="X 게시글 미디어 보기"
          >
            <div
              className="relative max-w-4xl w-full max-h-[90vh] bg-[#0c111d] border border-white/15 rounded-2xl overflow-hidden shadow-2xl flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-white/10">
                <div className="min-w-0">
                  <p className="text-sm font-black text-white truncate">{xFeedPost.authorName}</p>
                  <p className="text-[11px] text-slate-400 truncate">@{xFeedPost.handle}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={xFeedPost.url || 'https://x.com/ucp_cardgame'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-8 px-3 rounded-lg bg-sky-500/20 hover:bg-sky-500/35 border border-sky-400/40 text-sky-200 text-xs font-bold flex items-center gap-1.5 transition"
                  >
                    X 원본 글 보기 <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  <button
                    type="button"
                    onClick={() => setIsXMediaModalOpen(false)}
                    className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer transition"
                    aria-label="닫기"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-4 bg-slate-950/90 flex flex-col items-center gap-3">
                {xFeedPost.mediaType === 'video' && xFeedPost.videoUrl ? (
                  <video
                    src={xFeedPost.videoUrl}
                    poster={xFeedPost.mediaUrl}
                    controls
                    autoPlay
                    playsInline
                    className="max-h-[68vh] w-auto max-w-full rounded-xl bg-black"
                  />
                ) : (
                  (xFeedPost.mediaUrls?.length ? xFeedPost.mediaUrls : xFeedPost.mediaUrl ? [xFeedPost.mediaUrl] : []).map(
                    (imgUrl, idx) => (
                      <img
                        key={imgUrl}
                        src={imgUrl}
                        alt={`X 게시글 이미지 ${idx + 1}`}
                        className="max-h-[68vh] w-auto max-w-full rounded-xl object-contain"
                      />
                    )
                  )
                )}
              </div>
            </div>
          </div>
        )}

        {/* 화면 편집 모드 레이아웃 조절 패널 */}
        {isEditingLayout && (
          <LobbyLayoutEditor
            layout={layout}
            onChange={(newLayout) => {
              setLayout(newLayout);
              saveLobbyLayout(newLayout);
            }}
            onClose={() => setIsEditingLayout(false)}
            onReset={() => {
              setLayout(DEFAULT_LOBBY_LAYOUT);
              saveLobbyLayout(DEFAULT_LOBBY_LAYOUT);
            }}
          />
        )}
      </Suspense>
    </div>
  );
};

