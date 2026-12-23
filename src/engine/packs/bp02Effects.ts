import {
  registerPackEffects,
  type CardEffectPlugin,
} from '../effects/cardEffectRegistry';

/**
 * [2027-01-30 출시 대비] 부스터 팩 제2탄 (BP02) 및 신규 프로모 카드 효과 플러그인 모듈.
 *
 * 사용 예시:
 * ```ts
 * {
 *   code: 'BP02-001',
 *   summary: '【우세】【배틀】 스피드 +4 / 【판정】 승리 시 카드 1장 드로우',
 *   calcBattleSpeed: ({ player, baseSpeed }) => (player.hasDominance ? baseSpeed + 4 : baseSpeed),
 *   onJudgment: ({ state, playerIndex, didWin }) => { ... },
 *   aiHint: { clashOpenerBias: 2.0, tacticalTag: '우세 시 속도+4' },
 * }
 * ```
 */
export const BP02_CARD_EFFECTS: CardEffectPlugin[] = [];

// 현재 TP01 주요 시너지 메타데이터도 레지스트리에 함께 등록해 전술 프리뷰 HUD 및 AI가 즉시 참조하도록 구성
export const TP01_CARD_METADATA: CardEffectPlugin[] = [
  {
    code: 'TP01-001',
    pack: 'TP01',
    summary: '【우세】 파수인 리더 시 스피드 14 · 승리 시 트래시 파수인 카드 회수',
    aiHint: { clashOpenerBias: 1.8, tacticalTag: '우세 시 SPD 14 · 파수인 회수' },
  },
  {
    code: 'TP01-002',
    pack: 'TP01',
    summary: '배틀 종료 시 트래시의 「넝쿨의 춤」 회수',
    aiHint: { comboOrderPriority: 260, tacticalTag: '넝쿨의 춤 회수' },
  },
  {
    code: 'TP01-003',
    pack: 'TP01',
    summary: '【우세】 상대 스피드 11+ 시 스피드 20 카운터',
    aiHint: { clashOpenerBias: 1.5, tacticalTag: '우세·고속 상대 SPD 20' },
  },
  {
    code: 'TP01-004',
    pack: 'TP01',
    summary: '승리 또는 【우세】 패배 시 캐릭터 무료 레벨업',
    aiHint: { dominanceLossReward: 5.5, tacticalTag: '우세 패배 시에도 무료 진화' },
  },
  {
    code: 'TP01-005',
    pack: 'TP01',
    summary: '승리 또는 【우세】 패배 시 덱 위 2장 협주 충전',
    aiHint: { dominanceLossReward: 2.2, tacticalTag: '우세 패배 시에도 협주 +2' },
  },
];

let initialized = false;
export function ensureBuiltInPackEffectsRegistered(): void {
  if (initialized) return;
  initialized = true;
  registerPackEffects('TP01', TP01_CARD_METADATA);
  registerPackEffects('BP02', BP02_CARD_EFFECTS);
}
