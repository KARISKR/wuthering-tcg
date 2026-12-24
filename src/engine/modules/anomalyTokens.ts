import { engineRandom } from '../rng';
import type { AnomalyTokenType, CharacterCard, GameState, PlayerState } from '../../types/tcg';
import { addLog, clonePlayer } from './stateUtils';

export type CharacterSlotKey = 'leader' | 'leftSupport' | 'rightSupport';

export interface AnomalyTokenMeta {
  code: string;
  nameKr: string;
  shortLabel: string;
  element: string;
  description: string;
}

export const ANOMALY_TOKEN_META: Record<AnomalyTokenType, AnomalyTokenMeta> = {
  AERO_EROSION: {
    code: 'BP02-086',
    nameKr: '풍식 효과',
    shortLabel: '풍식',
    element: '기류',
    description:
      '「풍식 효과」 토큰의 스킬은 1턴에 1회만 발동할 수 있다. 이 토큰이 제거되면 자신의 패에서 랜덤으로 카드 1장을 자신의 덱 아래에 배치한다. 이번 턴 종료 시, 카드 1장을 뽑는다.',
  },
};

const SLOT_KEYS: readonly CharacterSlotKey[] = ['leader', 'leftSupport', 'rightSupport'];

export function countSlotAnomalyTokens(
  char: CharacterCard | null | undefined,
  tokenType?: AnomalyTokenType
): number {
  if (!char?.anomalyTokens?.length) return 0;
  if (!tokenType) return char.anomalyTokens.length;
  return char.anomalyTokens.filter((t) => t === tokenType).length;
}

export function countPlayerAnomalyTokens(
  player: PlayerState,
  tokenType?: AnomalyTokenType
): number {
  return SLOT_KEYS.reduce(
    (sum, key) => sum + countSlotAnomalyTokens(player.slots[key], tokenType),
    0
  );
}

export function getSlotsWithAnomalyToken(
  player: PlayerState,
  tokenType: AnomalyTokenType
): Array<CharacterSlotKey> {
  return SLOT_KEYS.filter((key) => countSlotAnomalyTokens(player.slots[key], tokenType) > 0);
}

export function placeAnomalyToken(
  state: GameState,
  targetPlayerIndex: 0 | 1,
  slotKey: CharacterSlotKey,
  tokenType: AnomalyTokenType,
  count = 1,
  sourceName?: string
): GameState {
  if (count <= 0) return state;

  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const players: [PlayerState, PlayerState] = [p0, p1];
  const targetPlayer = players[targetPlayerIndex];
  const targetChar = targetPlayer.slots[slotKey];

  if (!targetChar) return state;

  const existing = targetChar.anomalyTokens ? [...targetChar.anomalyTokens] : [];
  for (let i = 0; i < count; i++) {
    existing.push(tokenType);
  }
  targetChar.anomalyTokens = existing;

  const meta = ANOMALY_TOKEN_META[tokenType];
  const sourcePrefix = sourceName ? `[${sourceName}] ` : '';
  const newState: GameState = { ...state, players };

  return addLog(
    newState,
    `[이상 효과 부여] ${sourcePrefix}${targetPlayer.name}의 [${targetChar.nameKr}] 아래에 「${meta.nameKr}」 토큰 ${count}장을 배치했습니다. (보유: ${countSlotAnomalyTokens(targetChar, tokenType)}장)`,
    'ACTION',
    targetPlayerIndex,
    {
      cardArt: targetChar.artUrl,
      cardName: targetChar.nameKr,
      effectTag: `${meta.shortLabel} +${count}`,
    }
  );
}

export function removeAnomalyToken(
  state: GameState,
  targetPlayerIndex: 0 | 1,
  slotKey: CharacterSlotKey,
  tokenType: AnomalyTokenType,
  count = 1,
  sourceName?: string
): { state: GameState; removedCount: number; skillTriggered: boolean } {
  if (count <= 0) {
    return { state, removedCount: 0, skillTriggered: false };
  }

  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const players: [PlayerState, PlayerState] = [p0, p1];
  const targetPlayer = players[targetPlayerIndex];
  const targetChar = targetPlayer.slots[slotKey];

  if (!targetChar?.anomalyTokens?.length) {
    return { state, removedCount: 0, skillTriggered: false };
  }

  let removedCount = 0;
  const remaining: AnomalyTokenType[] = [];
  for (const token of targetChar.anomalyTokens) {
    if (token === tokenType && removedCount < count) {
      removedCount += 1;
    } else {
      remaining.push(token);
    }
  }

  if (removedCount === 0) {
    return { state, removedCount: 0, skillTriggered: false };
  }

  targetChar.anomalyTokens = remaining.length > 0 ? remaining : undefined;

  const meta = ANOMALY_TOKEN_META[tokenType];
  const sourcePrefix = sourceName ? `[${sourceName}] ` : '';
  let newState: GameState = { ...state, players };

  newState = addLog(
    newState,
    `[이상 효과 제거] ${sourcePrefix}${targetPlayer.name}의 [${targetChar.nameKr}]에서 「${meta.nameKr}」 토큰 ${removedCount}장을 제거했습니다.`,
    'ACTION',
    targetPlayerIndex,
    {
      cardArt: targetChar.artUrl,
      cardName: targetChar.nameKr,
      effectTag: `${meta.shortLabel} -${removedCount}`,
    }
  );

  let skillTriggered = false;
  if (
    tokenType === 'AERO_EROSION' &&
    !targetPlayer.actionFlags.aeroErosionTriggeredThisTurn
  ) {
    targetPlayer.actionFlags.aeroErosionTriggeredThisTurn = true;
    skillTriggered = true;

    if (targetPlayer.hand.length > 0) {
      const randIdx = Math.floor(engineRandom() * targetPlayer.hand.length);
      const [movedCard] = targetPlayer.hand.splice(randIdx, 1);
      if (movedCard) {
        targetPlayer.actionDeck.push(movedCard);
        targetPlayer.actionFlags.pendingAeroErosionEndDraws =
          (targetPlayer.actionFlags.pendingAeroErosionEndDraws || 0) + 1;
        newState = addLog(
          newState,
          `[풍식 효과 발동] ${targetPlayer.name}의 패에서 무작위 카드 [${movedCard.nameKr}] 1장을 액션 덱 맨 아래에 배치했습니다. 이번 턴 종료 시 카드 1장을 뽑습니다.`,
          'ACTION',
          targetPlayerIndex,
          {
            cardArt: movedCard.artUrl,
            cardName: movedCard.nameKr,
            effectTag: '풍식 효과 발동',
          }
        );
      }
    } else {
      newState = addLog(
        newState,
        `[풍식 효과 발동] ${targetPlayer.name}의 패가 비어 있어 덱 아래로 배치할 카드가 없습니다.`,
        'ACTION',
        targetPlayerIndex,
        { effectTag: '풍식 효과 발동' }
      );
    }
  }

  return { state: newState, removedCount, skillTriggered };
}

export function removeAnomalyTokensFromPlayer(
  state: GameState,
  targetPlayerIndex: 0 | 1,
  tokenType: AnomalyTokenType,
  count = 1,
  sourceName?: string
): { state: GameState; removedCount: number; skillTriggered: boolean } {
  if (count <= 0) {
    return { state, removedCount: 0, skillTriggered: false };
  }

  let currentState = state;
  let totalRemoved = 0;
  let anySkillTriggered = false;

  for (const slotKey of SLOT_KEYS) {
    if (totalRemoved >= count) break;
    const available = countSlotAnomalyTokens(
      currentState.players[targetPlayerIndex].slots[slotKey],
      tokenType
    );
    if (available <= 0) continue;

    const toRemove = Math.min(count - totalRemoved, available);
    const res = removeAnomalyToken(
      currentState,
      targetPlayerIndex,
      slotKey,
      tokenType,
      toRemove,
      sourceName
    );
    currentState = res.state;
    totalRemoved += res.removedCount;
    if (res.skillTriggered) anySkillTriggered = true;
  }

  return {
    state: currentState,
    removedCount: totalRemoved,
    skillTriggered: anySkillTriggered,
  };
}
