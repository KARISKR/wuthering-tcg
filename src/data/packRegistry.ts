import type { OfficialCardData } from './officialCards';

export interface CardPackMeta {
  /** 팩 코드 접두사 (예: 'SD01', 'BP01', 'TP01', 'BP02') */
  code: string;
  /** 도감·덱 빌더 표시용 짧은 이름 */
  shortLabel: string;
  /** 정식 팩 명칭 */
  fullName: string;
  /** 정렬 우선순위 (낮을수록 먼저 표시) */
  order: number;
  /** 출시 상태 */
  status: 'RELEASED' | 'UPCOMING';
  /** 출시(예정)일 */
  releaseDate?: string;
  /** 테마 강조 색상 클래스 */
  badgeClass: string;
}

/**
 * 중앙 확장팩 메타데이터 레지스트리.
 * - 1월 30일 신규 확장팩(BP02 등) 출시 시 expansions/bp02.ts에 카드 데이터만 추가하면
 *   도감 필터, 덱 빌더 필터, 덱 코드 인코더, 오프라인 에셋 목록에 자동 반영됩니다.
 */
export const CARD_PACK_REGISTRY: CardPackMeta[] = [
  {
    code: 'SD01',
    shortLabel: 'SD01',
    fullName: '스타터 덱 01: 회절과 용융',
    order: 1,
    status: 'RELEASED',
    releaseDate: '2026-09-30',
    badgeClass: 'border-amber-400/50 bg-amber-500/15 text-amber-200',
  },
  {
    code: 'SD02',
    shortLabel: 'SD02',
    fullName: '스타터 덱 02: 응결과 회절',
    order: 2,
    status: 'RELEASED',
    releaseDate: '2026-09-30',
    badgeClass: 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200',
  },
  {
    code: 'BP01',
    shortLabel: 'BP01',
    fullName: '부스터 팩 제1탄: 끝없는 별바다의 인도',
    order: 3,
    status: 'RELEASED',
    releaseDate: '2026-09-30',
    badgeClass: 'border-indigo-400/50 bg-indigo-500/15 text-indigo-200',
  },
  {
    code: 'TP01',
    shortLabel: 'TP01',
    fullName: '테마 대회 프로모 팩 제1탄',
    order: 4,
    status: 'RELEASED',
    releaseDate: '2026-11-15',
    badgeClass: 'border-rose-400/50 bg-rose-500/15 text-rose-200',
  },
  {
    code: 'BP02',
    shortLabel: 'BP02',
    fullName: '부스터 팩 제2탄 (신규 확장팩)',
    order: 5,
    status: 'UPCOMING',
    releaseDate: '2027-01-30',
    badgeClass: 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200',
  },
  {
    code: 'TP02',
    shortLabel: 'TP02',
    fullName: '테마 대회 프로모 팩 제2탄',
    order: 6,
    status: 'UPCOMING',
    badgeClass: 'border-fuchsia-400/50 bg-fuchsia-500/15 text-fuchsia-200',
  },
  {
    code: 'SD03',
    shortLabel: 'SD03',
    fullName: '스타터 덱 03',
    order: 7,
    status: 'UPCOMING',
    badgeClass: 'border-orange-400/50 bg-orange-500/15 text-orange-200',
  },
];

const PACK_MAP = new Map<string, CardPackMeta>(CARD_PACK_REGISTRY.map((p) => [p.code, p]));

export function getPackPrefix(cardCode: string): string {
  const base = (cardCode || '').split('_')[0];
  return (base.split('-')[0] || '').toUpperCase();
}

export function getPackOrder(packPrefix: string): number {
  return PACK_MAP.get(packPrefix.toUpperCase())?.order ?? 99;
}

export function getPackMeta(packPrefix: string): CardPackMeta | undefined {
  return PACK_MAP.get(packPrefix.toUpperCase());
}

/** 실제 카드가 1장 이상 등록된 모든 활성 확장팩 목록을 정렬 순서대로 반환 */
export function getActivePacksFromCards(cards: ReadonlyArray<Pick<OfficialCardData, 'code'>>): CardPackMeta[] {
  const presentCodes = new Set<string>();
  for (const c of cards) {
    const pre = getPackPrefix(c.code);
    if (pre) presentCodes.add(pre);
  }

  const known = CARD_PACK_REGISTRY.filter((p) => presentCodes.has(p.code));
  const unknownCodes = Array.from(presentCodes).filter((code) => !PACK_MAP.has(code)).sort();
  const unknownMetas: CardPackMeta[] = unknownCodes.map((code, idx) => ({
    code,
    shortLabel: code,
    fullName: `확장팩 ${code}`,
    order: 50 + idx,
    status: 'RELEASED',
    badgeClass: 'border-slate-400/50 bg-slate-500/15 text-slate-200',
  }));

  return [...known, ...unknownMetas].sort((a, b) => a.order - b.order);
}
