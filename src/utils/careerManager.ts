import type { AiLevel } from '../engine/aiPlayer';
import type { CustomDeckConfig } from '../types/tcg';
import { COMMUNITY_DECK_PRESETS } from '../data/communityDecks';
import { presetToCustomDeck, getDefaultPresets } from './deckCode';

export interface CareerStats {
  rating: number;
  wins: number;
  losses: number;
  currentStreak: number;
  bestStreak: number;
  gauntletBestStreak: number;
  masterWins: number;
  updatedAt: number;
}

export interface TierMeta {
  id: string;
  nameKr: string;
  shortLabel: string;
  minRating: number;
  nextRating: number | null;
  badgeClass: string;
  accentText: string;
}

const CAREER_STORAGE_KEY = 'wuthering_career_stats_v4';

const DEFAULT_CAREER: CareerStats = {
  rating: 1000,
  wins: 0,
  losses: 0,
  currentStreak: 0,
  bestStreak: 0,
  gauntletBestStreak: 0,
  masterWins: 0,
  updatedAt: 0,
};

export const TIER_LADDER: TierMeta[] = [
  {
    id: 'BRONZE',
    nameKr: '브론즈 공명자',
    shortLabel: 'BRONZE',
    minRating: 0,
    nextRating: 1050,
    badgeClass: 'bg-amber-950/80 border-amber-600/60 text-amber-300',
    accentText: 'text-amber-300',
  },
  {
    id: 'SILVER',
    nameKr: '실버 공명자',
    shortLabel: 'SILVER',
    minRating: 1050,
    nextRating: 1200,
    badgeClass: 'bg-slate-800/90 border-slate-400/60 text-slate-200',
    accentText: 'text-slate-200',
  },
  {
    id: 'GOLD',
    nameKr: '골드 공명자',
    shortLabel: 'GOLD',
    minRating: 1200,
    nextRating: 1400,
    badgeClass: 'bg-yellow-950/85 border-yellow-400/70 text-yellow-300',
    accentText: 'text-yellow-300',
  },
  {
    id: 'PLATINUM',
    nameKr: '플래티넘 공명자',
    shortLabel: 'PLATINUM',
    minRating: 1400,
    nextRating: 1650,
    badgeClass: 'bg-cyan-950/85 border-cyan-400/70 text-cyan-200',
    accentText: 'text-cyan-300',
  },
  {
    id: 'DIAMOND',
    nameKr: '다이아몬드 공명자',
    shortLabel: 'DIAMOND',
    minRating: 1650,
    nextRating: 1950,
    badgeClass: 'bg-indigo-950/85 border-indigo-400/80 text-indigo-200',
    accentText: 'text-indigo-300',
  },
  {
    id: 'SOLARIS_MASTER',
    nameKr: '솔라리스 마스터',
    shortLabel: 'MASTER',
    minRating: 1950,
    nextRating: null,
    badgeClass: 'bg-gradient-to-r from-rose-950 via-amber-950 to-purple-950 border-amber-400 text-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.35)]',
    accentText: 'text-amber-300',
  },
];

export function loadCareerStats(): CareerStats {
  try {
    const raw = localStorage.getItem(CAREER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CAREER };
    const parsed = JSON.parse(raw);
    return {
      rating: typeof parsed.rating === 'number' ? parsed.rating : 1000,
      wins: typeof parsed.wins === 'number' ? parsed.wins : 0,
      losses: typeof parsed.losses === 'number' ? parsed.losses : 0,
      currentStreak: typeof parsed.currentStreak === 'number' ? parsed.currentStreak : 0,
      bestStreak: typeof parsed.bestStreak === 'number' ? parsed.bestStreak : 0,
      gauntletBestStreak: typeof parsed.gauntletBestStreak === 'number' ? parsed.gauntletBestStreak : 0,
      masterWins: typeof parsed.masterWins === 'number' ? parsed.masterWins : 0,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return { ...DEFAULT_CAREER };
  }
}

export function saveCareerStats(stats: CareerStats): void {
  try {
    localStorage.setItem(CAREER_STORAGE_KEY, JSON.stringify(stats));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('wuthering-career-updated'));
    }
  } catch {}
}

export function getTierForRating(rating: number): TierMeta {
  let matched = TIER_LADDER[0];
  for (const t of TIER_LADDER) {
    if (rating >= t.minRating) matched = t;
  }
  return matched;
}

export interface MatchRecordOutcome {
  prevStats: CareerStats;
  nextStats: CareerStats;
  ratingDelta: number;
  prevTier: TierMeta;
  nextTier: TierMeta;
  promoted: boolean;
}

export function recordCareerMatchResult(params: {
  didWin: boolean;
  mode: 'AI' | 'MULTIPLAYER' | 'GAUNTLET';
  aiLevel?: AiLevel;
  gauntletStreakAfter?: number;
}): MatchRecordOutcome {
  const prev = loadCareerStats();
  const prevTier = getTierForRating(prev.rating);

  let delta = 0;
  if (params.mode === 'MULTIPLAYER') {
    delta = params.didWin ? 36 : -18;
  } else {
    const lv = params.aiLevel ?? 'SMART';
    if (lv === 'BASIC') delta = params.didWin ? 14 : -8;
    else if (lv === 'MASTER') delta = params.didWin ? 46 : -16;
    else delta = params.didWin ? 26 : -14;

    if (params.mode === 'GAUNTLET' && params.didWin) {
      delta += Math.min(30, (params.gauntletStreakAfter || 1) * 5);
    }
  }

  const nextRating = Math.max(800, prev.rating + delta);
  const nextStreak = params.didWin ? prev.currentStreak + 1 : 0;
  const nextBestStreak = Math.max(prev.bestStreak, nextStreak);
  const nextGauntletBest =
    params.mode === 'GAUNTLET' && params.gauntletStreakAfter
      ? Math.max(prev.gauntletBestStreak, params.gauntletStreakAfter)
      : prev.gauntletBestStreak;

  const next: CareerStats = {
    rating: nextRating,
    wins: prev.wins + (params.didWin ? 1 : 0),
    losses: prev.losses + (params.didWin ? 0 : 1),
    currentStreak: nextStreak,
    bestStreak: nextBestStreak,
    gauntletBestStreak: nextGauntletBest,
    masterWins: prev.masterWins + (params.didWin && params.aiLevel === 'MASTER' ? 1 : 0),
    updatedAt: Date.now(),
  };

  saveCareerStats(next);
  const nextTier = getTierForRating(next.rating);

  return {
    prevStats: prev,
    nextStats: next,
    ratingDelta: next.rating - prev.rating,
    prevTier,
    nextTier,
    promoted: nextTier.minRating > prevTier.minRating,
  };
}

export interface GauntletOpponentSpec {
  round: number;
  aiLevel: AiLevel;
  bossTitle: string;
  deck: CustomDeckConfig;
}

/** 연승 챌린지 라운드(1~∞)에 맞춰 난이도와 입상 보스 덱을 자동 편성 */
export function buildGauntletOpponent(round: number): GauntletOpponentSpec {
  const safeRound = Math.max(1, round);
  const aiLevel: AiLevel = safeRound === 1 ? 'BASIC' : safeRound <= 3 ? 'SMART' : 'MASTER';

  const pool = COMMUNITY_DECK_PRESETS.length > 0 ? COMMUNITY_DECK_PRESETS : getDefaultPresets();
  const pickIdx = (safeRound * 3 + Math.floor(Math.random() * pool.length)) % pool.length;
  const preset = pool[pickIdx];
  const deck = presetToCustomDeck(preset);

  const tierTitle =
    aiLevel === 'BASIC'
      ? `[1R 정찰대] ${deck.leader.nameKr}`
      : aiLevel === 'SMART'
      ? `[${safeRound}R 숙련 입상자] ${deck.leader.nameKr}`
      : `[${safeRound}R 솔라리스 마스터] ${deck.leader.nameKr}`;

  return {
    round: safeRound,
    aiLevel,
    bossTitle: tierTitle,
    deck,
  };
}
