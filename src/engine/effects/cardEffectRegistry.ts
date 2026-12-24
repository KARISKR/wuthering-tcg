import type {
  ActionCard,
  CharacterCard,
  GameState,
  PlayerState,
  TriggeredEffectEvent,
} from '../../types/tcg';

export interface CostCalcContext {
  player: PlayerState;
  card: ActionCard;
  baseCost: number;
}

export interface SpeedCalcContext {
  state?: GameState;
  player: PlayerState;
  opponent?: PlayerState;
  card: ActionCard;
  opponentCard?: ActionCard | null;
  baseSpeed: number;
}

export interface DamageCalcContext {
  state?: GameState;
  player: PlayerState;
  opponent?: PlayerState;
  card: ActionCard;
  isComboStep: boolean;
  actionArea: ActionCard[];
}

export interface BattlePhaseStartHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  opponentIndex: 0 | 1;
  card: CharacterCard;
}

export interface BattleStepHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  opponentIndex: 0 | 1;
  card: ActionCard;
  opponentCard: ActionCard | null;
}

export interface JudgmentHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  opponentIndex: 0 | 1;
  card: ActionCard;
  didWin: boolean;
  hadDominanceOnLoss: boolean;
  triggeredEffects: TriggeredEffectEvent[];
}

export interface ComboStepHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  opponentIndex: 0 | 1;
  card: ActionCard;
  currentDamage: number;
  discardForBonusDmgId?: string;
}

export interface ComboStepHookResult {
  state: GameState;
  damageDelta?: number;
  terminateCombo?: boolean;
}

export interface BattleEndHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  opponentIndex: 0 | 1;
  card: ActionCard;
}

export interface CharacterEvolutionHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  slotKey: 'leader' | 'leftSupport' | 'rightSupport';
  evolvedCard: CharacterCard;
}

export interface EndPhaseHookContext {
  state: GameState;
  playerIndex: 0 | 1;
  card: CharacterCard | ActionCard;
}

export interface CardAiHint {
  /** 기본 카드 가치 보정 */
  baseBonus?: number;
  /** 대결 오프너 우선도 보정 (양수: 대결 선호, 음수: 연격 선호) */
  clashOpenerBias?: number;
  /** 연격(COMBO_STEP) 시전 우선순위 점수 */
  comboOrderPriority?: number;
  /** 우세(hasDominance) 상태에서 패배 시에도 얻는 기대 이득 */
  dominanceLossReward?: number;
  /** 손패 보존 가치 (높을수록 협주 충전/버리기에서 보호) */
  keepPriority?: number;
  /** 전술 HUD 프리뷰에 표시할 요약 시너지 태그 */
  tacticalTag?: string;
}

/**
 * 선언형 카드 효과 플러그인 인터페이스.
 * 신규 확장팩(BP02 등) 출시 시 거대한 엔진 본체를 수정할 필요 없이
 * 카드 코드별 훅만 등록하면 엔진·수읽기 AI·전술 프리뷰 HUD가 자동으로 연동됩니다.
 */
export interface CardEffectPlugin {
  code: string;
  pack?: string;
  summary?: string;
  calcCostDelta?: (ctx: CostCalcContext) => number;
  calcBattleSpeed?: (ctx: SpeedCalcContext) => number | undefined;
  calcBonusDamage?: (ctx: DamageCalcContext) => number;
  onBattlePhaseStart?: (ctx: BattlePhaseStartHookContext) => GameState;
  onBattleStep?: (ctx: BattleStepHookContext) => GameState;
  onJudgment?: (ctx: JudgmentHookContext) => GameState;
  onComboStep?: (ctx: ComboStepHookContext) => ComboStepHookResult;
  onBattlePhaseEnd?: (ctx: BattleEndHookContext) => GameState;
  onCharacterEvolution?: (ctx: CharacterEvolutionHookContext) => GameState;
  onEndPhase?: (ctx: EndPhaseHookContext) => GameState;
  aiHint?: CardAiHint;
}

const REGISTRY = new Map<string, CardEffectPlugin>();

export function normalizeCardCode(code?: string): string {
  return (code || '').split('_')[0].trim().toUpperCase();
}

export function registerCardEffect(plugin: CardEffectPlugin): void {
  const key = normalizeCardCode(plugin.code);
  if (!key) return;
  REGISTRY.set(key, { ...plugin, code: key });
}

export function registerPackEffects(packCode: string, plugins: CardEffectPlugin[]): void {
  for (const p of plugins) {
    registerCardEffect({ ...p, pack: p.pack || packCode });
  }
}

export function getCardEffect(code?: string): CardEffectPlugin | undefined {
  const key = normalizeCardCode(code);
  return key ? REGISTRY.get(key) : undefined;
}

export function getAllRegisteredCardEffects(): CardEffectPlugin[] {
  return Array.from(REGISTRY.values());
}
