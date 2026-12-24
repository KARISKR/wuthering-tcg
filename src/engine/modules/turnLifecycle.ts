import { engineRandom, engineTick, engineTag, seedEngineRng, newEngineSeed, logTimestamp } from '../rng';
import { emitUpgradeFx, emitEffectFx, engineFxMark, engineEffectsSince } from '../fxSink';
import { OFFICIAL_CARDS } from '../../data/officialCards';
import {
  GameState,
  PlayerState,
  GamePhase,
  LogItem,
  ActionCard,
  CharacterCard,
  TriggeredEffectEvent,
  CustomDeckConfig,
  PendingChoice,
  EffectDrawAnimation,
  ElementType,
} from '../../types/tcg';
import {
  generateStarterActionDeck,
  STARTER_PRESETS,
  StarterDeckPreset,
  shuffleArray,
  shuffleActionDeck,
  ALL_CHARACTERS,
} from '../../data/cards';
import { ensureBuiltInPackEffectsRegistered } from '../packs/bp02Effects';
import {
  isSameCharacter,
  getAllCardsInSlot,
  getActiveCharacterCards,
  hasActiveCharacterSkill,
  slotHasCharacterSkill,
  playerHasCharacterSkill,
  canLeaderUseCard,
  getEffectiveCardCost,
  isNormalAttackCard,
  findEvolutionCard,
  isIntroSkillCard,
} from './cardRules';
import {
  spendConcertoCost,
  refreshActionDeckIfEmpty,
  drawSingleCardFromDeck,
  clonePlayer,
  addCardsToHand,
  addCardsToDropZone,
  addCardsToConcertoZone,
  createBoardSnapshot,
  addLog,
  queueChoice,
  queueEffectDraw,
  checkGameOver,
} from './stateUtils';
import {
  applyCharacterEvolutionSkills,
  triggerShorekeeperSwitchSkill,
  recordHpChange,
  triggerShorekeeperHealPassive,
  applyDamageWithLeaderModifiers,
} from './damageAndPassives';
import { applyBattleStepSkills, finishClashJudgment } from './clashAndJudgment';
import { continuePostClashOrBattlePhase, checkHandOverflowOrEndTurn } from './comboAndBattleEnd';

// 커스텀 덱(프리셋 포함) 기반으로 한쪽 플레이어의 액션 덱과 캐릭터 덱 구성
function buildSideFromCustomDeck(custom: CustomDeckConfig): { deck: ActionCard[]; preset: StarterDeckPreset } {
  // 사용자가 캐릭터 덱(3~15장)을 직접 편성한 경우
  if (custom.characterDeck && custom.characterDeck.length >= 3) {
    const charDeckList = [...custom.characterDeck];

    // 필드 출전용 Lv.0 카드 3장 확보
    let leaderChar = custom.leader;
    let leftChar = custom.leftSupport;
    let rightChar = custom.rightSupport;

    // 만약 leader/left/right가 유효하지 않은 경우, characterDeck 내의 Lv.0 카드로 자동 배정
    const lv0Cards = charDeckList.filter((c) => c.level === 0);
    const uniqueLv0Map = new Map<string, CharacterCard>();
    lv0Cards.forEach((c) => {
      const name = c.characterName || c.nameKr;
      if (!uniqueLv0Map.has(name)) uniqueLv0Map.set(name, c);
    });
    const uniqueLv0List = Array.from(uniqueLv0Map.values());

    if (!leaderChar || !charDeckList.some((c) => c.code === leaderChar.code)) {
      leaderChar = uniqueLv0List[0] || charDeckList[0];
    }
    if (!leftChar || leftChar.characterName === leaderChar.characterName) {
      leftChar = uniqueLv0List.find((c) => c.characterName !== leaderChar.characterName) || uniqueLv0List[1] || charDeckList[1];
    }
    if (!rightChar || rightChar.characterName === leaderChar.characterName || rightChar.characterName === leftChar.characterName) {
      rightChar = uniqueLv0List.find((c) => c.characterName !== leaderChar.characterName && c.characterName !== leftChar.characterName) || uniqueLv0List[2] || charDeckList[2];
    }

    // 필드에 배치된 시작 3장을 제외한 나머지 카드들이 게임 중 레벨업(진화)용 캐릭터 덱이 됨
    // (동일 카드가 여러 장 있으면 1장만 필드로 나가고 나머지는 캐릭터 덱에 남음)
    const deployedIds = new Set<string>();
    const deployedCodes = [leaderChar.code, leftChar.code, rightChar.code];
    
    // 필드에 나간 카드 1장씩 제외
    const remainingDeck: CharacterCard[] = [];
    const usedCounts = new Map<string, number>();
    deployedCodes.forEach((cd) => usedCounts.set(cd, (usedCounts.get(cd) || 0) + 1));

    charDeckList.forEach((c) => {
      const needToDeduct = usedCounts.get(c.code) || 0;
      if (needToDeduct > 0 && c.level === 0) {
        usedCounts.set(c.code, needToDeduct - 1);
      } else {
        remainingDeck.push(c);
      }
    });

    return {
      deck: shuffleActionDeck([...custom.actionCards]),
      preset: {
        id: 'STARTER_CUSTOM',
        nameKr: custom.name,
        leader: leaderChar,
        leftSupport: leftChar,
        rightSupport: rightChar,
        characterDeck: remainingDeck,
      },
    };
  }

  // 기존 하위 호환 로직 (characterDeck 필드가 없는 구버전 덱)
  const selectedChars = [custom.leader, custom.leftSupport, custom.rightSupport];
  const seen = new Set<string>();
  const evolutionCards = OFFICIAL_CARDS.filter(
    (c) =>
      c.kind === 'CHARACTER' &&
      (c.level === 1 || c.level === 2) &&
      selectedChars.some((slotChar) => {
        const cIsFemale = c.nameKr.includes('방랑자(여)');
        const cIsMale = c.nameKr.includes('방랑자(남)');
        const slotIsFemale = slotChar.nameKr.includes('방랑자(여)') || slotChar.characterName.includes('방랑자(여)');
        const slotIsMale = slotChar.nameKr.includes('방랑자(남)') || slotChar.characterName.includes('방랑자(남)');

        if (cIsFemale || slotIsFemale || cIsMale || slotIsMale) {
          if (cIsFemale && slotIsFemale) return true;
          if (cIsMale && slotIsMale) return true;
          return false;
        }

        const slotName = slotChar.characterName || slotChar.nameKr;
        return c.nameKr.includes(slotName) || c.characterName?.includes(slotName);
      })
  )
    .filter((c) => {
      let charName = c.characterName || c.nameKr;
      if (c.nameKr.includes('방랑자(여)')) charName = '방랑자(여)';
      else if (c.nameKr.includes('방랑자(남)')) charName = '방랑자(남)';

      const key = `${charName}-${c.level}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((c) => {
      let charName = c.characterName || c.nameKr;
      if (c.nameKr.includes('방랑자(여)')) charName = '방랑자(여)';
      else if (c.nameKr.includes('방랑자(남)')) charName = '방랑자(남)';

      return {
        id: c.id,
        kind: 'CHARACTER' as const,
        code: c.code,
        characterName: charName,
        nameKr: c.nameKr,
        level: (c.level ?? 1) as 1 | 2,
        element: c.element as ElementType, // 캐릭터는 항상 속성이 있음 (null은 액션 카드만)
        artUrl: c.artUrl,
        description: c.description,
        leaderSkill: c.description,
        clashSkill: c.description,
      };
    });

  return {
    deck: shuffleActionDeck([...custom.actionCards]),
    preset: {
      id: 'STARTER_ROVER',
      nameKr: custom.name,
      leader: custom.leader,
      leftSupport: custom.leftSupport,
      rightSupport: custom.rightSupport,
      characterDeck: evolutionCards,
    },
  };
}



export function createInitialGameState(
  p0PresetKey: 'STARTER_ROVER' | 'STARTER_CHIXIA' = 'STARTER_ROVER',
  p1PresetKey: 'STARTER_ROVER' | 'STARTER_CHIXIA' = 'STARTER_CHIXIA',
  gameMode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER' = 'AI',
  p0CustomDeck?: CustomDeckConfig | null,
  p1CustomDeck?: CustomDeckConfig | null,
  p0CustomName?: string,
  p1CustomName?: string,
  /** [WP6] 같은 시드 + 같은 엔진 호출 순서면 항상 같은 게임이 재현됨. 생략하면 무작위 시드 */
  seed?: number
): GameState {
  const rngSeed = (seed ?? newEngineSeed()) >>> 0;
  seedEngineRng(rngSeed);
  let p0Deck = generateStarterActionDeck(p0PresetKey);
  let p1Deck = generateStarterActionDeck(p1PresetKey);
  let p0PresetObj = STARTER_PRESETS[p0PresetKey];
  let p1PresetObj = STARTER_PRESETS[p1PresetKey];

  // 커스텀 덱이 주어진 경우 해당 플레이어 세팅 교체 (양쪽 모두 지원)
  if (p0CustomDeck && p0CustomDeck.actionCards.length >= 40) {
    const built = buildSideFromCustomDeck(p0CustomDeck);
    p0Deck = built.deck;
    p0PresetObj = built.preset;
  }
  if (p1CustomDeck && p1CustomDeck.actionCards.length >= 40) {
    const built = buildSideFromCustomDeck(p1CustomDeck);
    p1Deck = built.deck;
    p1PresetObj = built.preset;
  }

  // 모든 액션 카드에 배틀 인스턴스 전용 고유 ID 재부여 및 디클러스터링 셔플
  p0Deck = shuffleActionDeck(
    p0Deck.map((c, i) => ({
      ...c,
      id: `card-${c.code}-p0-${i}-${engineTick()}-${engineTag()}`,
    }))
  );
  p1Deck = shuffleActionDeck(
    p1Deck.map((c, i) => ({
      ...c,
      id: `card-${c.code}-p1-${i}-${engineTick()}-${engineTag()}`,
    }))
  );

  // 초기 5장 드로우
  const p0Hand = p0Deck.splice(0, 5);
  const p1Hand = p1Deck.splice(0, 5);

  const player0: PlayerState = createPlayerState(
    'p0',
    p0CustomName || '플레이어 (당신)',
    p0PresetObj,
    p0Deck,
    p0Hand,
    false
  );

  const player1: PlayerState = createPlayerState(
    'p1',
    p1CustomName || (gameMode === 'AI' ? '상대 (AI 봇)' : '상대 (플레이어 2)'),
    p1PresetObj,
    p1Deck,
    p1Hand,
    gameMode === 'AI'
  );

  const initSnapshot = createBoardSnapshot({
    turn: 1,
    phase: 'LEADER_SELECT',
    activePlayerIndex: 0,
    players: [player0, player1],
  });

  const initialLogs: LogItem[] = [
    {
      id: `log-init-1`,
      turn: 1,
      text: `《명조: 대결 (Wuthering Waves TCG)》 배틀이 시작되었습니다!`,
      type: 'SYSTEM',
      timestamp: logTimestamp(),
      snapshot: initSnapshot,
    },
    {
      id: `log-init-2`,
      turn: 1,
      text: `출격할 시작 리더(LEADER) 카드를 선택하세요.`,
      type: 'SYSTEM',
      timestamp: logTimestamp(),
      snapshot: initSnapshot,
    },
  ];

  return {
    rngSeed,
    seed: rngSeed,
    turn: 1,
    activePlayerIndex: 0, // 플레이어 선공 기본값 (주사위 결정 시 갱신)
    firstPlayerIndex: 0,
    firstTurnDrawCompleted: false,
    phase: 'LEADER_SELECT',
    players: [player0, player1],
    clashResult: null,
    lastComboStrike: null,
    winner: null,
    logs: initialLogs,
    gameMode,
  };
}

/**
 * AI용 시작 리더 자동 분석 및 최적 선택
 */
export function decideAiStartingLeader(aiPlayer: PlayerState): string {
  const chars = [aiPlayer.slots.leader, aiPlayer.slots.leftSupport, aiPlayer.slots.rightSupport].filter(Boolean) as CharacterCard[];
  if (chars.length <= 1) return chars[0]?.characterName || '방랑자';

  let bestScore = -Infinity;
  let bestChar = chars[0];

  for (const ch of chars) {
    const charName = ch.characterName;
    let score = 0;
    const exclusiveCount = aiPlayer.hand.filter((c) => c.characterExclusive === charName).length;
    const usableCount = aiPlayer.hand.filter((c) => canLeaderUseCard(ch, c)).length;
    const zeroCostUsable = aiPlayer.hand.filter((c) => c.cost === 0 && canLeaderUseCard(ch, c)).length;
    score += exclusiveCount * 2.5 + usableCount * 1.2 + zeroCostUsable * 1.0;

    // 만약 손패에 해당 캐릭터의 <변주 스킬>이 있다면 서포터(후열)에서 대기하다가 변주로 나오는 것도 유리하지만,
    // 1턴 배틀 주도권(Lv.0 리더 스킬)이 강한 캐릭터에 가산점 부여
    if (charName === '앙코') score += 2.2; // Lv.0 매 턴 첫 기본 공격 +2 데미지
    if (charName === '카멜리아') score += 2.0; // Lv.0 승리 시 트래시 일반 공격 회수
    if (charName === '방랑자' || charName.includes('방랑자')) {
      const greenCount = aiPlayer.hand.filter((c) => c.color === 'GREEN').length;
      score += 1.4 + greenCount * 1.2; // Lv.0 녹색 배틀 시 최대 2장 드로우
    }
    if (charName === '파수인') {
      const greenCount = aiPlayer.hand.filter((c) => c.color === 'GREEN').length;
      score += 1.5 + greenCount * 1.0; // Lv.0 녹색 배틀 드로우 + 녹색 승리 회복
    }
    if (charName === '양양' || charName === '산화') {
      const blueCount = aiPlayer.hand.filter((c) => c.color === 'BLUE').length;
      score += 1.3 + blueCount * 1.1; // Lv.0 청색 배틀 시 협주 1장 충전
    }
    if (charName === '치샤' || charName === '금희') {
      const redCount = aiPlayer.hand.filter((c) => c.color === 'RED').length;
      score += 1.5 + redCount * 0.6; // Lv.0 적색 배틀 시 1pt 번 데미지
    }

    if (score > bestScore) {
      bestScore = score;
      bestChar = ch;
    }
  }

  return bestChar.characterName;
}

/**
 * 시작 리더 카드 선택 (배틀 개시 준비 단계)
 */
export function selectStartingLeader(
  state: GameState,
  p0LeaderIdOrName: string,
  p1LeaderIdOrName?: string
): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  // 1. P0 리더 재배치
  const p0Chars = [p0.slots.leader, p0.slots.leftSupport, p0.slots.rightSupport].filter(Boolean) as CharacterCard[];
  const p0Chosen = p0Chars.find((c) => c.id === p0LeaderIdOrName || c.characterName === p0LeaderIdOrName || c.nameKr === p0LeaderIdOrName) || p0.slots.leader;
  const p0Rest = p0Chars.filter((c) => c !== p0Chosen);

  p0.slots.leader = p0Chosen;
  p0.slots.leftSupport = p0Rest[0] || null;
  p0.slots.rightSupport = p0Rest[1] || null;

  // 2. P1 리더 재배치
  const p1Chars = [p1.slots.leader, p1.slots.leftSupport, p1.slots.rightSupport].filter(Boolean) as CharacterCard[];
  let p1Chosen = p1.slots.leader;
  if (p1LeaderIdOrName) {
    p1Chosen = p1Chars.find((c) => c.id === p1LeaderIdOrName || c.characterName === p1LeaderIdOrName || c.nameKr === p1LeaderIdOrName) || p1.slots.leader;
  } else if (p1.isAi) {
    const aiPick = decideAiStartingLeader(p1);
    p1Chosen = p1Chars.find((c) => c.id === aiPick || c.characterName === aiPick || c.nameKr === aiPick) || p1.slots.leader;
  }
  const p1Rest = p1Chars.filter((c) => c !== p1Chosen);
  p1.slots.leader = p1Chosen;
  p1.slots.leftSupport = p1Rest[0] || null;
  p1.slots.rightSupport = p1Rest[1] || null;

  newState = addLog(
    newState,
    `👑 [시작 리더 확정] ${p0.name}: [${p0Chosen.nameKr}] ⚔️ ${p1.name}: [${p1Chosen.nameKr}] 출격!`,
    'ACTION'
  );

  newState = addLog(
    newState,
    `양 플레이어가 초기 패 5장을 확인했습니다. 멀리건(패 교체)을 진행하세요.`,
    'SYSTEM'
  );

  newState.phase = 'MULLIGAN';
  return newState;
}

function createPlayerState(
  id: string,
  name: string,
  preset: StarterDeckPreset,
  deck: ActionCard[],
  hand: ActionCard[],
  isAi: boolean
): PlayerState {
  return {
    id,
    name,
    hp: 20,
    maxHp: 20,
    slots: {
      leader: { ...preset.leader },
      leftSupport: { ...preset.leftSupport },
      rightSupport: { ...preset.rightSupport },
    },
    characterDeck: [...preset.characterDeck],
    actionDeck: deck,
    hand,
    concertoZone: [],
    dropZone: [],
    clashCard: null,
    clashCardReady: false,
    actionFlags: {
      upgraded: false,
      switchedLeader: false,
      chargedConcerto: false,
    },
    comboCount: 0,
    comboUnlimited: false,
    actionArea: [],
    isAi,
  };
}

// 로그 헬퍼


export function executeMulligan(
  state: GameState,
  p0DiscardIds: string[],
  p1DiscardIds: string[]
): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  // P0 멀리건
  if (p0DiscardIds.length > 0) {
    const kept = p0.hand.filter((c) => !p0DiscardIds.includes(c.id));
    const discarded = p0.hand.filter((c) => p0DiscardIds.includes(c.id));
    // 덱 맨 아래로 넣고 새 카드 분산 드로우
    const deckAfter = shuffleActionDeck([...p0.actionDeck, ...discarded]);
    const newDrawn = deckAfter.splice(0, p0DiscardIds.length);
    p0.hand = [...kept, ...newDrawn];
    p0.actionDeck = deckAfter;
    newState = addLog(newState, `${p0.name}이(가) ${p0DiscardIds.length}장의 카드를 교체했습니다.`, 'ACTION', 0);
  } else {
    p0.actionDeck = shuffleActionDeck(p0.actionDeck);
    newState = addLog(newState, `${p0.name}이(가) 초기 패를 유지했습니다.`, 'ACTION', 0);
  }

  // P1 멀리건
  if (p1DiscardIds.length > 0) {
    const kept = p1.hand.filter((c) => !p1DiscardIds.includes(c.id));
    const discarded = p1.hand.filter((c) => p1DiscardIds.includes(c.id));
    const deckAfter = shuffleActionDeck([...p1.actionDeck, ...discarded]);
    const newDrawn = deckAfter.splice(0, p1DiscardIds.length);
    p1.hand = [...kept, ...newDrawn];
    p1.actionDeck = deckAfter;
    newState = addLog(newState, `${p1.name}이(가) ${p1DiscardIds.length}장의 카드를 교체했습니다.`, 'ACTION', 1);
  } else {
    p1.actionDeck = shuffleActionDeck(p1.actionDeck);
    newState = addLog(newState, `${p1.name}이(가) 초기 패를 유지했습니다.`, 'ACTION', 1);
  }

  newState.players = [p0, p1];

  // 1턴 시작 단계로 진입
  return executeStartPhase(newState);
}

// ==========================================
// 3. 턴 시작 단계 (START_PHASE)
// ==========================================

export function executeStartPhase(state: GameState): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = {
    ...state,
    phase: 'START_PHASE' as GamePhase,
    lastComboStrike: null,
    players: [p0, p1],
  };
  const activeIdx = newState.activePlayerIndex;
  const activePlayer = newState.players[activeIdx];

  newState = addLog(
    newState,
    `--- [턴 ${newState.turn}] ${activePlayer.name}의 턴 시작 ---`,
    'PHASE',
    activeIdx
  );

  // 캐릭터 패시브 확인
  // 1) SD01-001 방랑자(여) Lv.2: 【자신의 턴 시작 시】카드 1장을 뽑는다.
  //    ※ 공식 카드 텍스트에 【리더】 제한이 없으므로, 다른 카드가 리더이고 방랑자(여)가 백(서포터) 자리에 있어도 정상 발동
  const allActiveChars = getActiveCharacterCards(activePlayer);
  const roverFemaleTurnStartCard = allActiveChars.find(({ card }) => {
    if (card.code === 'SD01-001') return true;
    const isRoverFemale =
      card.nameKr.includes('방랑자(여)') ||
      card.characterName.includes('방랑자(여)') ||
      (card.characterName === '방랑자' && !card.nameKr.includes('방랑자(남)'));
    return (
      isRoverFemale &&
      card.level >= 2 &&
      (card.description?.includes('턴 시작 시') || card.description?.includes('턴 시작시'))
    );
  });

  // 양 플레이어의 턴 단위 피격/초회 보너스 플래그 초기화 및 현재 턴 플레이어 행동 플래그 초기화
  for (const pl of [p0, p1]) {
    pl.actionFlags = {
      upgraded: false,
      switchedLeader: false,
      chargedConcerto: false,
      firstNormalAttackBonusUsed: false,
      firstDamageTakenReducedThisTurn: false,
      damageTakenThisTurn: false,
      shorekeeperLv2HealDrawCount: 0,
      aeroErosionTriggeredThisTurn: false,
      pendingAeroErosionEndDraws: 0,
    };
  }
  p0.comboCount = 0;
  p1.comboCount = 0;
  p0.introSkillBonusDrawCount = 0;
  p1.introSkillBonusDrawCount = 0;

  if (roverFemaleTurnStartCard) {
    const card = drawSingleCardFromDeck(activePlayer);
    if (card) {
      addCardsToHand(activePlayer, [card]);
      const slotNameKr = roverFemaleTurnStartCard.isLeader
        ? '리더'
        : roverFemaleTurnStartCard.slotKey === 'leftSupport'
        ? '좌측 서포터(백)'
        : '우측 서포터(백)';
      const roverArt = roverFemaleTurnStartCard.card.artUrl || '/cards/card_images/SD01-001_방랑자(여)_1139.webp';
      newState = addLog(
        newState,
        `[효과 드로우] [방랑자(여) Lv.2 턴 시작 효과] ${slotNameKr} 자리에 있는 방랑자(여)의 효과로 덱에서 [${card.nameKr}] 카드를 드로우했습니다.`,
        'ACTION',
        activeIdx,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '턴 시작 효과 드로우' }
      );
      emitEffectFx({
        id: `effect-rover-female-draw-${engineTick()}`,
        effectType: 'DRAW',
        title: '방랑자(여) Lv.2 턴 시작 효과',
        description: `【자신의 턴 시작 시】${slotNameKr} 자리에 있는 방랑자(여)의 효과로 [${card.nameKr}] 1장을 드로우했습니다.`,
        sourceCardName: '방랑자(여) Lv.2 [SD01-001]',
        sourceCardArt: roverArt,
        playerIndex: activeIdx,
        timestamp: logTimestamp(),
      });

      // 플레이어가 방랑자(여) 효과로 뽑은 1장을 먼저 명확하게 확인할 수 있도록 EffectDrawOverlay 표출 후 드로우 페이즈로 이동!
      if (!activePlayer.isAi || state.gameMode === 'SOLO_DUAL') {
        newState.lastEffectDraw = {
          id: `eff-draw-rover-female-${engineTick()}`,
          playerIndex: activeIdx,
          cards: [card],
          sourceCardName: `방랑자(여) Lv.2 [SD01-001] 턴 시작 효과 (${slotNameKr})`,
          sourceCardArt: roverArt,
          nextPendingChoice: null,
        };
        newState.phase = 'START_PHASE';
        return newState;
      }
    }
  }

  // 드로우 단계(DRAW_PHASE)로 진입 (플레이어가 직접 덱을 클릭하거나 AI 턴 시 비동기 드로우 실행)
  newState.phase = 'DRAW_PHASE';
  return newState;
}

// ==========================================
// 4. 드로우 단계 (DRAW_PHASE)
// ==========================================

/**
 * 공식 룰 602.1.3 드로우 매수 계산 단일 진실 공급원 (Single Source of Truth):
 * - 게임 첫 번째 턴(turn === 1 && activePlayerIndex === firstPlayerIndex && !firstTurnDrawCompleted)만 1장 드로우
 * - 1턴 후공(turn === 1 && activePlayerIndex !== firstPlayerIndex) 및 2턴 이후 모든 턴은 2장 드로우
 */
export function getTurnDrawCount(state: Pick<GameState, 'turn' | 'activePlayerIndex' | 'firstPlayerIndex' | 'firstTurnDrawCompleted'>): 1 | 2 {
  const firstIdx = state.firstPlayerIndex ?? 0;
  const isFirstTurnFirstPlayer =
    state.turn === 1 &&
    state.activePlayerIndex === firstIdx &&
    !state.firstTurnDrawCompleted;
  return isFirstTurnFirstPlayer ? 1 : 2;
}

export function executeDrawPhase(state: GameState): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = {
    ...state,
    phase: 'DRAW_PHASE' as GamePhase,
    players: [p0, p1],
  };
  const activeIdx = newState.activePlayerIndex;
  const player = newState.players[activeIdx];

  // 공식 룰 602.1.3: 게임 첫 번째 턴(선공 플레이어의 첫 드로우)은 1장, 그 외 모든 턴(1턴 후공 포함)은 2장 드로우
  const drawCount = getTurnDrawCount(newState);
  const isFirstTurnDraw = drawCount === 1;

  const drawnCards: ActionCard[] = [];
  for (let i = 0; i < drawCount; i++) {
    const card = drawSingleCardFromDeck(player);
    if (card) {
      drawnCards.push(card);
    }
  }

  addCardsToHand(player, drawnCards);

  // 게임 첫 턴(선공) 1장 드로우 처리 완료 플래그 활성화
  newState.firstTurnDrawCompleted = true;

  // 행동 플래그 리셋 (턴 시작 시 초기화된 보너스 플래그는 유지)
  player.actionFlags = {
    ...player.actionFlags,
    upgraded: false,
    switchedLeader: false,
    chargedConcerto: false,
  };
  player.comboCount = 0;

  newState = addLog(
    newState,
    isFirstTurnDraw
      ? `[선공 첫 턴 드로우] ${player.name}이(가) 카드 1장을 드로우했습니다. (공식 룰: 게임 첫 턴 선공 1장)`
      : `${player.name}이(가) 카드 ${drawnCards.length}장을 드로우했습니다.`,
    'ACTION',
    activeIdx,
    {
      drawnCards: activeIdx === 0 || state.gameMode === 'SOLO_DUAL' ? [...drawnCards] : undefined,
      effectTag: '드로우',
    }
  );

  return newState;
}

// ==========================================
// 5. 액션 단계 (ACTION_PHASE) 행동들
// ==========================================

// 행동 1: 캐릭터 레벨업
export function upgradeCharacter(
  state: GameState,
  playerIndex: 0 | 1,
  targetSlot: 'leader' | 'leftSupport' | 'rightSupport',
  upgradeCardId: string,
  discardCardIds: string[]
): { success: boolean; newState: GameState; error?: string } {
  if (state.pendingChoice) {
    return { success: false, newState: state, error: '진행 중인 효과 선택을 먼저 완료해야 합니다.' };
  }
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;

  if (player.actionFlags.upgraded) {
    return { success: false, newState: state, error: '이번 턴에는 이미 캐릭터를 레벨업했습니다 (턴당 1회).' };
  }

  const currentSlotCard = player.slots[targetSlot];
  if (!currentSlotCard) {
    return { success: false, newState: state, error: '해당 슬롯에 캐릭터가 없습니다.' };
  }

  const upgradeCard = player.characterDeck.find((c) => c.id === upgradeCardId);
  if (!upgradeCard) {
    return { success: false, newState: state, error: '캐릭터 덱에 해당 카드가 없습니다.' };
  }

  if (!isSameCharacter(upgradeCard, currentSlotCard)) {
    return {
      success: false,
      newState: state,
      error: `[${currentSlotCard.nameKr}]은(는) [${upgradeCard.nameKr}](으)로 레벨업할 수 없습니다. (동일 캐릭터만 진화 가능)`,
    };
  }

  const isValidLevel = upgradeCard.level === currentSlotCard.level + 1 || upgradeCard.level === currentSlotCard.level;
  if (!isValidLevel) {
    return { success: false, newState: state, error: `동일 레벨 또는 1단계 높은 레벨 캐릭터로만 레벨업할 수 있습니다.` };
  }

  // BP01-011 앙코 Lv.2는 카드 효과(그늘이의 대폭주 등)로만 등장 가능
  if (upgradeCard.code === 'BP01-011') {
    return {
      success: false,
      newState: state,
      error: `[앙코 BP01-011]은(는) 일반 레벨업이 불가능하며, 카드 효과로만 등장할 수 있습니다.`,
    };
  }

  // 공식 룰 603.1.2.1: 목표 캐릭터 레벨 수만큼 자신의 패를 버린다
  const requiredDiscard = upgradeCard.level;

  if (discardCardIds.length !== requiredDiscard) {
    return {
      success: false,
      newState: state,
      error: `Lv.${upgradeCard.level} 레벨업을 위해서는 패 ${requiredDiscard}장을 버려야 합니다.`,
    };
  }

  // 패에서 카드 버리기 (ID 중복 시에도 지정된 장수만큼 정확히 1:1로만 소모)
  const discarded: ActionCard[] = [];
  for (const id of discardCardIds) {
    const idx = player.hand.findIndex((c) => c.id === id);
    if (idx !== -1) {
      const [c] = player.hand.splice(idx, 1);
      discarded.push(c);
    }
  }
  addCardsToDropZone(player, discarded);

  // 캐릭터 덱에서 제거하고 슬롯에 배치 (기존 카드는 묘지로 가지 않고 하위 스택으로 누적 보존!)
  player.characterDeck = player.characterDeck.filter((c) => c.id !== upgradeCardId);

  const previousStack = currentSlotCard.underlyingCards || [];
  const { underlyingCards: _prevUnder, anomalyTokens: _prevTokens, ...cleanCurrentSlotCard } = currentSlotCard;
  const updatedUnderlyingCards = [
    ...previousStack,
    cleanCurrentSlotCard,
  ];

  player.slots[targetSlot] = {
    ...upgradeCard,
    underlyingCards: updatedUnderlyingCards,
    anomalyTokens: currentSlotCard.anomalyTokens ? [...currentSlotCard.anomalyTokens] : undefined,
  };
  player.actionFlags.upgraded = true;

  let newState: GameState = { ...state, players: [p0, p1] };
  emitUpgradeFx({
    id: `upgrade-${engineTick()}-${engineTag()}`,
    playerIndex,
    playerName: player.name,
    character: { ...upgradeCard },
    previousLevel: currentSlotCard.level as 0 | 1 | 2,
    newLevel: upgradeCard.level as 1 | 2,
    slotName: targetSlot,
  });
  newState = addLog(
    newState,
    `[캐릭터 레벨업!] ${player.name}이(가) [${currentSlotCard.nameKr}]을(를) [${upgradeCard.nameKr}](Lv.${upgradeCard.level})(으)로 진화시켰습니다! (패 ${discarded.length}장 소비)`,
    'ACTION',
    playerIndex,
    {
      cardArt: upgradeCard.artUrl,
      cardName: upgradeCard.nameKr,
      effectTag: `Lv.${upgradeCard.level} 진화`,
    }
  );
  if (discarded.length > 0) {
    newState = addLog(
      newState,
      `[트래시 이동] ${player.name}이(가) 레벨업 코스트로 [${discarded.map((c) => c.nameKr).join(', ')}] 카드를 트래시 에리어로 보냈습니다.`,
      'ACTION',
      playerIndex
    );
  }

  // ==========================================
  // 【등장】 및 【레벨업】 효과 발동 처리
  // ==========================================
  newState = applyCharacterEvolutionSkills(newState, playerIndex, targetSlot, upgradeCard, currentSlotCard, false);

  return { success: true, newState };
}

// 보류 선택 효과 큐잉 헬퍼 (중복 덮어쓰기 방지 및 순차 처리 보장)

// 행동 2: 리더 위치 변경 (교대)
export function switchLeader(
  state: GameState,
  playerIndex: 0 | 1,
  targetSlot: 'leftSupport' | 'rightSupport'
): { success: boolean; newState: GameState; error?: string } {
  if (state.pendingChoice) {
    return { success: false, newState: state, error: '진행 중인 효과 선택을 먼저 완료해야 합니다.' };
  }
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;

  if (player.actionFlags.switchedLeader) {
    return { success: false, newState: state, error: '이번 턴에는 이미 위치를 교대했습니다 (턴당 1회).' };
  }

  const targetCharacter = player.slots[targetSlot];
  if (!targetCharacter) {
    return { success: false, newState: state, error: '교대할 서포터 캐릭터가 없습니다.' };
  }

  const prevLeader = player.slots.leader;
  player.slots.leader = targetCharacter;
  player.slots[targetSlot] = prevLeader;
  player.actionFlags.switchedLeader = true;

  let newState: GameState = {
    ...state,
    players: [p0, p1],
  };

  newState = addLog(
    newState,
    `${player.name}이(가) 리더를 [${prevLeader.nameKr}]에서 [${targetCharacter.nameKr}](으)로 교대했습니다!`,
    'ACTION',
    playerIndex
  );

  newState = triggerShorekeeperSwitchSkill(newState, playerIndex, newState.players[playerIndex], prevLeader, targetCharacter);

  return { success: true, newState };
}

// 행동 3: 협주 충전
export function chargeConcerto(
  state: GameState,
  playerIndex: 0 | 1,
  cardId: string
): { success: boolean; newState: GameState; error?: string } {
  if (state.pendingChoice) {
    return { success: false, newState: state, error: '진행 중인 효과 선택을 먼저 완료해야 합니다.' };
  }
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;

  if (player.actionFlags.chargedConcerto) {
    return { success: false, newState: state, error: '이번 턴에는 이미 협주를 충전했습니다 (턴당 1회).' };
  }

  const cardIndex = player.hand.findIndex((c) => c.id === cardId);
  if (cardIndex === -1) {
    return { success: false, newState: state, error: '패에 해당 카드가 없습니다.' };
  }

  const [chargedCard] = player.hand.splice(cardIndex, 1);
  addCardsToConcertoZone(player, [chargedCard]);
  player.actionFlags.chargedConcerto = true;

  let newState: GameState = { ...state, players: [p0, p1] };
  newState = addLog(
    newState,
    `[협주 충전] ${player.name}이(가) [${chargedCard.nameKr}] 카드를 협주 에리어에 충전했습니다. (현재 협주: ${player.concertoZone.length}/10)`,
    'ACTION',
    playerIndex,
    {
      cardArt: chargedCard.artUrl,
      cardName: chargedCard.nameKr,
      effectTag: '협주 충전',
    }
  );

  return { success: true, newState };
}

// 대결 진행 여부 선택 (Clash vs Pass)
export function decideClash(state: GameState, startClash: boolean): GameState {
  if (state.pendingChoice) {
    return state; // 발동 중인 카드 효과 선택을 마칠 때까지 배틀 진입 차단
  }
  const activeIdx = state.activePlayerIndex;
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  if (startClash) {
    newState.phase = 'CLASH_SET';
    newState.clashResult = null;
    // 양측 대결 카드 초기화
    newState.players[0].clashCard = null;
    newState.players[0].clashCardReady = false;
    newState.players[1].clashCard = null;
    newState.players[1].clashCardReady = false;
    newState = addLog(newState, `${newState.players[activeIdx].name}이(가) 대결(배틀)을 선언했습니다!`, 'CLASH', activeIdx);

    // 파수인 Lv.2 [BP01-007]: 【리더】【자신의 배틀 페이즈 시작 시】자신의 패가 5장 미만인 경우 패가 5장이 될 때까지 카드를 뽑는다
    const activePlayer = newState.players[activeIdx];
    if (
      slotHasCharacterSkill(activePlayer.slots.leader, '파수인', 2) &&
      getAllCardsInSlot(activePlayer.slots.leader).some((c) => c.code === 'BP01-007') &&
      activePlayer.hand.length < 5
    ) {
      const needed = 5 - activePlayer.hand.length;
      const drawn: ActionCard[] = [];
      for (let k = 0; k < needed; k++) {
        const c = drawSingleCardFromDeck(activePlayer);
        if (c) drawn.push(c);
      }
      if (drawn.length > 0) {
        addCardsToHand(activePlayer, drawn);
        if (activePlayer.isAi) {
          newState = addLog(
            newState,
            `[효과 드로우] [파수인 Lv.2 BP01-007 효과] 배틀 페이즈 개시 시 덱에서 [${drawn.map((c) => c.nameKr).join(', ')}] 카드를 드로우했습니다! (현재 패: ${activePlayer.hand.length}장)`,
            'ACTION',
            activeIdx,
            { cardArt: drawn[0].artUrl, cardName: drawn[0].nameKr, effectTag: '패 보충 드로우' }
          );
        } else {
          // 카드를 미리 모달로 까발리지 않고 3D 드로우 연출을 통해 패에 드로우
          const effectDrawObj: EffectDrawAnimation = {
            id: `eff-draw-${engineTick()}-bp007`,
            playerIndex: activeIdx,
            cards: drawn,
            sourceCardName: '파수인 Lv.2 [BP01-007]',
            sourceCardArt: activePlayer.slots.leader.artUrl,
            nextPendingChoice: null,
          };
          newState = queueEffectDraw(newState, effectDrawObj);
          newState = addLog(
            newState,
            `[효과 드로우] [파수인 Lv.2 BP01-007 효과] 배틀 개시 시 패가 5장이 되도록 덱에서 ${drawn.length}장의 카드를 드로우합니다! (현재 패: ${activePlayer.hand.length}장)`,
            'ACTION',
            activeIdx,
            { cardArt: activePlayer.slots.leader.artUrl, cardName: '파수인 Lv.2', effectTag: '패 보충 드로우' }
          );
        }
      }
    }
  } else {
    // 공식 룰 603: 액션 페이즈 종료 시 604. 배틀 페이즈에 진입하지 않고 곧바로 605. 턴 종료 페이즈 진입 선언 시에는 패 공개 없이 턴 종료 진행
    const oppIdx = (activeIdx === 0 ? 1 : 0) as 0 | 1;
    newState.players[oppIdx].hasDominance = true;
    newState.players[activeIdx].hasDominance = false;
    newState = addLog(
      newState,
      `${newState.players[activeIdx].name}이(가) 배틀 페이즈에 진입하지 않고 턴 종료 페이즈로 이동했습니다.`,
      'ACTION',
      activeIdx
    );

    return checkHandOverflowOrEndTurn(newState);
  }

  return newState;
}

// ==========================================
// 6. 대결 세트 및 판정 (CLASH_SET & RESOLVE)
// ==========================================


export function discardOverflowCards(
  state: GameState,
  playerIndex: 0 | 1,
  discardIds: string[]
): { success: boolean; newState: GameState; error?: string } {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;
  const neededDiscard = player.hand.length - 8;

  if (discardIds.length !== neededDiscard) {
    return {
      success: false,
      newState: state,
      error: `패 상한(8장)을 초과했습니다. ${neededDiscard}장을 버려야 합니다.`,
    };
  }

  const discarded: ActionCard[] = [];
  for (const id of discardIds) {
    const idx = player.hand.findIndex((c) => c.id === id);
    if (idx !== -1) {
      const [c] = player.hand.splice(idx, 1);
      discarded.push(c);
    }
  }
  addCardsToDropZone(player, discarded);

  let newState: GameState = { ...state, players: [p0, p1] };
  newState = addLog(newState, `[트래시 이동] ${player.name}이(가) 패 상한 초과로 ${discarded.length}장(${discarded.map((c) => `[${c.nameKr}]`).join(', ')})을 트래시로 버렸습니다.`, 'ACTION', playerIndex);

  // 패 버리기 완료 후 턴 종료 마무리 처리 (더블 트리거 방지: skipEndTurnSkills = true)
  return { success: true, newState: executeEndPhase(newState, true) };
}

export function executeEndPhase(state: GameState, skipEndTurnSkills: boolean = false): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = {
    ...state,
    phase: 'END_PHASE' as GamePhase,
    lastComboStrike: null,
    players: [p0, p1],
  };

  // 605.1.1 턴 종료 스킬 발동 (중첩 스킬 지원, skipEndTurnSkills가 아닐 때만 1회 수행)
  if (!skipEndTurnSkills) {
    for (let i = 0; i < 2; i++) {
      const pl = i === 0 ? p0 : p1;
      const opp = i === 0 ? p1 : p0;
      const lCards = getAllCardsInSlot(pl.slots.leader);

      // 「풍식 효과」 토큰 [BP02-086]: 이번 턴 종료 시, 예약된 카드 드로우 실행
      const pendingAeroDraws = pl.actionFlags.pendingAeroErosionEndDraws || 0;
      if (pendingAeroDraws > 0) {
        const aeroDrawnCards: ActionCard[] = [];
        for (let d = 0; d < pendingAeroDraws; d++) {
          const drawn = drawSingleCardFromDeck(pl);
          if (drawn) aeroDrawnCards.push(drawn);
        }
        pl.actionFlags.pendingAeroErosionEndDraws = 0;
        if (aeroDrawnCards.length > 0) {
          addCardsToHand(pl, aeroDrawnCards);
          newState = addLog(
            newState,
            `[풍식 효과 종료 드로우] ${pl.name}이(가) 「풍식 효과」 토큰 스킬로 카드 ${aeroDrawnCards.length}장([${aeroDrawnCards.map((c) => c.nameKr).join(', ')}])을 뽑았습니다.`,
            'ACTION',
            i as 0 | 1,
            {
              cardArt: aeroDrawnCards[0].artUrl,
              cardName: aeroDrawnCards[0].nameKr,
              effectTag: '풍식 종료 드로우',
            }
          );
        }
      }

      // 방랑자(남) Lv.2 [SD02-001] 리더: 각 턴 종료 시 카드 1장 드로우
      if (lCards.some((c) => c.code?.startsWith('SD02-001'))) {
        const drawn = drawSingleCardFromDeck(pl);
        if (drawn) {
          addCardsToHand(pl, [drawn]);
          newState = addLog(newState, `[효과 드로우] [방랑자(남) Lv.2 턴 종료 효과] 카드 1장을 드로우했습니다.`, 'ACTION', i as 0 | 1);
          newState = queueEffectDraw(newState, {
            id: `edraw-sd02-001-end-${newState.turn}-${i}-${engineTick()}`,
            playerIndex: i as 0 | 1,
            cards: [drawn],
            sourceCardName: '방랑자(남) Lv.2 [SD02-001] (턴 종료 효과)',
            sourceCardArt: pl.slots.leader.artUrl,
          });
          emitEffectFx({
            id: `eff-sd02-001-end-${newState.turn}-${i}-${engineTick()}`,
            playerIndex: i as 0 | 1,
            effectType: 'DRAW',
            title: '방랑자(남) Lv.2 — 턴 종료 효과',
            description: `【각 턴 종료 시】 효과로 카드를 1장 뽑았습니다!`,
            sourceCardName: '방랑자(남) Lv.2 [SD02-001]',
            sourceCardArt: pl.slots.leader.artUrl,
            timestamp: logTimestamp(),
          });
        }
      }

      // 산화 Lv.2 [SD02-003] 리더: 각 턴 종료 시 덱 위 1장 협주 에리어에 배치
      if (lCards.some((c) => c.code?.startsWith('SD02-003'))) {
        const charged = drawSingleCardFromDeck(pl);
        if (charged) {
          addCardsToConcertoZone(pl, [charged]);
          newState = addLog(newState, `[협주 충전] [산화 Lv.2 턴 종료 효과] [${charged.nameKr}]을(를) 협주 에리어에 충전했습니다! (현재 협주: ${pl.concertoZone.length}/10)`, 'ACTION', i as 0 | 1);
          emitEffectFx({
            id: `eff-sd02-003-end-${newState.turn}-${i}-${engineTick()}`,
            playerIndex: i as 0 | 1,
            effectType: 'CHARGE',
            title: '산화 Lv.2 — 턴 종료 협주 충전',
            description: `【각 턴 종료 시】 덱 위에서 [${charged.nameKr}] 카드를 협주 에리어에 충전했습니다! (현재 협주: ${pl.concertoZone.length}/10)`,
            sourceCardName: '산화 Lv.2 [SD02-003]',
            sourceCardArt: pl.slots.leader.artUrl,
            timestamp: logTimestamp(),
          });
        }
      }

      // 앙코 Lv.2 [BP01-012] 리더: 이번 턴에 상대가 데미지를 받은 경우 트래시에서 앙코 카드 1장 패 추가 가능
      if (lCards.some((c) => c.code?.startsWith('BP01-012')) && opp.actionFlags.damageTakenThisTurn) {
        const eligibleAnke = pl.dropZone.filter(
          (c) => c.kind === 'ACTION' && (c.characterExclusive?.includes('앙코') || c.nameKr.includes('앙코'))
        ) as ActionCard[];
        if (eligibleAnke.length > 0) {
          if (pl.isAi) {
            const dropIdx = pl.dropZone.findIndex(
              (c) => c.kind === 'ACTION' && (c.characterExclusive?.includes('앙코') || c.nameKr.includes('앙코'))
            );
            if (dropIdx !== -1) {
              const [ankeCard] = pl.dropZone.splice(dropIdx, 1);
              const reclaimed = ankeCard as ActionCard;
              addCardsToHand(pl, [reclaimed]);
              newState = addLog(
                newState,
                `[트래시 회수] [앙코 Lv.2 BP01-012 턴 종료 효과] 이번 턴 상대가 데미지를 받아 트래시에서 [${reclaimed.nameKr}]을(를) 패에 추가했습니다.`,
                'ACTION',
                i as 0 | 1
              );
              emitEffectFx({
                id: `eff-bp01-012-end-${newState.turn}-${i}-${engineTick()}`,
                playerIndex: i as 0 | 1,
                effectType: 'DRAW',
                title: '앙코 Lv.2 — 턴 종료 트래시 회수',
                description: `상대가 데미지를 받아 트래시에서 [${reclaimed.nameKr}]을(를) 패로 회수했습니다!`,
                sourceCardName: '앙코 Lv.2 [BP01-012]',
                sourceCardArt: pl.slots.leader.artUrl,
                timestamp: logTimestamp(),
              });
            }
          } else {
            const ankeLeaderCard = lCards.find((c) => c.code?.startsWith('BP01-012')) || pl.slots.leader;
            const choice: PendingChoice = {
              id: `choice-${engineTick()}-anke2-end-${i}`,
              playerIndex: i as 0 | 1,
              title: '앙코 Lv.2 — 턴 종료 트래시 회수',
              sourceCardName: '앙코 Lv.2 [BP01-012]',
              sourceCardArt: ankeLeaderCard.artUrl,
              description: '【자신의 턴 종료 시】이번 턴에 상대가 데미지를 받았습니다. 트래시 에리어에서 【앙코】 카드 1장을 선택해 패에 추가할 수 있습니다.',
              revealedCards: eligibleAnke,
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'RECOVER_FROM_DROP',
              sourceZone: 'DROP',
            };
            newState = queueChoice(newState, choice, false);
          }
        }
      }

      // 양양 Lv.2 [BP01-022] 턴 종료: 패 1장 버리고 리더를 양양으로 교체 가능 (단, 이번 턴 리더 교체 불가 시 미발동)
      if (i === newState.activePlayerIndex && pl.hand.length > 0 && !pl.actionFlags.leaderSwapLockedThisTurn) {
        const yangyangSupportKey = (['leftSupport', 'rightSupport'] as const).find((k) =>
          getAllCardsInSlot(pl.slots[k]).some((c) => c.code?.startsWith('BP01-022'))
        );
        if (yangyangSupportKey && pl.slots[yangyangSupportKey]) {
          const yangyangCard = pl.slots[yangyangSupportKey]!;
          if (pl.isAi) {
            // AI는 현재 리더가 Lv.2 주력이 아니며 패가 충분할 때만 선택적으로 교체
            const shouldAiSwapYangyang = pl.slots.leader.level < 2 && pl.hand.length >= 5;
            if (shouldAiSwapYangyang) {
              const discarded = pl.hand.pop();
              if (discarded) {
                addCardsToDropZone(pl, [discarded]);
                const prevLeader = pl.slots.leader;
                pl.slots.leader = yangyangCard;
                pl.slots[yangyangSupportKey] = prevLeader;
                newState.players = [p0, p1];
                newState = triggerShorekeeperSwitchSkill(newState, i as 0 | 1, pl, prevLeader, yangyangCard);
                // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
                Object.assign(pl, newState.players[i]);
                newState = addLog(
                  newState,
                  `[양양 Lv.2 BP01-022 턴 종료 효과] [트래시 이동] 패 [${discarded.nameKr}]을(를) 버리고 리더를 [양양]으로 교체했습니다!`,
                  'ACTION',
                  i as 0 | 1
                );
                emitEffectFx({
                  id: `eff-bp01-022-end-${newState.turn}-${i}-${engineTick()}`,
                  playerIndex: i as 0 | 1,
                  effectType: 'BUFF',
                  title: '양양 Lv.2 — 턴 종료 리더 교체',
                  description: `패 [${discarded.nameKr}]을(를) 버리고 리더를 [${yangyangCard.characterName || '양양'}]으로 교체했습니다!`,
                  sourceCardName: '양양 Lv.2 [BP01-022]',
                  sourceCardArt: yangyangCard.artUrl,
                  timestamp: logTimestamp(),
                });
              }
            }
          } else {
            const choice: PendingChoice = {
              id: `choice-${engineTick()}-yangyang-swap-${i}`,
              playerIndex: i as 0 | 1,
              title: '양양 Lv.2 — 리더 교체 선택',
              sourceCardName: '양양 Lv.2 [BP01-022]',
              sourceCardArt: yangyangCard.artUrl,
              description: '【자신의 턴 종료 시】패 1장을 버리고 리더를 [양양]으로 교체하시겠습니까?',
              revealedCards: pl.hand,
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'BP01_022_YANGYANG_SWAP',
            };
            newState = queueChoice(newState, choice, false);
          }
        }
      }
    }
  }

  newState.players = [p0, p1];

  if (newState.pendingChoice) {
    return newState;
  }

  // 605.1.2 패 상한 체크 (공식 Q&A Q1: 턴 종료 스킬 발동 후 패가 8장을 초과하면 반드시 버려야 함)
  const activeIdx = newState.activePlayerIndex;
  const activePlayer = newState.players[activeIdx];
  if (activePlayer.hand.length > 8) {
    return {
      ...newState,
      phase: 'DISCARD_OVERFLOW',
    };
  }

  // END_PHASE 상태로 반환하여 화면에 턴 종료 페이즈 배너를 노출한 뒤 다음 턴으로 전환
  return newState;
}

// 턴 종료 마무리 (605.1.3 & 605.1.4 및 다음 턴 전환)
export function finalizeEndPhase(state: GameState): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  // 605.1.3 각 플레이어는 액션 에리어에 있는 모든 카드를 트래시 에리어로 이동
  if (p0.actionArea && p0.actionArea.length > 0) {
    addCardsToDropZone(p0, p0.actionArea);
    p0.actionArea = [];
  }
  if (p1.actionArea && p1.actionArea.length > 0) {
    addCardsToDropZone(p1, p1.actionArea);
    p1.actionArea = [];
  }

  // 턴을 마치는 플레이어의 지속 턴제 디버프(SD01-016 적색 코스트+1, SD02-016 콤보 불가) 차감 및 만료 처리
  const finishingPlayer = newState.activePlayerIndex === 0 ? p0 : p1;
  if (finishingPlayer.tempCostPenaltyRedTurns && finishingPlayer.tempCostPenaltyRedTurns > 0) {
    finishingPlayer.tempCostPenaltyRedTurns -= 1;
    if (finishingPlayer.tempCostPenaltyRedTurns <= 0) {
      finishingPlayer.tempCostPenaltyRed = 0;
    }
  } else {
    finishingPlayer.tempCostPenaltyRed = 0;
  }

  if (finishingPlayer.comboBlockedTurns && finishingPlayer.comboBlockedTurns > 0) {
    finishingPlayer.comboBlockedTurns -= 1;
    if (finishingPlayer.comboBlockedTurns <= 0) {
      finishingPlayer.comboBlockedNextTurn = false;
    }
  } else {
    finishingPlayer.comboBlockedNextTurn = false;
  }

  // 연격 카운트 및 대결 플래그 초기화
  p0.comboCount = 0;
  p0.comboUnlimited = false;
  p0.clashCardReady = false;
  p0.introSkillBonusDrawCount = 0; // 결말의 순환 [BP01-057] "이번 턴에" 효과 만료

  p1.comboCount = 0;
  p1.comboUnlimited = false;
  p1.clashCardReady = false;
  p1.introSkillBonusDrawCount = 0; // 결말의 순환 [BP01-057] "이번 턴에" 효과 만료

  p0.actionFlags.aeroErosionTriggeredThisTurn = false;
  p0.actionFlags.pendingAeroErosionEndDraws = 0;
  p1.actionFlags.aeroErosionTriggeredThisTurn = false;
  p1.actionFlags.pendingAeroErosionEndDraws = 0;

  newState.isOpponentHandScanned = false;
  newState.players = [p0, p1];

  // 턴 전환
  const nextPlayerIdx = newState.activePlayerIndex === 0 ? 1 : 0;
  newState.activePlayerIndex = nextPlayerIdx;

  // 1P로 돌아올 때 턴 수 증가
  if (nextPlayerIdx === 0) {
    newState.turn += 1;
  }

  // 다음 플레이어의 시작 단계로 바로 진행
  return executeStartPhase(newState);
}



export function resolvePendingChoice(
  state: GameState,
  chosenCardIds: string[]
): GameState {
  if (!state.pendingChoice) return state;
  const fxMarkAtStart = engineFxMark(); // 이 함수 안에서 새로 나온 효과 알림을 찾기 위한 기준점

  const { playerIndex, revealedCards, sourceCardName, onResolveType } = state.pendingChoice;
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;

  let newState: GameState = {
    ...state,
    pendingChoice: null,
    players: [p0, p1],
  };

  const maxAllowed = state.pendingChoice.maxSelect ?? 1;
  const chosenCards: Array<ActionCard | CharacterCard> = [];
  const remainingRevealed = [...revealedCards];
  for (const id of chosenCardIds) {
    if (chosenCards.length >= maxAllowed) break;
    const idx = remainingRevealed.findIndex((c) => c.id === id);
    if (idx !== -1) {
      const [card] = remainingRevealed.splice(idx, 1);
      chosenCards.push(card);
    }
  }
  // 필수 선택 장수(minSelect)를 못 채운 요청은 무시 (예: 버려야 하는 카드를 0장 보내 효과만 받는 경우)
  if (chosenCards.length < Math.min(state.pendingChoice.minSelect ?? 0, revealedCards.length)) {
    return state;
  }
  const unchosenCards = remainingRevealed as ActionCard[];
  const chosenActionCards = chosenCards as ActionCard[];

  if (onResolveType === 'PAY_CLASH_CONCERTO_COST') {
    if (player.clashCard) {
      const effCost = getEffectiveCardCost(player, player.clashCard);
      const spentCards = spendConcertoCost(player, effCost, chosenCardIds);
      player.pendingSpentConcertoIds = undefined;
      if (spentCards.length > 0) {
        newState = addLog(
          newState,
          `[공식 룰 코스트 지불] ${player.name}의 대결 카드 [${player.clashCard.nameKr}]가 공개되어, COST ${effCost}만큼 협주 에리어의 카드 [${spentCards.map((c) => c.nameKr).join(', ')}]를 트래시 에리어로 보냈습니다. (남은 협주: ${player.concertoZone.length}/10)`,
          'ACTION',
          playerIndex
        );
      }
    }
  } else if (onResolveType === 'VIEW_ONLY') {
    // 상대방 패 확인 효과 (스캔 등: 패와 덱을 변동시키지 않고, 턴 종료 시까지 상대 손패 전면 공개)
    if (state.pendingChoice.title.includes('상대의 패 확인') || state.pendingChoice.title.includes('스캔')) {
      newState.isOpponentHandScanned = true;
      newState = addLog(
        newState,
        `[${sourceCardName}] ${player.name}이(가) 상대방의 패(${revealedCards.length}장)를 모두 확인했습니다. (턴 종료 시까지 전장 공개)`,
        'ACTION',
        playerIndex,
        { effectTag: '상대 패 확인' }
      );
    }
  } else if (onResolveType === 'SELECT_EFFECT_UPGRADE') {
    // 0-B. 효과에 의한 캐릭터 중첩 레벨업 대상 수동 선택 (그늘이의 대폭주, 피어난 동백꽃, 팔천의 춘추 등)
    const chosenChar = (chosenCards[0] || revealedCards[0]) as CharacterCard | undefined;
    // targetSlot이 없는 선택(공명 촉진제: 레벨업할 캐릭터를 고름)은 고른 진화 카드와 같은 캐릭터의 슬롯
    const targetSlot =
      state.pendingChoice.targetSlot ??
      (['leader', 'leftSupport', 'rightSupport'] as const).find(
        (s) => !!chosenChar && player.slots[s]?.characterName === chosenChar.characterName
      ) ??
      'leader';
    const prevSlotChar = player.slots[targetSlot];

    if (prevSlotChar && chosenChar) {
      let deckIdx = player.characterDeck.findIndex((c) => c.id === chosenChar.id);
      if (deckIdx === -1) {
        deckIdx = player.characterDeck.findIndex((c) => c.code === chosenChar.code);
      }
      const lv2Card = deckIdx !== -1 ? player.characterDeck.splice(deckIdx, 1)[0] : chosenChar;

      const previousStack = prevSlotChar.underlyingCards || [];
      const { underlyingCards: _, anomalyTokens: _prevTokens, ...cleanCurrent } = prevSlotChar;
      const stackedCard: CharacterCard = {
        ...lv2Card,
        underlyingCards: [...previousStack, cleanCurrent],
        anomalyTokens: prevSlotChar.anomalyTokens ? [...prevSlotChar.anomalyTokens] : undefined,
      };
      player.slots[targetSlot] = stackedCard;

      // 레벨업 대상 선택 직후 '진화 완료' 연출(UpgradeEffectOverlay)을 즉시 표시.
      // (대결 결과창이 아직 열려 있을 때만 보류했다가 결과창을 닫는 시점에 표시)
      // ※ 기존에는 대결 결과창을 닫은 뒤 선택해도 보류되어,
      //    다음 proceedAfterClashReveal(다음 턴 대결)까지 연출이 밀리는 버그가 있었음.
      const upgradeAnim = {
        id: `upgrade-${engineTick()}-${engineTag()}`,
        playerIndex,
        playerName: player.name,
        character: { ...lv2Card },
        previousLevel: prevSlotChar.level as 0 | 1 | 2,
        newLevel: stackedCard.level as 1 | 2,
        slotName: targetSlot,
      };
      emitUpgradeFx(upgradeAnim); // 결과창이 열려 있으면 fxRegistry의 waitFor가 닫힐 때까지 기다림

      emitEffectFx({
        id: `eff-upg-${engineTick()}-${engineTag()}`,
        sourceCardName,
        effectType: 'BUFF',
        title: `${stackedCard.nameKr} 즉시 각성!`,
        description: `[${sourceCardName}] 효과로 선택한 [${stackedCard.nameKr} (${stackedCard.code})] 카드로 중첩 레벨업했습니다!`,
        playerIndex,
        timestamp: logTimestamp(),
      });

      newState = addLog(
        newState,
        `✨ [${sourceCardName}] ${player.name}이(가) [${prevSlotChar.nameKr}] 위에 [${stackedCard.nameKr} (${stackedCard.code})]을(를) 직접 선택하여 중첩 레벨업했습니다!`,
        'ACTION',
        playerIndex,
        { cardName: stackedCard.nameKr, cardArt: stackedCard.artUrl, effectTag: '효과 레벨업 완료' }
      );

      newState = applyCharacterEvolutionSkills(
        newState,
        playerIndex,
        targetSlot,
        stackedCard,
        prevSlotChar,
        false
      );
      newState = checkGameOver(newState);
    }
  } else if (onResolveType === 'SET_CONCERTO') {
    // 1. 협주 에리어 배치 선택
    // 출처가 트래시(dropZone, 예: 산화 Lv.1)인지 덱(actionDeck, 예: 양양/산화 배틀 효과)인지 명확히 판별
    const isFromDropZone =
      state.pendingChoice.sourceZone === 'DROP' ||
      (state.pendingChoice.sourceZone === undefined && (
        sourceCardName.includes('산화 Lv.1') ||
        player.dropZone.some((c) => revealedCards.some((rc) => rc.id === c.id))
      ));

    if (chosenActionCards.length > 0) {
      for (const chosen of chosenActionCards) {
        if (isFromDropZone) {
          // dropZone에서 선택된 카드를 1:1로 정확히 제거
          let dIdx = player.dropZone.findIndex((c) => c.id === chosen.id);
          if (dIdx === -1) {
            dIdx = player.dropZone.findIndex((c) => c.code === chosen.code);
          }
          if (dIdx !== -1) {
            player.dropZone.splice(dIdx, 1);
          }
        } else {
          // actionDeck에서 선택된 카드를 1:1로 정확히 제거
          let aIdx = player.actionDeck.findIndex((c) => c.id === chosen.id);
          if (aIdx === -1) {
            aIdx = player.actionDeck.findIndex((c) => c.code === chosen.code);
          }
          if (aIdx !== -1) {
            player.actionDeck.splice(aIdx, 1);
          }
        }
      }
      addCardsToConcertoZone(player, chosenActionCards);
    }

    if (!isFromDropZone) {
      // 덱에서 공개되었으나 미선택된 카드는 덱 맨 위에 유지 (덱 깎이지 않음!)
      if (unchosenCards.length > 0) {
        player.actionDeck = [...unchosenCards, ...player.actionDeck];
      }
    }
    // (트래시에서 공개된 미선택 카드는 dropZone에 그대로 유지되며, 덱에 절대 추가되지 않음!)

    if (chosenActionCards.length > 0) {
      emitEffectFx({
        id: `eff-${engineTick()}-${engineTag()}`,
        sourceCardName,
        effectType: 'CHARGE',
        title: '협주 에리어 배치 완료',
        description: `[${sourceCardName}] 효과로 카드 ${chosenActionCards.length}장을 협주 에리어에 배치했습니다!`,
        playerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[협주 충전] [${sourceCardName}] ${player.name}이(가) [${chosenActionCards.map((c) => c.nameKr).join(', ')}]을(를) 협주 에리어에 배치했습니다. (현재 협주: ${player.concertoZone.length}/10)`,
        'ACTION',
        playerIndex
      );
    } else {
      newState = addLog(
        newState,
        `[${sourceCardName}] ${player.name}이(가) 협주 에리어 배치를 건너뛰었습니다 (${isFromDropZone ? '트래시 유지' : '덱 맨 위 유지'}).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'RECOVER_FROM_DROP') {
    // 2. 트래시 에리어 회수 선택 (dropZone에서 1:1로 정확히 실물 카드를 추출하여 패로 이동, 절대 복제 불가)
    const recoveredCards: ActionCard[] = [];
    for (const chosen of chosenActionCards) {
      if (recoveredCards.length >= maxAllowed) break;
      // 1순위: 카드 고유 ID로 dropZone에서 정확히 1:1 추출
      let dropIdx = player.dropZone.findIndex((c) => c.id === chosen.id);
      if (dropIdx === -1) {
        // 2순위: ID 불일치 시 동일 code 카드를 dropZone에서 1:1 추출
        dropIdx = player.dropZone.findIndex((c) => c.code === chosen.code);
      }
      if (dropIdx !== -1) {
        const [reclaimed] = player.dropZone.splice(dropIdx, 1);
        recoveredCards.push(reclaimed as ActionCard);
      }
    }

    if (recoveredCards.length > 0) {
      addCardsToHand(player, recoveredCards);
    }

    if (recoveredCards.length > 0) {
      emitEffectFx({
        id: `eff-${engineTick()}-${engineTag()}`,
        sourceCardName,
        effectType: 'DRAW',
        title: '트래시 카드 회수 완료',
        description: `[${sourceCardName}] 효과로 [${recoveredCards.map((c) => c.nameKr).join(', ')}]을(를) 패에 회수했습니다!`,
        playerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[트래시 회수] [${sourceCardName}] ${player.name}이(가) 트래시에서 [${recoveredCards.map((c) => c.nameKr).join(', ')}]을(를) 패에 회수했습니다.`,
        'ACTION',
        playerIndex
      );
    } else {
      newState = addLog(
        newState,
        `[${sourceCardName}] ${player.name}이(가) 트래시 회수를 건너뛰었습니다.`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'SWAP_LEADER') {
    // 3. 산화 Lv.2 (BP01-031) 또는 얼음 파편 (BP01-077)에 의한 리더 교체 선택
    const chosenChar = chosenCards[0] as CharacterCard | undefined;
    if (chosenChar) {
      let targetSlot: 'leftSupport' | 'rightSupport' | null = null;
      if (
        player.slots.leftSupport &&
        (player.slots.leftSupport.id === chosenChar.id || player.slots.leftSupport.code === chosenChar.code)
      ) {
        targetSlot = 'leftSupport';
      } else if (
        player.slots.rightSupport &&
        (player.slots.rightSupport.id === chosenChar.id || player.slots.rightSupport.code === chosenChar.code)
      ) {
        targetSlot = 'rightSupport';
      }

      if (targetSlot && player.slots[targetSlot]) {
        const prevLeader = player.slots.leader;
        player.slots.leader = player.slots[targetSlot]!;
        player.slots[targetSlot] = prevLeader;

        emitEffectFx({
          id: `eff-swap-${engineTick()}-${engineTag()}`,
          sourceCardName,
          effectType: 'BUFF',
          title: '리더 교체 완료',
          description: `[${sourceCardName}] 효과로 리더를 [${prevLeader.nameKr}]에서 [${player.slots.leader.nameKr}](으)로 교체했습니다!`,
          playerIndex,
          timestamp: logTimestamp(),
        });

        newState = addLog(
          newState,
          `[${sourceCardName}] ${player.name}이(가) 리더를 [${prevLeader.nameKr}]에서 [${player.slots.leader.nameKr}](으)로 교체했습니다!`,
          'ACTION',
          playerIndex,
          { cardName: player.slots.leader.nameKr, cardArt: player.slots.leader.artUrl, effectTag: '리더 교체' }
        );

        newState.players[playerIndex] = player;
        newState = triggerShorekeeperSwitchSkill(newState, playerIndex, player, prevLeader, player.slots.leader);
        const updatedPl = newState.players[playerIndex];
        player.hand = updatedPl.hand;
        player.actionDeck = updatedPl.actionDeck;
        player.dropZone = updatedPl.dropZone;
        player.slots = updatedPl.slots;
      }
    } else {
      newState = addLog(
        newState,
        `[${sourceCardName}] ${player.name}이(가) 리더 교체를 건너뛰었습니다.`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'RECOVER_BP01_069') {
    // 4. 날개의 뜻·회피 [BP01-069] 배틀 페이즈 종료 효과: 선택한 협주 카드로 1 COST 지불하고 패로 회수
    const chosenConcerto = chosenCards[0] as ActionCard | undefined;
    if (chosenConcerto && player.concertoZone.length >= 1) {
      const spentIdx = player.concertoZone.findIndex((c) => c.id === chosenConcerto.id);
      const [spent] = spentIdx !== -1
        ? player.concertoZone.splice(spentIdx, 1)
        : player.concertoZone.splice(0, 1);
      addCardsToDropZone(player, [spent]);

      player.actionArea = player.actionArea || [];
      const aIdx = player.actionArea.findIndex((c) => c.code === 'BP01-069');
      let recovered: ActionCard | undefined;
      if (aIdx !== -1) {
        [recovered] = player.actionArea.splice(aIdx, 1);
      }

      if (recovered) {
        addCardsToHand(player, [recovered]);
      }

      emitEffectFx({
        id: `eff-recover-${engineTick()}-${engineTag()}`,
        sourceCardName: '날개의 뜻·회피 [BP01-069]',
        effectType: 'DRAW',
        title: '날개의 뜻 패 회수 완료',
        description: `선택한 협주 카드 [${spent.nameKr}] 1장을 지불하고 [날개의 뜻·회피]를 패로 회수했습니다!`,
        playerIndex,
        timestamp: logTimestamp(),
      });

      newState = addLog(
        newState,
        `[날개의 뜻·회피 BP01-069 배틀 페이즈 종료 효과] [트래시 이동] 선택한 협주 카드 [${spent.nameKr}] 1장을 지불하고, [트래시 회수] [${recovered?.nameKr || '날개의 뜻·회피'}]을(를) 패로 회수했습니다!`,
        'ACTION',
        playerIndex,
        { cardName: '날개의 뜻·회피', cardArt: recovered?.artUrl || '/cards/card_images/BP01-069_날개의 뜻·회피_2025.webp', effectTag: '패 회수' }
      );
    } else {
      newState = addLog(
        newState,
        `[날개의 뜻·회피 BP01-069] ${player.name}이(가) 패 회수를 건너뛰었습니다 (코스트 미지불).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'BP01_022_YANGYANG_SWAP') {
    const chosenDiscard = chosenCards[0] as ActionCard | undefined;
    if (chosenDiscard) {
      const dIdx = player.hand.findIndex((c) => c.id === chosenDiscard.id);
      if (dIdx !== -1) {
        player.hand.splice(dIdx, 1);
        addCardsToDropZone(player, [chosenDiscard]);
      }
      const yangyangSupportKey = (['leftSupport', 'rightSupport'] as const).find((k) =>
        getAllCardsInSlot(player.slots[k]).some((c) => c.code?.startsWith('BP01-022'))
      );
      if (yangyangSupportKey && player.slots[yangyangSupportKey]) {
        const prevLeader = player.slots.leader;
        player.slots.leader = player.slots[yangyangSupportKey]!;
        player.slots[yangyangSupportKey] = prevLeader;
        newState.players[playerIndex] = player;
        newState = triggerShorekeeperSwitchSkill(newState, playerIndex, player, prevLeader, player.slots.leader);
        const updatedPl = newState.players[playerIndex];
        player.hand = updatedPl.hand;
        player.actionDeck = updatedPl.actionDeck;
        player.dropZone = updatedPl.dropZone;
        player.slots = updatedPl.slots;
      }
      newState = addLog(
        newState,
        `[양양 Lv.2 BP01-022 턴 종료 효과] [트래시 이동] 패 [${chosenDiscard.nameKr}]을(를) 버리고 리더를 [양양]으로 교체했습니다!`,
        'ACTION',
        playerIndex
      );
    } else {
      newState = addLog(
        newState,
        `[양양 Lv.2 BP01-022] ${player.name}이(가) 리더 교체를 건너뛰었습니다.`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'DISCARD_FROM_HAND') {
    // 4-B. 드로우 후 패 1장 버리기 효과 (파수인 Lv.1 BP01-008 교체 효과, 소리의 변화·회피 SD01-018/SD02-018 등)
    const discardedCards: ActionCard[] = [];
    for (const chosen of chosenActionCards) {
      const dIdx = player.hand.findIndex((c) => c.id === chosen.id);
      if (dIdx !== -1) {
        const [discarded] = player.hand.splice(dIdx, 1);
        discardedCards.push(discarded);
      }
    }
    if (discardedCards.length > 0) {
      addCardsToDropZone(player, discardedCards);
      newState = addLog(
        newState,
        `[트래시 이동] [${sourceCardName}] ${player.name}이(가) 패에서 [${discardedCards.map((c) => c.nameKr).join(', ')}] 카드를 트래시 에리어로 보냈습니다.`,
        'ACTION',
        playerIndex,
        { cardArt: discardedCards[0]?.artUrl, cardName: discardedCards[0]?.nameKr, effectTag: '트래시 이동' }
      );
    } else {
      newState = addLog(
        newState,
        `[${sourceCardName}] ${player.name}이(가) 패 버리기를 건너뛰었습니다.`,
        'ACTION',
        playerIndex
      );
    }
    newState = checkGameOver(newState);
  } else if (onResolveType === 'SHOREKEEPER_SWITCH_PROMPT') {
    const wantsToDraw = chosenCardIds.includes('DRAW') || chosenCardIds.length > 0;
    if (wantsToDraw) {
      const drawn = drawSingleCardFromDeck(player);
      if (drawn) {
        addCardsToHand(player, [drawn]);
        newState.players[playerIndex] = player;
        newState = addLog(
          newState,
          `[효과 드로우] [파수인 Lv.1 BP01-008 교체 효과] 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다!`,
          'ACTION',
          playerIndex,
          { cardArt: drawn.artUrl, cardName: drawn.nameKr, effectTag: '효과 드로우' }
        );

        // 2단계: 방금 뽑은 카드를 포함하여 버릴 패 1장 선택
        const discardChoice: PendingChoice = {
          id: `choice-${engineTick()}-sh-switch-discard`,
          playerIndex,
          title: '파수인 Lv.1 교체 효과 — 버릴 카드 선택',
          sourceCardName: '파수인 Lv.1 [BP01-008]',
          sourceCardArt: drawn.artUrl,
          description: `방금 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다!\n교체 효과 규칙(카드를 뽑았을 경우, 자신의 패 1장을 버린다)에 따라 트래시 에리어로 보낼 패 1장을 골라주세요.`,
          revealedCards: [...player.hand],
          minSelect: 1,
          maxSelect: 1,
          onResolveType: 'DISCARD_FROM_HAND',
          sourceZone: 'HAND',
        };

        // 드로우 연출 및 카드 인지 오버레이 활성화 (완료 후 discardChoice 표출)
        newState = queueEffectDraw(newState, {
          id: `eff-draw-${engineTick()}`,
          playerIndex,
          cards: [drawn],
          sourceCardName: '파수인 Lv.1 [BP01-008] 교체 효과',
          sourceCardArt: drawn.artUrl,
          nextPendingChoice: discardChoice,
        });
        newState.pendingChoice = null;
        return newState;
      } else {
        newState = addLog(
          newState,
          `[파수인 Lv.1 BP01-008 교체 효과] 덱에 카드가 없어 드로우할 수 없습니다.`,
          'ACTION',
          playerIndex
        );
      }
    } else {
      newState = addLog(
        newState,
        `[파수인 Lv.1 BP01-008 교체 효과] ${player.name}이(가) 교체 효과를 발동하지 않았습니다 (카드 뽑지 않음).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'ROVER_0_DRAW_PROMPT') {
    // 방랑자 Lv.0 녹색 배틀 효과: 유저가 선택한 장수(2장, 1장, 0장)를 덱 맨 위에서 공개 후 패에 추가
    const countStr = chosenCardIds?.[0] || '0';
    let targetCount = 0;
    if (countStr === '2' || countStr === 'DRAW_2') targetCount = 2;
    else if (countStr === '1' || countStr === 'DRAW_1') targetCount = 1;
    else if (countStr === 'DRAW' || chosenCardIds.length > 0) {
      targetCount = Math.min(2, Math.max(1, chosenCardIds.length));
    }

    const actualCount = Math.min(targetCount, player.actionDeck.length);
    if (actualCount > 0) {
      const drawnCards = player.actionDeck.splice(0, actualCount);
      drawnCards.forEach((c) => {
        c.isRevealed = true;
      });
      addCardsToHand(player, drawnCards);
      // 공식 Q&A Q5: 덱에 남은 카드를 공개하여 패에 추가하고 스킬 효과 처리를 종료한 직후,
      // 액션 덱이 0장이 된 경우 트래시 에리어의 모든 카드를 뒷면이 보이도록 액션 덱 에리어로 이동하고 셔플
      const refreshed = refreshActionDeckIfEmpty(player);

      if (newState.phase === 'CLASH_REVEAL' && !newState.clashResult) {
        newState.battleStepEffects = [
          ...(newState.battleStepEffects || []),
          {
            id: `eff-${engineTick()}-rover0-battle-draw`,
            sourceCardName: sourceCardName || '방랑자',
            sourceCardArt: state.pendingChoice.sourceCardArt || drawnCards[0].artUrl,
            effectType: 'DRAW',
            title: '배틀 스킬 [카드 공개 & 패 추가]',
            description: `녹색 카드를 내어 덱에서 카드 ${actualCount}장을 공개하고 패에 추가했습니다!`,
            playerIndex,
            timestamp: logTimestamp(),
          },
        ];
      }

      newState.lastEffectDraw = {
        id: `eff-draw-${engineTick()}`,
        playerIndex,
        cards: drawnCards,
        sourceCardName: `${sourceCardName || '방랑자'} 배틀 효과`,
        sourceCardArt: drawnCards[0].artUrl,
        nextPendingChoice: null,
      };

      newState = addLog(
        newState,
        `[효과 드로우] [방랑자 배틀 효과] 녹색 카드 배틀 효과로 덱 위의 ${actualCount}장([${drawnCards.map((c) => c.nameKr).join(', ')}])을 공개하고 패에 추가했습니다!${
          refreshed ? ' (덱 소진으로 트래시 카드를 뒷면으로 액션 덱에 셔플)' : ''
        }`,
        'ACTION',
        playerIndex,
        { cardArt: drawnCards[0].artUrl, cardName: drawnCards[0].nameKr, effectTag: '효과 드로우' }
      );

      // 상대방이 플레이어(비AI)인 경우 상대 공개 확인 모달 큐잉
      const oppIdx = (playerIndex === 0 ? 1 : 0) as 0 | 1;
      if (!newState.players[oppIdx].isAi) {
        const oppRoverReveal: PendingChoice = {
          id: `choice-${engineTick()}-opp-rover0-reveal`,
          playerIndex: oppIdx,
          title: '📢 [상대 카드 공개 확인] 방랑자 배틀 효과',
          sourceCardName: sourceCardName || '방랑자',
          sourceCardArt: state.pendingChoice.sourceCardArt || drawnCards[0].artUrl,
          description: `상대(${player.name})가 녹색 카드 배틀 효과로 덱 위의 카드 ${actualCount}장([${drawnCards.map((c) => c.nameKr).join(', ')}])을 공개하고 손패에 추가했습니다!`,
          revealedCards: drawnCards,
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
          isPublicReveal: true,
          sourceZone: 'DECK',
        };
        newState = queueChoice(newState, oppRoverReveal, false);
      }

      newState.pendingChoice = null;
      return newState;
    } else {
      newState = addLog(
        newState,
        `[방랑자 배틀 효과] ${player.name}이(가) 카드 공개 및 패 추가 효과를 발동하지 않았습니다 (0장 선택).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'SHOREKEEPER_0_DRAW_PROMPT') {
    if (chosenCardIds.length > 0 || (chosenCardIds && chosenCardIds[0] === 'DRAW')) {
      const drawn = drawSingleCardFromDeck(player);
      if (drawn) {
        addCardsToHand(player, [drawn]);
        if (newState.phase === 'CLASH_REVEAL' && !newState.clashResult) {
          newState.battleStepEffects = [
            ...(newState.battleStepEffects || []),
            {
              id: `eff-${engineTick()}-sk0-battle-draw`,
              sourceCardName: '파수인 Lv.0 [BP01-010]',
              sourceCardArt: state.pendingChoice.sourceCardArt || drawn.artUrl,
              effectType: 'DRAW',
              title: '배틀 스킬 [카드 1장 드로우]',
              description: '녹색 카드를 내어 덱에서 카드 1장을 드로우했습니다!',
              playerIndex,
              timestamp: logTimestamp(),
            },
          ];
        }
        newState.lastEffectDraw = {
          id: `eff-draw-${engineTick()}`,
          playerIndex,
          cards: [drawn],
          sourceCardName: '파수인 Lv.0 [BP01-010] 배틀 효과',
          sourceCardArt: drawn.artUrl,
          nextPendingChoice: null,
        };
        newState = addLog(
          newState,
          `[효과 드로우] [파수인 Lv.0 BP01-010 배틀 효과] 녹색 카드 배틀 효과로 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다!`,
          'ACTION',
          playerIndex,
          { cardArt: drawn.artUrl, cardName: drawn.nameKr, effectTag: '효과 드로우' }
        );
        newState.pendingChoice = null;
        return newState;
      }
    } else {
      newState = addLog(
        newState,
        `[파수인 Lv.0 BP01-010 배틀 효과] ${player.name}이(가) 드로우 효과를 발동하지 않았습니다 (카드 뽑지 않음).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'SHOREKEEPER_LV2_HEAL_DRAW_PROMPT') {
    const wantsToDraw = chosenCardIds.includes('DRAW') || chosenCardIds.length > 0;
    if (wantsToDraw) {
      const currentCount = player.actionFlags.shorekeeperLv2HealDrawCount || 0;
      if (currentCount < 2) {
        player.actionFlags.shorekeeperLv2HealDrawCount = currentCount + 1;
        const drawn = drawSingleCardFromDeck(player);
        if (drawn) {
          addCardsToHand(player, [drawn]);
          newState.players[playerIndex] = player;
          const effectDrawObj: EffectDrawAnimation = {
            id: `eff-draw-${engineTick()}`,
            playerIndex,
            cards: [drawn],
            sourceCardName: '파수인 Lv.2 [BP01-006] 회복 드로우',
            sourceCardArt: drawn.artUrl,
            nextPendingChoice: null,
          };
          newState = queueEffectDraw(newState, effectDrawObj);
          newState = addLog(
            newState,
            `[효과 드로우] [파수인 Lv.2 BP01-006 상시 효과] 생명력이 회복되어 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다! (${player.actionFlags.shorekeeperLv2HealDrawCount}/2회)`,
            'ACTION',
            playerIndex,
            { cardArt: drawn.artUrl, cardName: drawn.nameKr, effectTag: '효과 드로우' }
          );
          newState.pendingChoice = null;
          return newState;
        } else {
          newState = addLog(
            newState,
            `[파수인 Lv.2 BP01-006 상시 효과] 덱에 카드가 없어 드로우할 수 없습니다.`,
            'ACTION',
            playerIndex
          );
        }
      }
    } else {
      newState = addLog(
        newState,
        `[파수인 Lv.2 BP01-006 상시 효과] ${player.name}이(가) 드로우 효과를 발동하지 않았습니다 (카드 뽑지 않음).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'SHOREKEEPER_SWITCH_DRAW') {
    if (chosenActionCards.length > 0) {
      addCardsToHand(player, chosenActionCards);
      newState = addLog(
        newState,
        `[효과 드로우] [파수인 Lv.1 BP01-008 교체 효과] 리더 교대로 덱에서 [${chosenActionCards[0].nameKr}] 카드를 패에 추가했습니다!`,
        'ACTION',
        playerIndex,
        { cardArt: chosenActionCards[0].artUrl, cardName: chosenActionCards[0].nameKr, effectTag: '효과 드로우' }
      );
      const discardChoice: PendingChoice = {
        id: `choice-${engineTick()}-sh-switch-discard`,
        playerIndex,
        title: '파수인 Lv.1 교체 효과 — 버릴 카드 선택',
        sourceCardName: '파수인 Lv.1 [BP01-008]',
        sourceCardArt: chosenActionCards[0].artUrl,
        description: `방금 패에 추가한 [${chosenActionCards[0].nameKr}] 카드를 포함하여, 교체 효과 규칙에 따라 트래시 에리어로 보낼 패 1장을 골라주세요.`,
        revealedCards: [...player.hand],
        minSelect: 1,
        maxSelect: 1,
        onResolveType: 'DISCARD_FROM_HAND',
        sourceZone: 'HAND',
      };
      newState.lastEffectDraw = {
        id: `eff-draw-${engineTick()}`,
        playerIndex,
        cards: [chosenActionCards[0]],
        sourceCardName: '파수인 Lv.1 [BP01-008] 교체 효과',
        sourceCardArt: chosenActionCards[0].artUrl,
        nextPendingChoice: discardChoice,
      };
      newState.pendingChoice = null;
      return newState;
    } else {
      player.actionDeck = [...unchosenCards, ...player.actionDeck];
      newState = addLog(
        newState,
        `[파수인 Lv.1 BP01-008 교체 효과] ${player.name}이(가) 교체 드로우를 건너뛰었습니다 (덱 맨 위 유지).`,
        'ACTION',
        playerIndex
      );
    }
  } else if (onResolveType === 'DRAW_THEN_DISCARD_CONFIRM') {
    addCardsToHand(player, chosenActionCards);
    const discardChoice: PendingChoice = {
      id: `choice-${engineTick()}-draw-discard`,
      playerIndex,
      title: `${sourceCardName} — 버릴 카드 선택`,
      sourceCardName,
      sourceCardArt: chosenActionCards[0]?.artUrl,
      description: `방금 패에 추가한 [${chosenActionCards[0]?.nameKr || '카드'}]을(를) 포함하여, 트래시 에리어로 보낼 패 1장을 골라주세요.`,
      revealedCards: [...player.hand],
      minSelect: 1,
      maxSelect: 1,
      onResolveType: 'DISCARD_FROM_HAND',
      sourceZone: 'HAND',
    };
    if (chosenActionCards.length > 0) {
      newState.lastEffectDraw = {
        id: `eff-draw-${engineTick()}`,
        playerIndex,
        cards: chosenActionCards,
        sourceCardName: sourceCardName || '효과 드로우',
        sourceCardArt: chosenActionCards[0]?.artUrl,
        nextPendingChoice: discardChoice,
      };
      newState.pendingChoice = null;
    } else {
      newState.pendingChoice = discardChoice;
    }
    return newState;
  } else {
    // 5. 패에 추가 (ADD_TO_HAND)
    // 선택된 카드를 actionDeck에서 완전히 제거 (중복 드로우 원천 차단)
    player.actionDeck = player.actionDeck.filter((c) => !chosenActionCards.some((ch) => ch.id === c.id));

    if (state.pendingChoice.isPublicReveal) {
      chosenActionCards.forEach((c) => {
        c.isRevealed = true;
      });
      unchosenCards.forEach((c) => {
        c.isRevealed = true;
      });
    }

    // 손패 고유 ID 중복 방지 가드로 패에 안전 추가
    addCardsToHand(player, chosenActionCards);

    // 단일 공개 카드(파수인 BP01-010 또는 판정 패배 드로우)인 경우 미선택 시 덱 맨 위에 유지!
    // 다중 공개(방랑자 BP01-018)인 경우 미선택 카드는 덱 맨 아래로
    if (revealedCards.length <= 1) {
      player.actionDeck = [...unchosenCards, ...player.actionDeck];
    } else {
      player.actionDeck = [...player.actionDeck, ...unchosenCards];
    }

    // 효과 처리 종료 후 액션 덱이 0장이 된 경우 트래시 카드를 뒷면으로 액션 덱에 리프레시 (공식 Q&A Q5)
    refreshActionDeckIfEmpty(player);

    // [상대방 실시간 공개 확인 팝업] 상대방이 인간 플레이어인 경우 공개된 카드 확인 모달 큐잉
    if (state.pendingChoice.isPublicReveal) {
      const oppIdx = (playerIndex === 0 ? 1 : 0) as 0 | 1;
      if (!newState.players[oppIdx].isAi) {
        const addedNames = chosenActionCards.map((c) => `[${c.nameKr}]`).join(', ') || '없음';
        const unchosenNames = unchosenCards.map((c) => `[${c.nameKr}]`).join(', ');
        const oppRevealChoice: PendingChoice = {
          id: `choice-${engineTick()}-opp-public-reveal-${oppIdx}`,
          playerIndex: oppIdx,
          title: `📢 [상대 카드 공개 확인] ${sourceCardName || '공개 효과'}`,
          sourceCardName: sourceCardName || '카드 공개 효과',
          sourceCardArt: state.pendingChoice.sourceCardArt || chosenActionCards[0]?.artUrl || revealedCards[0]?.artUrl,
          description: `상대(${player.name})가 효과로 카드 ${revealedCards.length}장을 공개했습니다.\n• 손패에 추가된 카드: ${addedNames}${
            unchosenCards.length > 0 ? `\n• 추가하지 않은 카드: ${unchosenNames}` : ''
          }`,
          revealedCards: [...revealedCards],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
          sourceZone: 'DECK',
        };
        newState = queueChoice(newState, oppRevealChoice, false);
      }
    }

    if (chosenActionCards.length > 0) {
      if (!state.pendingChoice.isPublicReveal) {
        newState.lastEffectDraw = {
          id: `eff-draw-${engineTick()}`,
          playerIndex,
          cards: chosenActionCards,
          sourceCardName: sourceCardName || '효과 드로우',
          sourceCardArt: chosenActionCards[0]?.artUrl,
          nextPendingChoice: null,
        };
      }
      if (newState.phase === 'CLASH_REVEAL' && !newState.clashResult) {
        newState.battleStepEffects = [
          ...(newState.battleStepEffects || []),
          {
            id: `eff-${engineTick()}-battle-add-hand`,
            sourceCardName,
            sourceCardArt: state.pendingChoice.sourceCardArt || chosenActionCards[0]?.artUrl,
            effectType: 'DRAW',
            title: `배틀 스킬 [카드 +${chosenActionCards.length}장 추가]`,
            description: `[${sourceCardName}] 효과로 카드 ${chosenActionCards.length}장을 패에 추가했습니다!`,
            playerIndex,
            timestamp: logTimestamp(),
          },
        ];
      }
    }

    newState = addLog(
      newState,
      `[${state.pendingChoice.isPublicReveal ? '카드 공개' : '효과 드로우'}] ${player.name}이(가) [${sourceCardName}] 효과로 카드 ${chosenActionCards.length}장(${chosenActionCards.map((c) => `[${c.nameKr}]`).join(', ')})을 ${state.pendingChoice.isPublicReveal ? '공개하여 ' : '선택하여 '}패에 추가했습니다.${
        unchosenCards.length > 0
          ? revealedCards.length <= 1
            ? ' (선택하지 않은 카드는 덱 맨 위 유지)'
            : ` (선택하지 않은 ${unchosenCards.length}장은 덱 맨 아래로)`
          : ''
      }`,
      'ACTION',
      playerIndex,
      chosenActionCards.length > 0
        ? {
            cardArt: chosenActionCards[0].artUrl,
            cardName: chosenActionCards[0].nameKr,
            effectTag: state.pendingChoice.isPublicReveal ? '공개 후 패 추가' : '카드 드로우',
          }
        : undefined
    );
  }

  // 배틀 스텝(판정 이전 CLASH_REVEAL)에서 협주 배치/트래시 회수/리더 교체/레벨업 등으로 효과 알림이 생긴 경우 battleStepEffects에도 누적
  // (예전에는 lastEffectEvent 필드로 판단. 지금은 이 함수가 실행되는 동안 새로 나온 효과 알림 중 마지막 것 — 예전과 같은 규칙)
  const newEffectsHere = engineEffectsSince(fxMarkAtStart);
  const latestEffectHere = newEffectsHere[newEffectsHere.length - 1];
  if (newState.phase === 'CLASH_REVEAL' && !newState.clashResult && latestEffectHere) {
    newState.battleStepEffects = [
      ...(newState.battleStepEffects || []),
      {
        ...latestEffectHere,
        sourceCardArt: state.pendingChoice.sourceCardArt || latestEffectHere.sourceCardArt,
      },
    ];
  }

  // 0. 만약 clashResult가 없는 상태(배틀 스텝 또는 판정 직후)에서 deferredChoices에 들어간 항목이 있다면 pendingChoiceQueue로 즉시 흡수
  if (!newState.clashResult && newState.deferredChoices && newState.deferredChoices.length > 0) {
    const existingQ = newState.pendingChoiceQueue || [];
    const merged = [...existingQ];
    for (const dc of newState.deferredChoices) {
      if (dc.id !== newState.pendingChoice?.id && !merged.some((q) => q.id === dc.id)) {
        merged.push(dc);
      }
    }
    newState.pendingChoiceQueue = merged;
    newState.deferredChoices = [];
    newState.deferredChoice = null;
  }

  // 1. 효과 해결 중(예: 캐릭터 진화 스킬 발동) 새로운 pendingChoice가 생성되었다면 우선 반환
  if (newState.pendingChoice) {
    return newState;
  }

  // 1-B. 큐에 대기 중인 다음 선택 발동 효과가 있다면 순차적으로 표출
  if (newState.pendingChoiceQueue && newState.pendingChoiceQueue.length > 0) {
    const [nextChoice, ...rest] = newState.pendingChoiceQueue;
    newState.pendingChoice = nextChoice;
    newState.pendingChoiceQueue = rest;
    return newState;
  }

    // 1-C. 보류 중이던 효과 드로우 연출이 있다면 활성화
  if (!newState.lastEffectDraw && newState.deferredEffectDraws && newState.deferredEffectDraws.length > 0) {
    const [nextDraw, ...remDraws] = newState.deferredEffectDraws;
    newState.lastEffectDraw = nextDraw;
    newState.deferredEffectDraws = remDraws;
    newState.deferredEffectDraw = remDraws[0] || null;
  }

  // 배틀 페이즈 종료 시점의 회수 효과(RECOVER_BP01_069) 처리 완료 시 턴 종료로 직행
  if (onResolveType === 'RECOVER_BP01_069') {
    return checkHandOverflowOrEndTurn(newState);
  }

  // 배틀 없이 턴 종료 시 패 전체 공개 팝업 확인 완료 → 엔드 페이즈 진행
  if (state.pendingChoice.endTurnAfterResolve) {
    return checkHandOverflowOrEndTurn(newState);
  }

  // 양양 Lv.2 또는 턴 종료 페이즈(END_PHASE) 효과 완료 시 패 상한 체크 및 턴 종료 마무리
  if (onResolveType === 'BP01_022_YANGYANG_SWAP' || newState.phase === 'END_PHASE') {
    const activeIdx = newState.activePlayerIndex;
    if (newState.players[activeIdx].hand.length > 8) {
      return { ...newState, phase: 'DISCARD_OVERFLOW' };
    }
    // END_PHASE 상태로 반환하여 화면에 턴 종료 페이즈 배너를 노출한 뒤 다음 턴으로 전환
  return newState;
  }

  // 코스트 지불 완료 직후: 배틀 스텝 스킬 적용 후 판정 스텝으로 진행
  if (onResolveType === 'PAY_CLASH_CONCERTO_COST') {
    newState = applyBattleStepSkills(newState);
    if (newState.pendingChoice) {
      return newState;
    }
    return finishClashJudgment(newState);
  }

  // 2. 배틀 스텝(Battle Step) 선택 발동 효과(양 플레이어가 카드를 세트하고 판정을 앞둔 상태)를 완료한 경우:
  // 오직 양측 대결 카드가 세트되어 있을 때만 판정 스텝(finishClashJudgment)을 실행!
  if (
    newState.phase === 'CLASH_REVEAL' &&
    !newState.clashResult &&
    Boolean(newState.players[0].clashCard || newState.players[1].clashCard)
  ) {
    if (newState.lastEffectDraw) {
      return newState;
    }
    return finishClashJudgment(newState);
  }

  // 3. 전투 종료 후 보류되었던 효과(트래시 카드 회수, 패배 드로우 등)가 완료되었거나,
  // 이미 clashResult 판정이 끝난 상태에서 CLASH_REVEAL인 경우 연격 단계(COMBO_STEP) 또는 턴 종료 단계로 계속 진행
  return continuePostClashOrBattlePhase(newState);
}

