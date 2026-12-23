import { engineTick, engineTag, logTimestamp } from '../rng';
import {
  GameState,
  GamePhase,
  PlayerState,
  LogItem,
  LogBoardSnapshot,
  ActionCard,
  CharacterCard,
  AnyCard,
  PendingChoice,
  EffectDrawAnimation,
} from '../../types/tcg';
import { shuffleActionDeck } from '../../data/cards';
import { isEchoCard } from './cardRules';

export function spendConcertoCost(
  player: PlayerState,
  cost: number,
  spentConcertoIds?: string[]
): ActionCard[] {
  if (cost <= 0) return [];
  const spentCards: ActionCard[] = [];
  if (spentConcertoIds && spentConcertoIds.length === cost) {
    const remaining: ActionCard[] = [];
    for (const c of player.concertoZone) {
      if (spentConcertoIds.includes(c.id) && spentCards.length < cost) {
        spentCards.push(c);
      } else {
        remaining.push(c);
      }
    }
    player.concertoZone = remaining;
  } else {
    // 에코가 아닌 일반 카드를 먼저 소모하여 협주 에코 시너지 유지
    const nonEchoIndices: number[] = [];
    const echoIndices: number[] = [];
    player.concertoZone.forEach((c, idx) => {
      if (isEchoCard(c)) echoIndices.push(idx);
      else nonEchoIndices.push(idx);
    });
    const toSpendIdxSet = new Set([...nonEchoIndices, ...echoIndices].slice(0, cost));
    const remaining: ActionCard[] = [];
    player.concertoZone.forEach((c, idx) => {
      if (toSpendIdxSet.has(idx)) spentCards.push(c);
      else remaining.push(c);
    });
    player.concertoZone = remaining;
  }
  addCardsToDropZone(player, spentCards);
  return spentCards;
}


// 액션 덱이 0장이 된 경우 트래시 에리어의 모든 액션 카드를 뒷면으로 액션 덱으로 이동하고 셔플 (공식 Q&A Q4, Q5)
export function refreshActionDeckIfEmpty(player: PlayerState): boolean {
  if (player.actionDeck.length === 0 && player.dropZone.length > 0) {
    const actionDrops = player.dropZone
      .filter((c): c is ActionCard => c.kind === 'ACTION')
      .map((c) => ({ ...c, isRevealed: false }));
    if (actionDrops.length > 0) {
      player.actionDeck = shuffleActionDeck(actionDrops);
      player.dropZone = player.dropZone.filter((c) => c.kind === 'CHARACTER');
      return true;
    }
  }
  return false;
}

// 덱에서 카드 1장 추출 헬퍼 (덱 소진 시 드롭 존의 액션 카드를 분산 리셔플)
export function drawSingleCardFromDeck(player: PlayerState): ActionCard | null {
  refreshActionDeckIfEmpty(player);
  if (player.actionDeck.length > 0) {
    const drawn = player.actionDeck.shift()!;
    // 마지막 1장을 뽑아 덱이 0장이 된 경우에도 공식 룰에 따라 즉시 트래시 카드를 뒷면으로 덱으로 이동 및 셔플
    refreshActionDeckIfEmpty(player);
    return drawn;
  }
  return null;
}

// 카드 배열에서 고유 id 기준으로 중복 카드 제거 헬퍼
export function filterUniqueCardsById<T extends AnyCard>(cards: T[]): T[] {
  const seen = new Set<string>();
  return cards.filter((c) => {
    if (!c.id) return true;
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
}

// 캐릭터 슬롯 깊은 복제 헬퍼
export function cloneCharacterSlot(slot: CharacterCard | null | undefined): CharacterCard | null | undefined {
  if (!slot) return slot;
  return {
    ...slot,
    underlyingCards: slot.underlyingCards ? slot.underlyingCards.map((u) => ({ ...u })) : undefined,
  };
}

// 플레이어 상태 안전 깊은 복사 헬퍼 (React 불변성 보장 및 얕은 복사로 인한 참조 공유/중복 드로우 원천 차단)
export function clonePlayer(p: PlayerState): PlayerState {
  // 트래시 에리어(dropZone) 고유 ID 중복 방지 및 무결성 정제 (카드 복제 버그 원천 차단)
  const seenDropIds = new Set<string>();
  const cleanDropZone = (p.dropZone || []).filter((c) => {
    if (!c || !c.id) return false;
    if (seenDropIds.has(c.id)) return false;
    seenDropIds.add(c.id);
    return true;
  });

  return {
    ...p,
    hand: p.hand.map((c) => ({ ...c })),
    actionDeck: p.actionDeck.map((c) => ({ ...c })),
    characterDeck: p.characterDeck.map((c) => ({ ...c })),
    concertoZone: p.concertoZone.map((c) => ({ ...c })),
    dropZone: cleanDropZone.map((c) => ({ ...c })),
    actionArea: (p.actionArea || []).map((c) => ({ ...c })),
    clashCard: p.clashCard ? { ...p.clashCard } : null,
    pendingSpentConcertoIds: p.pendingSpentConcertoIds ? [...p.pendingSpentConcertoIds] : undefined,
    slots: {
      leader: cloneCharacterSlot(p.slots.leader)!,
      leftSupport: cloneCharacterSlot(p.slots.leftSupport) ?? null,
      rightSupport: cloneCharacterSlot(p.slots.rightSupport) ?? null,
    },
    actionFlags: { ...p.actionFlags },
  };
}

export const clonePlayerState = clonePlayer;

// 게임 상태 깊은 복제 헬퍼 (React 19 StrictMode 이중 호출 시 인플레이스 변이 방지)
export function cloneGameState(state: GameState): GameState {
  return {
    ...state,
    players: [clonePlayer(state.players[0]), clonePlayer(state.players[1])],
    logs: [...state.logs],
    pendingChoice: state.pendingChoice
      ? {
          ...state.pendingChoice,
          revealedCards: state.pendingChoice.revealedCards
            ? state.pendingChoice.revealedCards.map((c) => ({ ...c }))
            : [],
        }
      : null,
    pendingChoiceQueue: state.pendingChoiceQueue
      ? state.pendingChoiceQueue.map((ch) => ({
          ...ch,
          revealedCards: ch.revealedCards ? ch.revealedCards.map((c) => ({ ...c })) : [],
        }))
      : [],
    deferredChoices: state.deferredChoices
      ? state.deferredChoices.map((ch) => ({
          ...ch,
          revealedCards: ch.revealedCards ? ch.revealedCards.map((c) => ({ ...c })) : [],
        }))
      : [],
    deferredEffectDraws: state.deferredEffectDraws ? [...state.deferredEffectDraws] : [],
  };
}

// 손패 카드 추가 헬퍼 (고유 ID 중복 방지 및 인스턴스 격리 보장)
export function addCardsToHand(player: PlayerState, cards: ActionCard[]): void {
  const existingIds = new Set(player.hand.map((c) => c.id));
  for (const card of cards) {
    if (!card) continue;
    let cardToAdd = card;
    if (!cardToAdd.id || existingIds.has(cardToAdd.id)) {
      cardToAdd = {
        ...cardToAdd,
        id: `card-${cardToAdd.code || 'action'}-${player.id}-${engineTick()}-${engineTag()}`,
      };
    }
    player.hand.push(cardToAdd);
    existingIds.add(cardToAdd.id);
  }
}

// 트래시 에리어 카드 추가 헬퍼 (고유 ID 중복 방지, 카드 복제 원천 차단 및 구역 간 정합성 보장)
export function addCardsToDropZone(player: PlayerState, cards: (ActionCard | CharacterCard)[]): void {
  if (!player.dropZone) player.dropZone = [];
  const existingIds = new Set(player.dropZone.map((c) => c.id));
  for (const card of cards) {
    if (!card) continue;
    // 이미 트래시 에리어에 존재하는 카드(동일 고유 ID)는 절대 중복 추가하지 않음 (카드 복제 버그 원천 차단)
    if (card.id && existingIds.has(card.id)) {
      continue;
    }
    // 다른 구역(손패, 액션 에리어, 협주 에리어, 덱)에 남아있다면 정합성을 위해 제거
    if (player.hand) {
      player.hand = player.hand.filter((c) => c.id !== card.id);
    }
    if (player.actionArea) {
      player.actionArea = player.actionArea.filter((c) => c.id !== card.id);
    }
    if (player.concertoZone) {
      player.concertoZone = player.concertoZone.filter((c) => c.id !== card.id);
    }
    if (player.actionDeck) {
      player.actionDeck = player.actionDeck.filter((c) => c.id !== card.id);
    }
    player.dropZone.push(card);
    if (card.id) existingIds.add(card.id);
  }
}

// 협주 에리어 카드 충전/배치 헬퍼 (고유 ID 중복 방지 및 구역 간 정합성 보장)
export function addCardsToConcertoZone(player: PlayerState, cards: ActionCard[]): void {
  if (!player.concertoZone) player.concertoZone = [];
  const existingIds = new Set(player.concertoZone.map((c) => c.id));
  for (const card of cards) {
    if (!card) continue;
    if (card.id && existingIds.has(card.id)) {
      continue;
    }
    if (player.hand) {
      player.hand = player.hand.filter((c) => c.id !== card.id);
    }
    if (player.dropZone) {
      player.dropZone = player.dropZone.filter((c) => c.id !== card.id);
    }
    if (player.actionArea) {
      player.actionArea = player.actionArea.filter((c) => c.id !== card.id);
    }
    if (player.actionDeck) {
      player.actionDeck = player.actionDeck.filter((c) => c.id !== card.id);
    }
    player.concertoZone.push(card);
    if (card.id) existingIds.add(card.id);
  }
}


export function createBoardSnapshot(state: {
  turn: number;
  phase: GamePhase;
  activePlayerIndex: 0 | 1;
  players: [PlayerState, PlayerState];
}): LogBoardSnapshot | undefined {
  if (!state.players || !state.players[0] || !state.players[1]) return undefined;
  const p0 = state.players[0];
  const p1 = state.players[1];
  return {
    turn: state.turn,
    phase: state.phase,
    activePlayerIndex: state.activePlayerIndex,
    p0: {
      hp: p0.hp,
      maxHp: p0.maxHp,
      concerto: p0.concertoZone.length,
      leader: {
        nameKr: p0.slots.leader.nameKr,
        characterName: p0.slots.leader.characterName,
        level: p0.slots.leader.level ?? 0,
        artUrl: p0.slots.leader.artUrl,
        element: p0.slots.leader.element,
      },
      leftSupport: p0.slots.leftSupport
        ? {
            nameKr: p0.slots.leftSupport.nameKr,
            characterName: p0.slots.leftSupport.characterName,
            level: p0.slots.leftSupport.level ?? 0,
            artUrl: p0.slots.leftSupport.artUrl,
            element: p0.slots.leftSupport.element,
          }
        : undefined,
      rightSupport: p0.slots.rightSupport
        ? {
            nameKr: p0.slots.rightSupport.nameKr,
            characterName: p0.slots.rightSupport.characterName,
            level: p0.slots.rightSupport.level ?? 0,
            artUrl: p0.slots.rightSupport.artUrl,
            element: p0.slots.rightSupport.element,
          }
        : undefined,
      handCount: p0.hand.length,
      deckCount: p0.actionDeck.length,
      dropCount: p0.dropZone.length,
      // 카드 설명(description)은 싣지 않는다: 로그마다 반복돼 2인 대전 동기화 크기의 대부분을 차지했다.
      // 리플레이 화면은 code로 공식 설명을 찾아 쓴다 (BattleReplayStage toActionCard)
      handCards: p0.hand.map((c) => ({
        code: c.code,
        nameKr: c.nameKr,
        cost: c.cost,
        color: c.color,
        speed: c.speed,
        damage: c.damage,
        artUrl: c.artUrl,
      })),
    },
    p1: {
      hp: p1.hp,
      maxHp: p1.maxHp,
      concerto: p1.concertoZone.length,
      leader: {
        nameKr: p1.slots.leader.nameKr,
        characterName: p1.slots.leader.characterName,
        level: p1.slots.leader.level ?? 0,
        artUrl: p1.slots.leader.artUrl,
        element: p1.slots.leader.element,
      },
      leftSupport: p1.slots.leftSupport
        ? {
            nameKr: p1.slots.leftSupport.nameKr,
            characterName: p1.slots.leftSupport.characterName,
            level: p1.slots.leftSupport.level ?? 0,
            artUrl: p1.slots.leftSupport.artUrl,
            element: p1.slots.leftSupport.element,
          }
        : undefined,
      rightSupport: p1.slots.rightSupport
        ? {
            nameKr: p1.slots.rightSupport.nameKr,
            characterName: p1.slots.rightSupport.characterName,
            level: p1.slots.rightSupport.level ?? 0,
            artUrl: p1.slots.rightSupport.artUrl,
            element: p1.slots.rightSupport.element,
          }
        : undefined,
      handCount: p1.hand.length,
      deckCount: p1.actionDeck.length,
      dropCount: p1.dropZone.length,
      handCards: p1.hand.map((c) => ({
        code: c.code,
        nameKr: c.nameKr,
        cost: c.cost,
        color: c.color,
        speed: c.speed,
        damage: c.damage,
        artUrl: c.artUrl,
      })),
    },
    p0ClashCard: p0.clashCard
      ? {
          nameKr: p0.clashCard.nameKr,
          artUrl: p0.clashCard.artUrl,
          color: p0.clashCard.color,
          cost: p0.clashCard.cost,
          speed: p0.clashCard.speed,
          damage: p0.clashCard.damage,
        }
      : undefined,
    p1ClashCard: p1.clashCard
      ? {
          nameKr: p1.clashCard.nameKr,
          artUrl: p1.clashCard.artUrl,
          color: p1.clashCard.color,
          cost: p1.clashCard.cost,
          speed: p1.clashCard.speed,
          damage: p1.clashCard.damage,
        }
      : undefined,
    p0ActionCards: (p0.actionArea && p0.actionArea.length > 0)
      ? p0.actionArea.map((c) => ({
          code: c.code,
          nameKr: c.nameKr,
          cost: c.cost,
          color: c.color,
          speed: c.speed,
          damage: c.damage,
          artUrl: c.artUrl,
        }))
      : p0.clashCard
      ? [{
          code: p0.clashCard.code,
          nameKr: p0.clashCard.nameKr,
          cost: p0.clashCard.cost,
          color: p0.clashCard.color,
          speed: p0.clashCard.speed,
          damage: p0.clashCard.damage,
          artUrl: p0.clashCard.artUrl,
        }]
      : [],
    p1ActionCards: (p1.actionArea && p1.actionArea.length > 0)
      ? p1.actionArea.map((c) => ({
          code: c.code,
          nameKr: c.nameKr,
          cost: c.cost,
          color: c.color,
          speed: c.speed,
          damage: c.damage,
          artUrl: c.artUrl,
        }))
      : p1.clashCard
      ? [{
          code: p1.clashCard.code,
          nameKr: p1.clashCard.nameKr,
          cost: p1.clashCard.cost,
          color: p1.clashCard.color,
          speed: p1.clashCard.speed,
          damage: p1.clashCard.damage,
          artUrl: p1.clashCard.artUrl,
        }]
      : [],
  };
}

export function addLog(
  state: GameState,
  text: string,
  type: LogItem['type'],
  playerIndex?: 0 | 1,
  meta?: {
    cardArt?: string;
    cardName?: string;
    amount?: number;
    effectTag?: string;
    drawnCards?: ActionCard[];
  }
): GameState {
  const snapshot = createBoardSnapshot(state);

  const newLog: LogItem = {
    id: `log-${engineTick()}-${engineTag()}`,
    turn: state.turn,
    playerIndex,
    text,
    type,
    timestamp: logTimestamp(),
    cardArt: meta?.cardArt,
    cardName: meta?.cardName,
    amount: meta?.amount,
    effectTag: meta?.effectTag,
    drawnCards: meta?.drawnCards,
    snapshot,
  };
  return {
    ...state,
    logs: [newLog, ...state.logs].slice(0, 1000), // 최대 1000개 보관 (전체 경기 턴 로그 무손실 보존)
  };
}

// ==========================================
// 2. 멀리건 (Mulligan)
// ==========================================

export function queueChoice(state: GameState, choice: PendingChoice, isDeferred = false): GameState {
  let newState = { ...state };
  const shouldDefer = isDeferred || Boolean(newState.clashResult);
  if (shouldDefer) {
    const currentDeferred = newState.deferredChoices ? [...newState.deferredChoices] : [];
    if (currentDeferred.some((c) => c.id === choice.id)) return newState;
    newState.deferredChoices = [...currentDeferred, choice];
    newState.deferredChoice = choice;
  } else {
    if (!newState.pendingChoice) {
      newState.pendingChoice = choice;
    } else {
      if (newState.pendingChoice.id === choice.id) return newState;
      const currentQueue = newState.pendingChoiceQueue ? [...newState.pendingChoiceQueue] : [];
      if (currentQueue.some((c) => c.id === choice.id)) return newState;
      newState.pendingChoiceQueue = [...currentQueue, choice];
    }
  }
  return newState;
}

// 효과 드로우 애니메이션 큐잉 헬퍼 (대결 판정 중 발생 시 보류 처리하여 화면 겹침 방지)
export function queueEffectDraw(state: GameState, drawAnim: EffectDrawAnimation, forceDefer = false): GameState {
  let newState = { ...state };
  const shouldDefer = forceDefer || Boolean(newState.clashResult);
  if (shouldDefer) {
    const currentDeferred = newState.deferredEffectDraws ? [...newState.deferredEffectDraws] : [];
    newState.deferredEffectDraws = [...currentDeferred, drawAnim];
    newState.deferredEffectDraw = drawAnim;
  } else {
    if (!newState.lastEffectDraw) {
      newState.lastEffectDraw = drawAnim;
    } else {
      const currentDeferred = newState.deferredEffectDraws ? [...newState.deferredEffectDraws] : [];
      newState.deferredEffectDraws = [...currentDeferred, drawAnim];
    }
  }
  return newState;
}


// 승패 판정
export function checkGameOver(state: GameState): GameState {
  const p0Hp = state.players[0].hp;
  const p1Hp = state.players[1].hp;

  if (p0Hp <= 0 || p1Hp <= 0) {
    const winnerIdx: 0 | 1 = p0Hp <= 0 ? 1 : 0;
    const winnerName = state.players[winnerIdx].name;
    const loserName = state.players[winnerIdx === 0 ? 1 : 0].name;

    const p0 = clonePlayer(state.players[0]);
    const p1 = clonePlayer(state.players[1]);
    p0.comboCount = 0;
    p0.comboUnlimited = false;
    p0.clashCard = null;
    p0.clashCardReady = false;
    p1.comboCount = 0;
    p1.comboUnlimited = false;
    p1.clashCard = null;
    p1.clashCardReady = false;

    const endState: GameState = {
      ...state,
      players: [p0, p1],
      phase: 'GAME_OVER',
      winner: winnerIdx,
      clashResult: null,
      lastComboStrike: null,
      pendingChoice: null,
      pendingChoiceQueue: [],
      deferredChoice: null,
      deferredChoices: [],
      lastEffectDraw: null,
      deferredEffectDraw: null,
      deferredEffectDraws: [],
    };

    const alreadyLoggedGameOver = state.logs.some((l) => l.text.includes('[게임 종료]'));
    if (alreadyLoggedGameOver) {
      return endState;
    }

    return addLog(
      endState,
      `🏆 [게임 종료] ${loserName}의 생명력이 0이 되어, ${winnerName}이(가) 최종 승리했습니다!`,
      'SYSTEM'
    );
  }
  return state;
}

// ==========================================
// 9. 선택 발동 효과 해결 (PendingChoice)
// ==========================================
