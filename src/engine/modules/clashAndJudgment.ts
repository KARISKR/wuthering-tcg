import { engineRandom, engineTick, engineTag, logTimestamp } from '../rng';
import { emitUpgradeFx, emitEffectFx, engineFxMark, engineEffectsSince } from '../fxSink';
import { shuffleActionDeck } from '../../data/cards';
import {
  GameState,
  GamePhase,
  PlayerState,
  ClashResult,
  ActionCard,
  CharacterCard,
  CardColor,
  TriggeredEffectEvent,
  PendingChoice,
  EffectDrawAnimation,
} from '../../types/tcg';
import {
  isSameCharacter,
  getAllCardsInSlot,
  getActiveCharacterCards,
  hasActiveCharacterSkill,
  slotHasCharacterSkill,
  playerHasCharacterSkill,
  isLeaderSkillCard,
  isEchoCard,
  canPlayerUseActionCard,
  isNormalAttackCard,
  isAerialCard,
  getEffectiveCardCost,
  getConcertoSonataBonusDamage,
  findEvolutionCard,
  findLv2Card,
  findAllLv2Cards,
  findAllUpgradableCards,
  isIntroSkillCard,
} from './cardRules';
import {
  spendConcertoCost,
  refreshActionDeckIfEmpty,
  drawSingleCardFromDeck,
  filterUniqueCardsById,
  clonePlayer,
  addCardsToHand,
  addCardsToDropZone,
  addCardsToConcertoZone,
  addLog,
  queueChoice,
  queueEffectDraw,
} from './stateUtils';
import {
  applyCharacterEvolutionSkills,
  triggerShorekeeperSwitchSkill,
  recordHpChange,
  triggerShorekeeperHealPassive,
  applyDamageWithLeaderModifiers,
  applyBossEchoHitEffects,
} from './damageAndPassives';
import { executeEndPhase } from './turnLifecycle';
import { getCardEffect } from '../effects/cardEffectRegistry';

export function setClashCard(
  state: GameState,
  playerIndex: 0 | 1,
  cardId: string | null,
  spentConcertoIds?: string[]
): { success: boolean; newState: GameState; error?: string } {
  if (state.pendingChoice) {
    return { success: false, newState: state, error: '발동 중인 카드 효과 선택을 먼저 완료해야 합니다.' };
  }
  // 대결 세트 단계에서 아직 세트하지 않은 플레이어만 (두 번 세트하면 먼저 낸 카드가 사라지던 문제 방지)
  if (state.phase !== 'CLASH_SET' || state.players[playerIndex].clashCardReady) {
    return { success: false, newState: state, error: '지금은 대결 카드를 세트할 수 없습니다.' };
  }
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const player = playerIndex === 0 ? p0 : p1;
  const isTurnPlayer = playerIndex === state.activePlayerIndex;
  const turnPlayerReady = state.players[state.activePlayerIndex].clashCardReady;

  // 공식 룰 604.1.1.2 & 604.1.1.3: 턴 플레이어가 먼저 세트해야 함
  if (!isTurnPlayer && !turnPlayerReady) {
    return {
      success: false,
      newState: state,
      error: `공식 룰 604.1.1.2: 턴 플레이어(${state.players[state.activePlayerIndex].name})가 먼저 대결 카드를 세트해야 합니다.`,
    };
  }

  if (cardId === null) {
    // 카드를 내지 않고 패스
    const hasPlayableCard = player.hand.some((c) => {
      const effCost = getEffectiveCardCost(player, c);
      return (
        player.concertoZone.length >= effCost &&
        canPlayerUseActionCard(player.slots, c, player.actionArea).canUse
      );
    });

    // 공식 룰 604.1.1.2 & FAQ Q9: 턴 플레이어는 패에 사용 가능한 카드가 있으면 반드시 세트해야 함!
    if (isTurnPlayer && hasPlayableCard) {
      return {
        success: false,
        newState: state,
        error: '공식 룰(604.1.1.2 & FAQ Q9): 턴 플레이어(공격자)는 패에 사용 가능한 대결 카드가 있으면 반드시 세트해야 합니다.',
      };
    }

    player.clashCard = null;
    player.clashCardReady = true;
    player.pendingSpentConcertoIds = spentConcertoIds;

    let newState: GameState = {
      ...state,
      players: [p0, p1],
    };

    if (isTurnPlayer) {
      // 공식 룰 604.1.1.2 & FAQ Q9: 낼 수 있는 카드가 없어 패 전체를 공개하고 패스!
      player.hand.forEach((c) => {
        c.isRevealed = true;
      });
      const handCardNames = player.hand.map((c) => `[${c.nameKr}]`).join(', ') || '0장';
      newState = addLog(
        newState,
        `[공식 룰 604.1.1.2 패 공개] 턴 플레이어 ${player.name}의 패에 사용 가능한 대결 카드가 없어, 공식 룰에 따라 패 전체(${handCardNames})를 공개하고 카드를 배치하지 않았습니다. 상대방(${playerIndex === 0 ? p1.name : p0.name})이 카드 세트 여부를 결정합니다.`,
        'ACTION',
        playerIndex,
        { effectTag: '패 전체 공개' }
      );

      // 상대방(비턴 플레이어)에게 턴 플레이어의 패를 확인하는 팝업 띄우기
      const opponentIndex = (playerIndex === 0 ? 1 : 0) as 0 | 1;
      const revealChoice: PendingChoice = {
        id: `choice-${engineTick()}-clash-hand-reveal`,
        playerIndex: opponentIndex,
        title: `【공식 룰 604.1.1.2】 턴 플레이어(${player.name}) 패 공개 확인`,
        sourceCardName: '공식 룰 604.1.1.2 (배틀 스텝)',
        sourceCardArt: player.slots.leader.artUrl,
        description: `턴 플레이어(${player.name})의 패에 사용 가능한 대결 카드가 없어, 공식 룰(604.1.1.2 & FAQ Q9)에 따라 패 전체(${player.hand.length}장)를 모두 공개합니다.\n카드를 확인하신 후, 비턴 플레이어로서 대결 카드를 세트하거나 패스할 수 있습니다.`,
        revealedCards: [...player.hand],
        minSelect: 0,
        maxSelect: 0,
        onResolveType: 'VIEW_ONLY',
      };
      // 배틀 스텝 도중 비턴 플레이어에게 즉시 패를 보여주어야 하므로 isDeferred를 false로 즉시 표출
      newState = queueChoice(newState, revealChoice, false);
    } else {
      newState = addLog(
        newState,
        `[대결 패스] 비턴 플레이어 ${player.name}이(가) 카드를 세트하지 않고 패스를 선택했습니다.`,
        'ACTION',
        playerIndex
      );
    }

    return { success: true, newState };
  } else {
    const card = player.hand.find((c) => c.id === cardId);
    if (!card) {
      return { success: false, newState: state, error: '패에 카드가 없습니다.' };
    }

    // 코스트 검증 (SD01-016 적색 코스트 페널티 반영)
    const effectiveCost = getEffectiveCardCost(player, card);
    if (player.concertoZone.length < effectiveCost) {
      return {
        success: false,
        newState: state,
        error: `비용(COST ${effectiveCost})이 부족합니다. 현재 협주: ${player.concertoZone.length}`,
      };
    }

    // 전용 카드 및 에코 중복 조건 검증
    const cardUsage = canPlayerUseActionCard(player.slots, card, player.actionArea);
    if (!cardUsage.canUse) {
      return {
        success: false,
        newState: state,
        error: cardUsage.reason || `이 카드는 사용할 수 없습니다.`,
      };
    }

    // [공식 룰 604.1.1.2] 세트 단계에서는 카드를 뒷면으로만 배치하며, 협주 카드는 아직 버리지 않습니다 (동시 공개 시점에 지불)!
    player.hand = player.hand.filter((c) => c.id !== cardId);
    player.clashCard = card;
    player.clashCardReady = true;

    let newState: GameState = {
      ...state,
      players: [p0, p1],
    };

    newState = addLog(
      newState,
      `[대결 세트] ${player.name}이(가) 대결 슬롯에 액션 카드를 뒷면으로 세트했습니다. (비공개 준비 완료)`,
      'ACTION',
      playerIndex
    );
    return { success: true, newState };
  }

  let newState: GameState = {
    ...state,
    players: [p0, p1],
  };

  // 양 플레이어 모두 카드를 세트한 후에는 전장 대치 연출(900ms)을 거쳐 useGame에서 비동기로 resolveClash를 호출합니다.
  // 수동 즉시 판정은 forceResolveClash를 통해 지원됩니다.
  return { success: true, newState };
}

// 대결 즉시 강제 판정 (마스터듀얼식 수동 진행 지원 및 대기 멈춤 방지)
export function forceResolveClash(state: GameState): GameState {
  if (state.phase !== 'CLASH_SET') return state;

  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  // AI가 아직 세트하지 않은 경우 AI 최선 카드 세트
  if (!p1.clashCardReady && p1.isAi) {
    const usable = p1.hand.find((c) => {
      const effCost = getEffectiveCardCost(p1, c);
      return p1.concertoZone.length >= effCost && canPlayerUseActionCard(p1.slots, c, p1.actionArea).canUse;
    });
    if (usable) {
      p1.hand = p1.hand.filter((c) => c.id !== usable.id);
      p1.clashCard = usable;
      newState = addLog(
        newState,
        `[대결 세트] ${p1.name}이(가) 대결 슬롯에 액션 카드를 뒷면으로 세트했습니다. (비공개 준비 완료)`,
        'ACTION',
        1
      );
    }
  }

  p0.clashCardReady = true;
  p1.clashCardReady = true;
  newState.players = [p0, p1];

  return resolveClash(newState);
}

// ==========================================
// 배틀 스텝 (Battle Step 604.1.1) 캐릭터 & 카드 스킬 처리
// (카드가 동시에 오픈된 직후 배틀에 돌입하여 발동)
// ==========================================
export function applyBattleStepSkills(state: GameState): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const players = [p0, p1] as [PlayerState, PlayerState];
  const battleStepEffects: TriggeredEffectEvent[] = [...(state.battleStepEffects || [])];
  let newState: GameState = { ...state, players, battleStepEffects };

  // 양 플레이어 순회하며 공개된 대결 카드에 따른 배틀 스킬 처리
  for (const playerIndex of [0, 1] as const) {
    let player = players[playerIndex];
    const oppIdx = (playerIndex === 0 ? 1 : 0) as 0 | 1;
    const oppPlayer = players[oppIdx];
    const clashCard = player.clashCard;
    if (!clashCard) continue;

    const leaderCards = getAllCardsInSlot(player.slots.leader);

    // 1. 적색 배틀 시 스킬
    if (clashCard.color === 'RED') {
      // 1-A. 치샤 [BP01-027]: 적색 카드로 배틀 시 상대에게 1pt 피해 (리더 스킬 - 진화 계승 포함)
      const hasChixia0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-027') ||
        c.characterName === '치샤' ||
        c.nameKr.includes('치샤')
      );
      if (hasChixia0) {
        const prevHp = oppPlayer.hp;
        const dealt = applyDamageWithLeaderModifiers(oppPlayer, 1, true);
        if (dealt > 0) {
          newState = recordHpChange(
            newState,
            oppIdx,
            'DAMAGE',
            dealt,
            prevHp,
            oppPlayer.hp,
            '[치샤 BP01-027] 적색 카드 배틀 효과 피해',
            '치샤',
            player.slots.leader.artUrl
          );
        }
        const effEvent: TriggeredEffectEvent = {
          id: `eff-${engineTick()}-chixia0-${playerIndex}`,
          sourceCardName: '치샤',
          sourceCardArt: player.slots.leader.artUrl,
          effectType: 'DAMAGE',
          title: '치샤 배틀 효과',
          description: `적색 카드로 배틀에 돌입하여 상대에게 ${dealt}pt 데미지를 입혔습니다!`,
          playerIndex,
          timestamp: logTimestamp(),
        };
        battleStepEffects.push(effEvent);
        newState = addLog(
          newState,
          `[치샤 배틀 효과] 적색 카드로 배틀에 돌입하여 상대에게 ${dealt}pt 데미지를 입혔습니다!`,
          'DAMAGE',
          playerIndex,
          { amount: dealt, effectTag: '배틀 피해' }
        );
      }

      // 1-B. 금희 [BP01-030]: 적색 카드로 배틀 시 상대에게 1pt 피해 (리더 스킬 - 진화 계승 포함)
      const hasJinhsi0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-030') ||
        c.characterName === '금희' ||
        c.nameKr.includes('금희')
      );
      if (hasJinhsi0) {
        const prevHp = oppPlayer.hp;
        const dealt = applyDamageWithLeaderModifiers(oppPlayer, 1, true);
        if (dealt > 0) {
          newState = recordHpChange(
            newState,
            oppIdx,
            'DAMAGE',
            dealt,
            prevHp,
            oppPlayer.hp,
            '[금희 BP01-030] 적색 카드 배틀 효과 피해',
            '금희',
            player.slots.leader.artUrl
          );
        }
        const effEvent: TriggeredEffectEvent = {
          id: `eff-${engineTick()}-jinhsi0-${playerIndex}`,
          sourceCardName: '금희',
          sourceCardArt: player.slots.leader.artUrl,
          effectType: 'DAMAGE',
          title: '금희 배틀 효과',
          description: `적색 카드로 배틀에 돌입하여 상대에게 ${dealt}pt 데미지를 입혔습니다!`,
          playerIndex,
          timestamp: logTimestamp(),
        };
        battleStepEffects.push(effEvent);
        newState = addLog(
          newState,
          `[금희 배틀 효과] 적색 카드로 배틀에 돌입하여 상대에게 ${dealt}pt 데미지를 입혔습니다!`,
          'DAMAGE',
          playerIndex,
          { amount: dealt, effectTag: '배틀 피해' }
        );
      }

      // 1-C. 상대 양양 Lv.2 [SD01-003]: 상대가 적색 카드로 배틀 시 1 COST 지불 가능. 미지불 시 3pt 피해
      const oppLeaderCards = getAllCardsInSlot(oppPlayer.slots.leader);
      const oppHasYangyangSd01003 = oppLeaderCards.some((c) => c.code?.startsWith('SD01-003'));
      if (oppHasYangyangSd01003) {
        if (player.concertoZone.length >= 1) {
          spendConcertoCost(player, 1);
          newState = addLog(
            newState,
            `[상대 양양 Lv.2 SD01-003 배틀 효과] 상대 적색 배틀 견제로 1 COST를 지불했습니다.`,
            'ACTION',
            playerIndex
          );
        } else {
          const prevHp = player.hp;
          const dealt = applyDamageWithLeaderModifiers(player, 3, true);
          if (dealt > 0) {
            newState = recordHpChange(
              newState,
              playerIndex,
              'DAMAGE',
              dealt,
              prevHp,
              player.hp,
              '[상대 양양 Lv.2 SD01-003 배틀 효과] 1 COST 미지불 견제 피해',
              '양양 Lv.2 [SD01-003]',
              oppPlayer.slots.leader.artUrl
            );
          }
          newState = addLog(
            newState,
            `[상대 양양 Lv.2 SD01-003 배틀 효과] 1 COST를 지불할 수 없어 ${dealt}pt 데미지를 받았습니다!`,
            'DAMAGE',
            oppIdx,
            { amount: dealt, effectTag: '배틀 피해' }
          );
        }
      }
    }

    // 2. 녹색 배틀 시 스킬
    if (clashCard.color === 'GREEN') {
      // 2-A. 방랑자(여) [BP01-018] / 방랑자(남) [BP01-021] 배틀 효과 (리더 스킬 - 진화 계승 포함)
      // 공식 룰 & Q&A Q5: 공개할 장수(최대 2장: 2장/1장/0장)를 먼저 선언 후, 덱에 남은 만큼 공개하여 패에 추가하고 효과 종료 후 덱이 0장이면 트래시를 덱으로 리프레시
      const hasRover0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-018') ||
        c.code?.startsWith('BP01-021') ||
        (c.characterName?.includes('방랑자') || c.nameKr?.includes('방랑자'))
      );
      if (hasRover0 && player.actionDeck.length > 0) {
        if (player.isAi) {
          const drawCount = Math.min(2, player.actionDeck.length);
          const revealed = player.actionDeck.splice(0, drawCount);
          revealed.forEach((c) => {
            c.isRevealed = true;
          });
          addCardsToHand(player, revealed);
          const refreshed = refreshActionDeckIfEmpty(player);
          newState = addLog(
            newState,
            `[카드 공개 & 패 추가] [방랑자 배틀 효과] ${player.name}이(가) 녹색 카드 배틀 효과로 덱 위의 ${revealed.length}장([${revealed.map((c) => c.nameKr).join(', ')}])을 공개하고 패에 추가했습니다.${refreshed ? ' (덱 소진으로 트래시 카드를 뒷면으로 액션 덱에 셔플)' : ''}`,
            'ACTION',
            playerIndex,
            { cardArt: revealed[0].artUrl, cardName: revealed[0].nameKr, effectTag: '카드 공개 & 패 추가' }
          );
          if (!newState.players[0].isAi) {
            const aiRoverReveal: PendingChoice = {
              id: `choice-${engineTick()}-ai-rover0-reveal`,
              playerIndex: 0,
              title: '상대 카드 공개 확인 — 방랑자 배틀 효과',
              sourceCardName: `${player.slots.leader.nameKr}`,
              sourceCardArt: player.slots.leader.artUrl,
              description: `상대(${player.name})가 녹색 카드 배틀 효과로 덱 위의 카드 ${revealed.length}장(${revealed.map((c) => `[${c.nameKr}]`).join(', ')})을 공개하고 손패에 추가했습니다!`,
              revealedCards: revealed,
              minSelect: 0,
              maxSelect: 0,
              onResolveType: 'VIEW_ONLY',
              isPublicReveal: true,
              sourceZone: 'DECK',
            };
            newState = queueChoice(newState, aiRoverReveal, false);
          }
          players[playerIndex] = player;
        } else {
          // Human 유저: 덱 카드를 미리 보여주지 않고, 몇 장을 공개하여 패에 추가할지 먼저 선택! (덱 잔여가 1장이어도 공식 Q&A Q5에 따라 최대 2장 선언 가능)
          const roverChoice: PendingChoice = {
            id: `choice-${engineTick()}-${engineTag()}`,
            playerIndex,
            title: '방랑자 배틀 효과 — 카드 공개 및 패 추가',
            sourceCardName: player.slots.leader.nameKr || '방랑자',
            sourceCardArt: player.slots.leader.artUrl,
            description: `【배틀 효과】자신이 녹색 카드로 배틀 시, 자신의 덱 위의 카드를 최대 2장 공개하고 패에 추가합니다.\n덱에서 공개하여 패에 추가할 카드 장수를 선택하세요. (현재 덱 잔여: ${player.actionDeck.length}장)`,
            revealedCards: [],
            minSelect: 0,
            maxSelect: 2,
            onResolveType: 'ROVER_0_DRAW_PROMPT',
            isPublicReveal: true,
            sourceZone: 'DECK',
          };
          newState = queueChoice(newState, roverChoice, false);
          players[playerIndex] = player;
        }
      }

      // 2-B. 파수인 [BP01-010]: 녹색 카드로 배틀 시 덱 위 1장을 공개하고 패에 추가 가능 (리더 스킬 - 진화 계승 포함)
      const hasShorekeeper0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-010') ||
        (c.characterName === '파수인' || c.nameKr.includes('파수인'))
      );
      if (hasShorekeeper0) {
        const revealed = player.actionDeck.splice(0, Math.min(1, player.actionDeck.length));
        if (revealed.length > 0) {
          revealed.forEach((c) => {
            c.isRevealed = true;
          });
          if (player.isAi) {
            addCardsToHand(player, revealed);
            const refreshed = refreshActionDeckIfEmpty(player);
            newState = addLog(
              newState,
              `[카드 공개 & 패 추가] [파수인 Lv.0 BP01-010 배틀 효과] ${player.name}이(가) 녹색 카드 배틀 효과로 덱 위의 [${revealed[0].nameKr}] 카드를 공개하고 패에 추가했습니다.${refreshed ? ' (덱 소진으로 트래시 카드를 뒷면으로 액션 덱에 셔플)' : ''}`,
              'ACTION',
              playerIndex,
              { cardArt: revealed[0].artUrl, cardName: revealed[0].nameKr, effectTag: '카드 공개 & 패 추가' }
            );
            if (!newState.players[0].isAi) {
              const aiShoreReveal: PendingChoice = {
                id: `choice-${engineTick()}-ai-shore0-reveal`,
                playerIndex: 0,
                title: '상대 카드 공개 확인 — 파수인 Lv.0 배틀 효과',
                sourceCardName: '파수인 [BP01-010]',
                sourceCardArt: player.slots.leader.artUrl,
                description: `상대(${player.name})가 녹색 카드 배틀 효과로 덱 위의 카드 1장([${revealed[0].nameKr}])을 공개하고 손패에 추가했습니다!`,
                revealedCards: revealed,
                minSelect: 0,
                maxSelect: 0,
                onResolveType: 'VIEW_ONLY',
                isPublicReveal: true,
                sourceZone: 'DECK',
              };
              newState = queueChoice(newState, aiShoreReveal, false);
            }
            players[playerIndex] = player;
          } else {
            const shoreChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex,
              title: '파수인 Lv.0 배틀 효과 — 카드 공개 및 패 추가',
              sourceCardName: '파수인 [BP01-010]',
              sourceCardArt: player.slots.leader.artUrl,
              description: '【배틀 효과】 녹색 카드로 배틀하여 덱 위의 카드 1장을 양측(상대 포함)에 공개했습니다!\n공개된 카드를 손패에 추가할 수 있습니다 (0장 선택 시 덱 맨 위 유지).',
              revealedCards: revealed,
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'ADD_TO_HAND',
              isPublicReveal: true,
              sourceZone: 'DECK',
            };
            newState = queueChoice(newState, shoreChoice, false);
            players[playerIndex] = player;
          }
        }
      }
    }

    // 3. 청색 배틀 시 스킬 (리더 스킬 - 진화 계승 포함)
    if (clashCard.color === 'BLUE') {
      const hasYangyang0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-024') ||
        (c.characterName === '양양' || c.nameKr.includes('양양'))
      );
      const hasSanhua0 = leaderCards.some((c) =>
        c.code?.startsWith('BP01-033') ||
        (c.characterName === '산화' || c.nameKr.includes('산화'))
      );
      if (hasYangyang0 || hasSanhua0) {
        const card = drawSingleCardFromDeck(player);
        if (card) {
          if (player.isAi) {
            addCardsToConcertoZone(player, [card]);
            newState = addLog(
              newState,
              `[협주 충전] [${hasYangyang0 ? '양양' : '산화'} 배틀 효과] 덱에서 [${card.nameKr}] 카드를 협주 에리어에 충전했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
              'ACTION',
              playerIndex
            );
          } else {
            const charName = hasYangyang0 ? '양양' : '산화';
            const concertoChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex,
              title: `${charName} 배틀 효과 (협주 배치 선택)`,
              sourceCardName: `${charName} [배틀 효과]`,
              sourceCardArt: player.slots.leader.artUrl,
              description: '청색 카드로 배틀에 돌입했습니다. 덱 위의 카드 1장을 협주 에리어에 배치하시겠습니까?',
              revealedCards: [card],
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'SET_CONCERTO',
              sourceZone: 'DECK',
            };
            newState = queueChoice(newState, concertoChoice, false);
            players[playerIndex] = player;
          }
        }
      }
    }

    // 4. 피어난 동백꽃 [BP01-048] 배틀 효과: 카멜리아 레벨업! (유저 수동 선택 지원)
    if (clashCard.code === 'BP01-048') {
      const camSlotKey = (['leader', 'leftSupport', 'rightSupport'] as const).find(
        (k) => player.slots[k]?.characterName === '카멜리아'
      );
      if (camSlotKey && player.slots[camSlotKey]) {
        const currentCam = player.slots[camSlotKey]!;
        const upgradableCams = findAllUpgradableCards(player.characterDeck, currentCam);
        if (upgradableCams.length > 0) {
          if (player.isAi) {
            const nextCam = findEvolutionCard(player.characterDeck, currentCam) || upgradableCams[0];
            player.characterDeck = player.characterDeck.filter((c) => c.id !== nextCam.id);
            const prevUnderlying = currentCam.underlyingCards || [];
            player.slots[camSlotKey] = {
              ...nextCam,
              underlyingCards: [...prevUnderlying, { ...currentCam, underlyingCards: undefined }],
            };
            emitUpgradeFx({
              id: `upgrade-${engineTick()}-${engineTag()}`,
              playerIndex,
              playerName: player.name,
              character: { ...nextCam },
              previousLevel: currentCam.level as 0 | 1 | 2,
              newLevel: nextCam.level as 1 | 2,
              slotName: camSlotKey,
            });
            newState = addLog(
              newState,
              `[피어난 동백꽃 BP01-048 배틀 효과] [카멜리아]가 [${nextCam.nameKr}](Lv.${nextCam.level})(으)로 각성 레벨업했습니다!`,
              'ACTION',
              playerIndex,
              { cardArt: nextCam.artUrl, cardName: nextCam.nameKr, effectTag: '배틀 레벨업' }
            );
            newState.players = players;
            newState = applyCharacterEvolutionSkills(newState, playerIndex, camSlotKey, nextCam, currentCam, false);
            player = { ...newState.players[playerIndex] };
            players[playerIndex] = player;
          } else {
            const upgradeChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex,
              title: '피어난 동백꽃 — 카멜리아 레벨업 대상 선택',
              sourceCardName: '피어난 동백꽃 [BP01-048]',
              sourceCardArt: clashCard.artUrl,
              description: `캐릭터 덱에서 [카멜리아](현재 Lv.${currentCam.level}) 위에 겹쳐 레벨업할 카드를 직접 선택하세요.`,
              revealedCards: upgradableCams,
              minSelect: 1,
              maxSelect: 1,
              onResolveType: 'SELECT_EFFECT_UPGRADE',
              targetSlot: camSlotKey,
            };
            newState = queueChoice(newState, upgradeChoice, false);
            players[playerIndex] = player;
          }
        }
      }
    }

    // 5. 그늘이의 대폭주 [BP01-062] 배틀 효과: 앙코를 Lv.2로 진화(수동 카드 선택)시키고 리더를 앙코로 교체!
    if (clashCard.code === 'BP01-062') {
      const ankeSlotKey = (['leader', 'leftSupport', 'rightSupport'] as const).find(
        (k) => player.slots[k]?.characterName === '앙코'
      );
      if (ankeSlotKey && player.slots[ankeSlotKey]) {
        // 먼저 리더를 앙코로 교체
        if (ankeSlotKey !== 'leader') {
          const prevLeader = player.slots.leader;
          const nextLeader = player.slots[ankeSlotKey]!;
          player.slots.leader = nextLeader;
          player.slots[ankeSlotKey] = prevLeader;
          newState.players = players;
          newState = triggerShorekeeperSwitchSkill(newState, playerIndex, player, prevLeader, nextLeader);
          // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
          Object.assign(player, newState.players[playerIndex]);
        }
        const currentAnke = player.slots.leader;
        const lv2AnkeCards = findAllLv2Cards(player.characterDeck, currentAnke);

        if (lv2AnkeCards.length > 0) {
          if (player.isAi) {
            const lv2Anke = lv2AnkeCards.find((c) => c.code?.startsWith('BP01-011')) || lv2AnkeCards[0];
            player.characterDeck = player.characterDeck.filter((c) => c.id !== lv2Anke.id);
            const prevUnderlying = currentAnke.underlyingCards || [];
            player.slots.leader = {
              ...lv2Anke,
              underlyingCards: [...prevUnderlying, { ...currentAnke, underlyingCards: undefined }],
            };
            emitUpgradeFx({
              id: `upgrade-${engineTick()}-${engineTag()}`,
              playerIndex,
              playerName: player.name,
              character: { ...lv2Anke },
              previousLevel: currentAnke.level as 0 | 1 | 2,
              newLevel: 2,
              slotName: 'leader',
            });
            newState = addLog(
              newState,
              `[그늘이의 대폭주 BP01-062 배틀 효과] 앙코를 Lv.2 [${lv2Anke.code}]로 각성시키고 리더를 [앙코]로 교체했습니다!`,
              'ACTION',
              playerIndex,
              { cardArt: clashCard.artUrl, cardName: '그늘이의 대폭주', effectTag: '리더 교체&진화' }
            );
            newState.players = players;
            newState = applyCharacterEvolutionSkills(newState, playerIndex, 'leader', lv2Anke, currentAnke, false);
            player = { ...newState.players[playerIndex] };
            players[playerIndex] = player;
          } else {
            newState = addLog(
              newState,
              `[그늘이의 대폭주 BP01-062 배틀 효과] 리더를 [앙코]로 교체했습니다! 캐릭터 덱에서 배치할 Lv.2 [앙코]를 선택하세요.`,
              'ACTION',
              playerIndex,
              { cardArt: clashCard.artUrl, cardName: '그늘이의 대폭주', effectTag: '리더 교체&진화' }
            );
            const upgradeChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex,
              title: '그늘이의 대폭주 — Lv.2 앙코 레벨업 카드 선택',
              sourceCardName: '그늘이의 대폭주 [BP01-062]',
              sourceCardArt: clashCard.artUrl,
              description: '캐릭터 덱에서 [앙코] 위에 배치하여 레벨업할 레벨 2 [앙코] 카드 1장을 직접 선택하세요.',
              revealedCards: lv2AnkeCards,
              minSelect: 1,
              maxSelect: 1,
              onResolveType: 'SELECT_EFFECT_UPGRADE',
              targetSlot: 'leader',
            };
            newState = queueChoice(newState, upgradeChoice, false);
            players[playerIndex] = player;
          }
        } else {
          newState = addLog(
            newState,
            `[그늘이의 대폭주 BP01-062 배틀 효과] 리더를 [앙코]로 교체했습니다! (캐릭터 덱에 남은 Lv.2 앙코 없음)`,
            'ACTION',
            playerIndex,
            { cardArt: clashCard.artUrl, cardName: '그늘이의 대폭주', effectTag: '리더 교체' }
          );
        }
      }
    }

    // 6. 매서운 가시 [BP01-076] 배틀 효과: 리더를 산화로 교체 가능
    if (clashCard.code === 'BP01-076') {
      const sanhuaSlotKey = (['leftSupport', 'rightSupport'] as const).find(
        (k) => player.slots[k]?.characterName === '산화'
      );
      if (sanhuaSlotKey && player.slots[sanhuaSlotKey]) {
        const sanhuaChar = player.slots[sanhuaSlotKey]!;
        if (player.isAi) {
          const prevLeader = player.slots.leader;
          player.slots.leader = sanhuaChar;
          player.slots[sanhuaSlotKey] = prevLeader;
          newState.players = players;
          newState = triggerShorekeeperSwitchSkill(newState, playerIndex, player, prevLeader, sanhuaChar);
          // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
          Object.assign(player, newState.players[playerIndex]);
          newState = addLog(
            newState,
            `[매서운 가시 BP01-076 배틀 효과] 리더를 [${player.slots.leader.nameKr}](으)로 교체했습니다!`,
            'ACTION',
            playerIndex,
            { cardArt: clashCard.artUrl, cardName: '매서운 가시', effectTag: '리더 교체' }
          );
        } else {
          // Human 플레이어는 선택 모달 제공 (minSelect: 0, maxSelect: 1, 교체하지 않고 건너뛰기 가능)
          const choice: PendingChoice = {
            id: `choice-${engineTick()}-sanhua-spine-swap`,
            playerIndex,
            title: '매서운 가시 — 리더 교체 선택',
            sourceCardName: '매서운 가시 [BP01-076]',
            sourceCardArt: clashCard.artUrl,
            description: '【배틀 효과】자신의 리더를 서포터에 있는 [산화]로 교체하시겠습니까? (교체를 원치 않으시면 건너뛰기를 누르세요)',
            revealedCards: [sanhuaChar],
            minSelect: 0,
            maxSelect: 1,
            onResolveType: 'SWAP_LEADER',
          };
          newState = queueChoice(newState, choice, false);
          players[playerIndex] = player;
        }
      }
    }

    // 7. 억압 [BP01-072] 배틀 효과: 【우세】트래시 에리어에서 <기본 공격> 혹은 <공명 해방> 카드 1장 패 추가
    const isBp01072 = clashCard.code === 'BP01-072' || clashCard.code?.startsWith('BP01-072');
    if (isBp01072) {
      if (player.hasDominance) {
        const eligibleCards = player.dropZone.filter(
          (c) =>
            c.kind === 'ACTION' &&
            (isNormalAttackCard(c) ||
              (c as ActionCard).feature?.includes('공명 해방') ||
              (c as ActionCard).nameKr.includes('공명 해방') ||
              c.code === 'BP01-062')
        ) as ActionCard[];
        if (eligibleCards.length > 0) {
          if (player.isAi) {
            const [reclaimed] = player.dropZone.splice(player.dropZone.indexOf(eligibleCards[0]), 1);
            addCardsToHand(player, [reclaimed as ActionCard]);
            newState = addLog(
              newState,
              `[억압 BP01-072 우세 효과] 트래시에서 [${reclaimed.nameKr}]을(를) 패에 회수했습니다!`,
              'ACTION',
              playerIndex,
              { cardArt: reclaimed.artUrl, cardName: reclaimed.nameKr, effectTag: '트래시 회수' }
            );
          } else {
            const recoverChoice: PendingChoice = {
              id: `choice-${engineTick()}-oppress-recover`,
              playerIndex,
              title: '억압 — 트래시 카드 회수',
              sourceCardName: '억압 [BP01-072]',
              sourceCardArt: clashCard.artUrl,
              description: '【우세】트래시 에리어에서 <기본 공격> 혹은 <공명 해방> 카드 1장을 패에 추가하세요.',
              revealedCards: eligibleCards,
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'RECOVER_FROM_DROP',
            };
            newState = queueChoice(newState, recoverChoice, false);
            players[playerIndex] = player;
          }
        } else {
          newState = addLog(
            newState,
            `[억압 BP01-072 우세 효과] 우세 상태이지만 트래시 에리어에 회수할 수 있는 <기본 공격> 또는 <공명 해방> 카드가 없습니다.`,
            'ACTION',
            playerIndex
          );
        }
      } else {
        newState = addLog(
          newState,
          `[억압 BP01-072] 우세 상태가 아니므로 【우세】 효과(트래시 회수)가 발동하지 않습니다.`,
          'ACTION',
          playerIndex
        );
      }
    }

    // 8. 결말의 순환 [BP01-057] 배틀 효과: 이번 턴에 다음 사용한 2장의 <변주 스킬>은 『【콤보】카드 1장을 뽑는다.』 획득
    if (clashCard.code === 'BP01-057') {
      player.introSkillBonusDrawCount = 2;
      newState = addLog(
        newState,
        `[결말의 순환 BP01-057 배틀 효과] 이번 턴에 다음 사용할 2장의 <변주 스킬>에 드로우 효과가 부여되었습니다!`,
        'ACTION',
        playerIndex,
        { cardArt: clashCard.artUrl, cardName: clashCard.nameKr, effectTag: '변주 드로우 부여' }
      );
    }

    // 9. 용을 타고 하늘로 향해 [SD02-010] 배틀 효과: 이번 턴에 자신은 리더 교체 불가 (공식 Q&A Q9)
    if (clashCard.code === 'SD02-010') {
      player.actionFlags.leaderSwapLockedThisTurn = true;
      battleStepEffects.push({
        id: `eff-${engineTick()}-sd02-010-lock-${playerIndex}`,
        sourceCardName: clashCard.nameKr,
        sourceCardArt: clashCard.artUrl,
        effectType: 'CANCEL',
        title: '이번 턴 리더 교체 불가',
        description: '【배틀】 효과로 이번 턴에는 자신의 리더를 교체할 수 없습니다.',
        playerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[용을 타고 하늘로 향해 SD02-010 배틀 효과] 이번 턴에 ${player.name}은(는) 리더를 교체할 수 없습니다.`,
        'ACTION',
        playerIndex,
        { cardArt: clashCard.artUrl, cardName: clashCard.nameKr, effectTag: '리더 교체 불가' }
      );
    }
  }

  newState.players = players;
  newState.battleStepEffects = battleStepEffects;

  // 신규 확장팩(BP02+) 선언형 【배틀】 훅 실행
  for (const pIdx of [0, 1] as const) {
    const cc = newState.players[pIdx].clashCard;
    const bsPlugin = cc ? getCardEffect(cc.code) : undefined;
    if (cc && bsPlugin?.onBattleStep) {
      const oppIdx: 0 | 1 = pIdx === 0 ? 1 : 0;
      newState = bsPlugin.onBattleStep({
        state: newState,
        playerIndex: pIdx,
        opponentIndex: oppIdx,
        card: cc,
        opponentCard: newState.players[oppIdx].clashCard,
      });
    }
  }

  return newState;
}

// 판정 계산 로직 (배틀 스텝 발동 -> 유저 선택 대기 -> 판정 스텝 순차 실행)
export function resolveClash(state: GameState): GameState {
  // 이미 대결 결과가 산출된 상태에서 중복 호출 방지
  if (state.phase === 'CLASH_REVEAL' && state.clashResult) {
    return state;
  }

  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  const clashInitialHp: [number, number] = state.clashInitialHp ?? [p0.hp, p1.hp];
  let newState: GameState = {
    ...state,
    phase: 'CLASH_REVEAL' as GamePhase,
    clashInitialHp,
    players: [p0, p1],
  };

  // [공식 룰 604.1.1.2 & 604.1.1.3] 카드가 동시에 공개되는 순간, 각자 세트한 카드의 코스트만큼 협주 에리어의 카드를 트래시(드롭 존)로 보냅니다!
  // AI는 자동 지불하며, 인간 플레이어(!player.isAi)는 오픈된 상황에서 어떤 협주 카드를 지불할지 직접 선택합니다!
  for (const playerIndex of [0, 1] as const) {
    const player = newState.players[playerIndex];
    if (player.clashCard) {
      const effCost = getEffectiveCardCost(player, player.clashCard);
      if (effCost > 0) {
        if (player.isAi) {
          const spentCards = spendConcertoCost(player, effCost, player.pendingSpentConcertoIds);
          player.pendingSpentConcertoIds = undefined;
          if (spentCards.length > 0) {
            newState = addLog(
              newState,
              `[공식 룰 코스트 지불] ${player.name}의 대결 카드 [${player.clashCard.nameKr}]가 공개되어, COST ${effCost}만큼 협주 에리어의 카드 [${spentCards.map((c) => c.nameKr).join(', ')}]를 트래시 에리어로 보냈습니다. (남은 협주: ${player.concertoZone.length}/10)`,
              'ACTION',
              playerIndex
            );
          }
        } else {
          const costChoice: PendingChoice = {
            id: `choice-${engineTick()}-clash-concerto-p${playerIndex}`,
            playerIndex,
            title: `【대결 코스트 지불】 [${player.clashCard.nameKr}] 협주 소모`,
            sourceCardName: player.clashCard.nameKr,
            sourceCardArt: player.clashCard.artUrl,
            description: `대결 카드가 양측에 오픈되었습니다!\n[${player.clashCard.nameKr}]의 발동 코스트(COST ${effCost})를 지불할 협주 카드 ${effCost}장을 선택해주세요.`,
            revealedCards: [...player.concertoZone],
            minSelect: effCost,
            maxSelect: effCost,
            onResolveType: 'PAY_CLASH_CONCERTO_COST',
            sourceZone: 'CONCERTO',
          };
          newState = queueChoice(newState, costChoice, false);
        }
      }
    }
  }

  // 플레이어가 지불할 협주 카드를 선택해야 한다면, 카드가 오픈된 채로 모달을 띄우고 선택 대기!
  if (newState.pendingChoice) {
    return newState;
  }

  // 배틀 스텝 (Battle Step 604.1.1): 카드가 동시에 오픈된 직후 배틀에 돌입하여 배틀 스킬 발동!
  newState = applyBattleStepSkills(newState);

  // 배틀 스텝 발동 효과로 인해 유저 선택 팝업이 대기 중이면,
  // 판정(Clash Judgment)과 데미지 계산을 절대 백그라운드에서 진행하지 않고 유저 선택이 완료될 때까지 대기!
  if (newState.pendingChoice) {
    return newState;
  }

  return finishClashJudgment(newState);
}

// 판정 스텝 (Clash Judgment Step): 배틀 스텝 효과 해결 후 최종 상성/속도 비교 및 데미지 적용
// TP01 카드 판정 효과 (finishClashJudgment 끝, 【우세】가 이번 판 결과로 갱신되기 전에 호출)
//  - TP01-004 공명 촉진제 / TP01-005 심장의 선택: 승리했거나, 【우세】 상태에서 패배했을 때
//  - TP01-001 연역: 승리했을 때 트래시에서 「연역」 이외의 【파수인】 카드 1장을 패에
export function applyTp01JudgmentEffects(
  state: GameState,
  idx: 0 | 1,
  card: ActionCard | null | undefined,
  didWin: boolean,
  triggeredEffects: TriggeredEffectEvent[]
): GameState {
  if (!card) return state;
  const code = (card.code || '').split('_')[0];
  let newState = state;
  const player = newState.players[idx];
  const triggers = didWin || Boolean(player.hasDominance);
  const when = didWin ? '판정 승리' : '【우세】 판정 패배';

  // 신규 확장팩(BP02+) 선언형 【판정】 훅 실행
  const jPlugin = getCardEffect(code);
  if (jPlugin?.onJudgment) {
    newState = jPlugin.onJudgment({
      state: newState,
      playerIndex: idx,
      opponentIndex: idx === 0 ? 1 : 0,
      card,
      didWin,
      hadDominanceOnLoss: !didWin && Boolean(player.hasDominance),
      triggeredEffects,
    });
  }

  // TP01-005 심장의 선택: 덱 위 2장을 협주 에리어에 배치 (만년적설 SD02-015와 같은 처리)
  if (code === 'TP01-005' && triggers) {
    const charged: ActionCard[] = [];
    for (let i = 0; i < 2; i++) {
      const c = drawSingleCardFromDeck(player);
      if (c) charged.push(c);
    }
    if (charged.length > 0) {
      addCardsToConcertoZone(player, charged);
      triggeredEffects.push({
        id: `eff-${engineTick()}-tp01-005`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'CHARGE',
        title: `협주 에리어 +${charged.length}장 배치`,
        description: `${when}로 덱 위 카드 ${charged.length}장을 협주 에리어에 배치했습니다!`,
        playerIndex: idx,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[협주 충전] [심장의 선택 TP01-005 효과] ${when}로 덱에서 ${charged.map((c) => `[${c.nameKr}]`).join(', ')}을(를) 협주 에리어에 배치했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
        'ACTION',
        idx,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '협주 2장 충전' }
      );
      if (!player.isAi) {
        newState = queueChoice(
          newState,
          {
            id: `choice-${engineTick()}-tp01-005-concerto`,
            playerIndex: idx,
            title: '심장의 선택 — 협주 에리어 배치 확인',
            sourceCardName: '심장의 선택 [TP01-005]',
            sourceCardArt: card.artUrl,
            description: `【${when} 효과】 덱 위의 ${charged.map((c) => `[${c.nameKr}]`).join(', ')} 카드가 협주 에리어에 배치되었습니다! (현재 협주 에리어: ${player.concertoZone.length}/10)`,
            revealedCards: charged,
            minSelect: 0,
            maxSelect: 0,
            onResolveType: 'VIEW_ONLY',
            sourceZone: 'DECK',
          },
          true
        );
      }
    }
  }

  // TP01-004 공명 촉진제: 자신의 캐릭터 카드 1장을 레벨업 (리더·서포트 중 진화 카드가 있는 캐릭터)
  if (code === 'TP01-004' && triggers) {
    const options = (['leader', 'leftSupport', 'rightSupport'] as const)
      .map((slot) => {
        const current = player.slots[slot];
        return current ? { slot, current, cards: findAllUpgradableCards(player.characterDeck, current) } : null;
      })
      .filter((o): o is NonNullable<typeof o> => !!o && o.cards.length > 0);

    if (options.length === 0) {
      newState = addLog(
        newState,
        `[공명 촉진제 TP01-004 효과] 캐릭터 덱에 리더·서포트 위에 겹칠 수 있는 진화 카드가 없어 레벨업이 불발되었습니다.`,
        'ACTION',
        idx
      );
    } else if (player.isAi) {
      const scoreUpgradeOption = (opt: (typeof options)[number], cand: CharacterCard): number => {
        const cCode = (cand.code || '').split('_')[0];
        let s = cand.level === 2 ? 12 : 4;
        if (opt.slot === 'leader') s += 3;
        if (['SD01-001', 'BP01-001', 'SD02-005', 'BP01-011', 'BP01-006', 'SD01-005'].includes(cCode)) s += 6;
        else if (['BP01-007', 'BP01-016', 'BP01-019', 'BP01-031', 'BP01-025'].includes(cCode)) s += 4;
        else if (['BP01-023', 'BP01-017', 'BP01-020', 'BP01-013', 'BP01-003', 'BP01-032', 'BP01-009', 'BP01-008'].includes(cCode)) s += 4;
        return s;
      };
      let bestOpt = options[0];
      let bestNext = findEvolutionCard(player.characterDeck, bestOpt.current) || bestOpt.cards[0];
      if (player.name !== 'LEGACY_AI') {
        let bestScore = -999;
        for (const opt of options) {
          for (const cand of opt.cards) {
            const sc = scoreUpgradeOption(opt, cand);
            if (sc > bestScore) {
              bestScore = sc;
              bestOpt = opt;
              bestNext = cand;
            }
          }
        }
      }
      const { slot, current } = bestOpt;
      const next = bestNext;
      player.characterDeck = player.characterDeck.filter((c) => c.id !== next.id);
      const { underlyingCards: prevStack, ...cleanCurrent } = current;
      player.slots[slot] = { ...next, underlyingCards: [...(prevStack || []), cleanCurrent] };
      triggeredEffects.push({
        id: `eff-${engineTick()}-tp01-004`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'BUFF',
        title: `${current.nameKr} 각성 레벨업! (Lv.${next.level})`,
        description: `${when}로 [${current.nameKr}]이(가) [${next.nameKr}](Lv.${next.level})(으)로 레벨업했습니다!`,
        playerIndex: idx,
        timestamp: logTimestamp(),
      });
      emitUpgradeFx({
        id: `upgrade-${engineTick()}-${engineTag()}`,
        playerIndex: idx,
        playerName: player.name,
        character: { ...next },
        previousLevel: current.level as 0 | 1,
        newLevel: next.level as 1 | 2,
        slotName: slot,
      });
      newState = addLog(
        newState,
        `[공명 촉진제 TP01-004 효과] ${when}로 [${current.nameKr}]이(가) [${next.nameKr}](Lv.${next.level})(으)로 레벨업했습니다!`,
        'ACTION',
        idx,
        { cardArt: next.artUrl, cardName: next.nameKr, effectTag: '판정 레벨업' }
      );
      newState = applyCharacterEvolutionSkills(newState, idx, slot, next, current, true);
    } else {
      newState = queueChoice(
        newState,
        {
          id: `choice-${engineTick()}-${engineTag()}`,
          playerIndex: idx,
          title: '공명 촉진제 — 레벨업할 캐릭터 선택',
          sourceCardName: '공명 촉진제 [TP01-004]',
          sourceCardArt: card.artUrl,
          description:
            options.length === 1
              ? `캐릭터 덱에서 [${options[0].current.nameKr}](현재 Lv.${options[0].current.level}) 위에 겹쳐 레벨업할 카드를 선택하세요.`
              : '레벨업할 캐릭터의 진화 카드를 선택하세요. (리더·서포트 중 1장, 고른 카드와 같은 캐릭터가 레벨업합니다)',
          revealedCards: options.flatMap((o) => o.cards),
          minSelect: 1,
          maxSelect: 1,
          onResolveType: 'SELECT_EFFECT_UPGRADE',
          // 대상이 1명뿐이면 슬롯 고정, 여럿이면 고른 카드의 캐릭터로 슬롯을 정한다 (resolvePendingChoice)
          targetSlot: options.length === 1 ? options[0].slot : undefined,
        },
        true
      );
    }
  }

  // TP01-001 연역: 승리 시 트래시에서 「연역」 이외의 【파수인】 카드 1장을 패에 추가 (의무)
  if (code === 'TP01-001' && didWin) {
    const candidates = player.dropZone.filter(
      (c) =>
        c.kind === 'ACTION' &&
        (c.code || '').split('_')[0] !== 'TP01-001' &&
        c.nameKr !== '연역' &&
        (c.characterExclusive?.includes('파수인'))
    ) as ActionCard[];

    if (candidates.length === 0) {
      newState = addLog(newState, `[연역 TP01-001 효과] 트래시 에리어에 회수할 【파수인】 카드가 없습니다.`, 'ACTION', idx);
    } else if (player.isAi || candidates.length === 1) {
      const scoreShorekeeperRecover = (c: ActionCard): number => {
        const bCode = (c.code || '').split('_')[0];
        const canStillEvolveSk = (['leader', 'leftSupport', 'rightSupport'] as const).some((k) => {
          const ch = player.slots[k];
          return ch && ch.characterName === '파수인' && ch.level < 2 && Boolean(findEvolutionCard(player.characterDeck, ch));
        });
        if (bCode === 'BP01-056' && canStillEvolveSk) return 100;
        if (bCode === 'BP01-057') return 90;
        if (bCode === 'BP01-058') return 80;
        if (bCode === 'BP01-053') return 70;
        if (bCode === 'BP01-056') return 65;
        if (bCode === 'BP01-055') return 60;
        if (bCode === 'BP01-054') return 50;
        return 40;
      };
      const sortedCandidates =
        player.name === 'LEGACY_AI'
          ? candidates
          : [...candidates].sort((a, b) => scoreShorekeeperRecover(b) - scoreShorekeeperRecover(a));
      const target = sortedCandidates[0];
      player.dropZone = player.dropZone.filter((c) => c.id !== target.id);
      addCardsToHand(player, [target]);
      triggeredEffects.push({
        id: `eff-${engineTick()}-tp01-001`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'DRAW',
        title: '트래시 회수',
        description: `판정 승리로 트래시의 [${target.nameKr}]을(를) 패에 추가했습니다!`,
        playerIndex: idx,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[트래시 회수] [연역 TP01-001 효과] 판정 승리로 트래시에서 [${target.nameKr}]을(를) 패에 추가했습니다!`,
        'ACTION',
        idx,
        { cardArt: target.artUrl, cardName: target.nameKr, effectTag: '패 회수' }
      );
    } else {
      newState = queueChoice(
        newState,
        {
          id: `choice-${engineTick()}-tp01-001-recover`,
          playerIndex: idx,
          title: '연역 — 트래시에서 【파수인】 카드 회수',
          sourceCardName: '연역 [TP01-001]',
          sourceCardArt: card.artUrl,
          description: '【판정 승리 효과】 트래시 에리어에서 「연역」 이외의 【파수인】 카드 1장을 골라 패에 추가하세요.',
          revealedCards: candidates,
          minSelect: 1,
          maxSelect: 1,
          onResolveType: 'RECOVER_FROM_DROP',
          sourceZone: 'DROP',
        },
        true
      );
    }
  }

  return newState;
}

export function finishClashJudgment(state: GameState): GameState {
  let p0 = clonePlayer(state.players[0]);
  let p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };
  const activeIdx = newState.activePlayerIndex;

  const c0 = p0.clashCard;
  const c1 = p1.clashCard;
  const origSpeed0 = c0?.speed ?? null;
  const origSpeed1 = c1?.speed ?? null;

  let winnerIndex: 0 | 1 | -1 = -1;
  let reason: ClashResult['reason'] = 'DRAW';
  let winnerColor: CardColor | undefined = undefined;
  let damageDealt = 0;
  let comboGranted = 0;
  let comboBlockedReason: string | undefined = undefined;
  let logText = '';
  // 결과 화면에 보여 줄 판정 스피드 (효과로 바뀐 값). 카드 객체 자체는 바꾸지 않는다 —
  // 바꾸면 그 카드가 트래시를 거쳐 다시 쓰일 때 바뀐 스피드가 남는다.
  let shownSpeed0 = c0?.speed;
  let shownSpeed1 = c1?.speed;

  // 1. 둘 다 카드를 안 낸 경우
  if (!c0 && !c1) {
    reason = 'DRAW';
    winnerIndex = -1;
    logText = '무승부 · 양측 패스';
  }
  // 2. 한쪽만 카드를 낸 경우
  else if (c0 && !c1) {
    winnerIndex = 0;
    reason = 'SOLO_CARD';
    winnerColor = c0.color;
    logText = '판정 승리 · 상대 패스';
  } else if (!c0 && c1) {
    winnerIndex = 1;
    reason = 'SOLO_CARD';
    winnerColor = c1.color;
    logText = '판정 승리 · 상대 패스';
  }
  // 3. 양측 모두 카드를 낸 경우 -> 삼각 상성 및 속도 판정
  else if (c0 && c1) {
    const color0 = c0.color;
    const color1 = c1.color;

    // 상성 판정: RED > GREEN > BLUE > RED
    const beats: Record<CardColor, CardColor> = {
      RED: 'GREEN',
      GREEN: 'BLUE',
      BLUE: 'RED',
    };

    if (beats[color0] === color1) {
      // P0 상성 승리
      winnerIndex = 0;
      reason = 'COLOR_ADVANTAGE';
      winnerColor = color0;
      logText = `상성 승리 · ${color0} > ${color1}`;
    } else if (beats[color1] === color0) {
      // P1 상성 승리
      winnerIndex = 1;
      reason = 'COLOR_ADVANTAGE';
      winnerColor = color1;
      logText = `상성 승리 · ${color1} > ${color0}`;
    } else {
      // 같은 색상!
      if (color0 === 'BLUE') {
        // BLUE vs BLUE는 둘 다 방어이므로 무승부!
        winnerIndex = -1;
        reason = 'DRAW';
        logText = '무승부 · BLUE vs BLUE';
      } else {
        // RED vs RED 또는 GREEN vs GREEN: 속도(Speed) 비교
        let speed0 = c0.speed ?? 0;
        let speed1 = c1.speed ?? 0;

        // BP01-059 그늘이와 구름이 출격: 앙코 리더 시 스피드 10으로 변함
        if (
          c0.code === 'BP01-059' &&
          getAllCardsInSlot(p0.slots.leader).some((c) => c.characterName === '앙코' || c.nameKr.includes('앙코'))
        ) {
          speed0 = 10;
        }
        if (
          c1.code === 'BP01-059' &&
          getAllCardsInSlot(p1.slots.leader).some((c) => c.characterName === '앙코' || c.nameKr.includes('앙코'))
        ) {
          speed1 = 10;
        }

        // TP01-001 연역: 【우세】【배틀】 이 카드의 스피드가 14로 변한다
        if (c0.code === 'TP01-001' && p0.hasDominance) speed0 = 14;
        if (c1.code === 'TP01-001' && p1.hasDominance) speed1 = 14;

        // TP01-003 그늘이와 구름이 출격·공중 공격: 【우세】【배틀】 리더가 「앙코」이고 상대 카드 스피드 11 이상이면 20
        // (상대 스피드는 위에서 반영된 변경값 기준 — 예: 상대 연역이 우세로 14가 된 경우)
        const isAnkoLeader = (p: PlayerState) =>
          getAllCardsInSlot(p.slots.leader).some((c) => c.characterName === '앙코' || c.nameKr.includes('앙코'));
        const tp003Speed0 = c0.code === 'TP01-003' && p0.hasDominance && isAnkoLeader(p0) && speed1 >= 11;
        const tp003Speed1 = c1.code === 'TP01-003' && p1.hasDominance && isAnkoLeader(p1) && speed0 >= 11;
        if (tp003Speed0) speed0 = 20;
        if (tp003Speed1) speed1 = 20;

        // 신규 확장팩(BP02+) 선언형 스피드 변경 훅
        const spdPlugin0 = getCardEffect(c0.code);
        if (spdPlugin0?.calcBattleSpeed) {
          const override0 = spdPlugin0.calcBattleSpeed({
            state: newState,
            player: p0,
            opponent: p1,
            card: c0,
            opponentCard: c1,
            baseSpeed: speed0,
          });
          if (typeof override0 === 'number') speed0 = override0;
        }
        const spdPlugin1 = getCardEffect(c1.code);
        if (spdPlugin1?.calcBattleSpeed) {
          const override1 = spdPlugin1.calcBattleSpeed({
            state: newState,
            player: p1,
            opponent: p0,
            card: c1,
            opponentCard: c0,
            baseSpeed: speed1,
          });
          if (typeof override1 === 'number') speed1 = override1;
        }

        shownSpeed0 = speed0;
        shownSpeed1 = speed1;

        if (speed0 > speed1) {
          winnerIndex = 0;
          reason = 'SPEED_ADVANTAGE';
          winnerColor = color0;
          logText = `판정 승리 [속도] ${speed0} vs ${speed1}`;
        } else if (speed1 > speed0) {
          winnerIndex = 1;
          reason = 'SPEED_ADVANTAGE';
          winnerColor = color1;
          logText = `판정 승리 [속도] ${speed1} vs ${speed0}`;
        } else {
          // 속도까지 같으면 턴 플레이어 승리!
          winnerIndex = activeIdx;
          reason = 'TURN_PLAYER_TIE';
          winnerColor = activeIdx === 0 ? color0 : color1;
          logText = `판정 승리 [속도] ${speed0} = ${speed1} (선공 우선)`;
        }
      }
    }
  }

  // 액션 에리어에 사용한 카드 배치 (공식 룰 604.1.2.1, 505)
  if (c0 && !(p0.actionArea || []).some((c) => c.id === c0.id)) {
    p0.actionArea = [...(p0.actionArea || []), c0];
  }
  if (c1 && !(p1.actionArea || []).some((c) => c.id === c1.id)) {
    p1.actionArea = [...(p1.actionArea || []), c1];
  }

  // 대결 중 발생한 효과 목록 수집 (배틀 스텝 604.1.1 발동 효과 포함)
  const triggeredEffects: TriggeredEffectEvent[] = [...(state.battleStepEffects || [])];

  // 승리 시 효과 처리 및 대미지 적용
  if (winnerIndex !== -1) {
    let winnerPlayer = winnerIndex === 0 ? p0 : p1;
    const loserIndex = (winnerIndex === 0 ? 1 : 0) as 0 | 1;
    const loserPlayer = loserIndex === 0 ? p0 : p1;
    const winCard = winnerIndex === 0 ? c0! : c1!;
    const loserCard = loserIndex === 0 ? c0 : c1;

    const winnerLeaderCards = getAllCardsInSlot(winnerPlayer.slots.leader);

    // 1. 대미지 계산
    let baseDmg = winCard.damage;
    let extraDmg = 0;

    // 0코스트 프리즘/후슈슈 에코 【협주】 시너지 데미지 보너스
    extraDmg += getConcertoSonataBonusDamage(winnerPlayer, winCard);

    // 금희 Lv.1 [BP01-029] 리더 판정: 적색 승리 시 상대에게 데미지 2pt
    if (winnerLeaderCards.some((c) => c.code?.startsWith('BP01-029')) && winCard.color === 'RED') {
      extraDmg += 2;
    }

    // 치샤 Lv.2 [SD01-005]: 자신의 【리더 스킬】을 가진 【치샤】의 카드 데미지 +3 (필드 어디든 유효)
    const hasChixiaSd01005 = hasActiveCharacterSkill(winnerPlayer, (info) =>
      getAllCardsInSlot(info.card).some((c) => c.code?.startsWith('SD01-005'))
    );
    if (hasChixiaSd01005 && winCard.characterExclusive?.includes('치샤') && isLeaderSkillCard(winCard)) {
      extraDmg += 3;
    }

    // 앙코 Lv.0 [BP01-015] 리더: 매 턴 처음 사용한 앙코 기본 공격 데미지 +2
    const hasAnke0 = winnerLeaderCards.some((c) => c.code?.startsWith('BP01-015'));
    if (
      hasAnke0 &&
      winCard.characterExclusive?.includes('앙코') &&
      isNormalAttackCard(winCard) &&
      !winnerPlayer.actionFlags.firstNormalAttackBonusUsed
    ) {
      extraDmg += 2;
      winnerPlayer.actionFlags.firstNormalAttackBonusUsed = true;
    }
    if (loserCard && loserCard.characterExclusive?.includes('앙코') && isNormalAttackCard(loserCard)) {
      loserPlayer.actionFlags.firstNormalAttackBonusUsed = true;
    }

    // 앙코 Lv.2 [BP01-011]: 자신의 【앙코】 적색 카드 데미지 +1 (필드 어디든 유효)
    const hasAnkeBp01011 = hasActiveCharacterSkill(winnerPlayer, (info) =>
      getAllCardsInSlot(info.card).some((c) => c.code?.startsWith('BP01-011'))
    );
    if (hasAnkeBp01011 && winCard.characterExclusive?.includes('앙코') && winCard.color === 'RED') {
      extraDmg += 1;
    }

    // 카멜리아 Lv.2 [BP01-001] 리더: 자신의 【카멜리아】 적색 카드 데미지 +1
    if (
      winnerLeaderCards.some((c) => c.code?.startsWith('BP01-001')) &&
      winCard.characterExclusive?.includes('카멜리아') &&
      winCard.color === 'RED'
    ) {
      extraDmg += 1;
    }

    // 파수인 BP01-055 근원의 추구·강공격: 생명력이 상대보다 많을 경우 데미지 +1
    if (winCard.code === 'BP01-055' && winnerPlayer.hp > loserPlayer.hp) {
      extraDmg += 1;
    }

    // 금희 BP01-074 승천하는 용: 액션 에리어 카드 1장당 데미지 +1
    if (winCard.code === 'BP01-074') {
      extraDmg += winnerPlayer.actionArea?.length || 1;
    }

    if (extraDmg > 0) {
      baseDmg += extraDmg;
      triggeredEffects.push({
        id: `eff-${engineTick()}-dmg-boost`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'DAMAGE',
        title: '공격력 강화 효과',
        description: `판정 효과로 공격 피해가 +${extraDmg} 증가했습니다!`,
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
    }

    // 피격자 데미지 보정 및 피격 플래그 적용 (BP01-001 +1, BP01-002 초회 -1, damageTakenThisTurn)
    const prevLoserHp = loserPlayer.hp;
    damageDealt = applyDamageWithLeaderModifiers(loserPlayer, baseDmg, true);
    if (damageDealt > 0) {
      newState = recordHpChange(
        newState,
        loserIndex,
        'DAMAGE',
        damageDealt,
        prevLoserHp,
        loserPlayer.hp,
        `[${winCard.nameKr}] 대결 패배 판정 피해`,
        winCard.nameKr,
        winCard.artUrl
      );
    }

    // 1코스트 보스 에코 5종 (BP01-035, BP01-037, BP01-039, BP01-041, BP01-043) 【우세】 데미지 적중 효과
    const bossEchoResult = applyBossEchoHitEffects(newState, winnerIndex, winnerPlayer, loserPlayer, winCard, damageDealt);
    newState = bossEchoResult.newState;
    if (bossEchoResult.triggeredEffects.length > 0) {
      triggeredEffects.push(...bossEchoResult.triggeredEffects);
    }

    // 2. 카드/리더 승리 특수 효과 발동
    // 금희 Lv.2 [BP01-028] 리더 판정: 자신의 턴에 승리했을 경우 덱 위 5장 공개, 모든 금희 카드 패 추가
    if (winnerIndex === activeIdx && winnerLeaderCards.some((c) => c.code?.startsWith('BP01-028'))) {
      const top5 = winnerPlayer.actionDeck.splice(0, Math.min(5, winnerPlayer.actionDeck.length));
      top5.forEach((c) => {
        c.isRevealed = true;
      });
      const jinhsiCards = top5.filter((c) => c.characterExclusive?.includes('금희') || c.nameKr.includes('금희'));
      const others = top5.filter((c) => !jinhsiCards.includes(c));
      addCardsToHand(winnerPlayer, jinhsiCards);
      addCardsToDropZone(winnerPlayer, others);
      if (top5.length > 0) {
        ([0, 1] as const).forEach((idx) => {
          if (!newState.players[idx].isAi) {
            const jinhsiRevealChoice: PendingChoice = {
              id: `choice-${engineTick()}-jinhsi-top5-reveal-${idx}`,
              playerIndex: idx,
              title: idx === winnerIndex
                ? '📢 [양측 공개] 금희 Lv.2 판정 효과 (덱 위 5장 공개)'
                : '📢 [상대 카드 공개] 금희 Lv.2 판정 효과 (덱 위 5장 공개)',
              sourceCardName: '금희 Lv.2 [BP01-028]',
              sourceCardArt: winnerPlayer.slots.leader.artUrl,
              description: `${winnerPlayer.name}이(가) [금희 Lv.2] 판정 효과로 덱 위 ${top5.length}장을 공개했습니다!\n• 【금희】 카드(${jinhsiCards.length}장): ${jinhsiCards.map((c) => `[${c.nameKr}]`).join(', ') || '없음'} ➔ 손패 추가\n• 나머지 카드(${others.length}장): ${others.map((c) => `[${c.nameKr}]`).join(', ') || '없음'} ➔ 트래시 이동`,
              revealedCards: top5,
              minSelect: 0,
              maxSelect: 0,
              onResolveType: 'VIEW_ONLY',
              sourceZone: 'DECK',
            };
            newState = queueChoice(newState, jinhsiRevealChoice, true);
          }
        });
      }
      newState = addLog(
        newState,
        `[카드 공개] [금희 Lv.2 판정 효과] 덱 위 5장을 공개하여 [효과 드로우] 금희 카드 ${jinhsiCards.length}장(${jinhsiCards.map((c) => `[${c.nameKr}]`).join(', ')})을 패에 추가하고, [트래시 이동] ${others.length}장(${others.map((c) => `[${c.nameKr}]`).join(', ')})을 트래시로 보냈습니다.`,
        'ACTION',
        winnerIndex
      );
    }

    // 방랑자(여) Lv.2 [BP01-016] 리더 판정: 녹색 카드가 청색 카드에 승리 시 패 8장까지 드로우
    if (
      winnerLeaderCards.some((c) => c.code?.startsWith('BP01-016')) &&
      winCard.color === 'GREEN' &&
      loserCard?.color === 'BLUE'
    ) {
      const needed = Math.max(0, 8 - winnerPlayer.hand.length);
      if (needed > 0) {
        const drawnList: ActionCard[] = [];
        for (let i = 0; i < needed; i++) {
          const d = drawSingleCardFromDeck(winnerPlayer);
          if (d) drawnList.push(d);
        }
        addCardsToHand(winnerPlayer, drawnList);
        newState = addLog(
          newState,
          `[방랑자(여) Lv.2 판정 효과] [효과 드로우] 녹색 카드로 청색 카드에 승리하여 패가 8장이 될 때까지 드로우했습니다! (${drawnList.map((c) => `[${c.nameKr}]`).join(', ')})`,
          'ACTION',
          winnerIndex
        );
      }
    }

    // BP01-005 카멜리아 리더 승리: 트래시에서 일반 공격 1장 패에 추가 가능
    if (winnerLeaderCards.some((c) => c.code?.startsWith('BP01-005') || (c.level === 0 && (c.characterName === '카멜리아' || c.nameKr.includes('카멜리아'))))) {
      const normalAttacks = winnerPlayer.dropZone.filter(isNormalAttackCard) as ActionCard[];
      if (normalAttacks.length > 0) {
        if (winnerPlayer.isAi) {
          let reclaimed = normalAttacks[0];
          if (winnerPlayer.name !== 'LEGACY_AI' && normalAttacks.length > 1) {
            const hasBp050 =
              winnerPlayer.dropZone.some((dc) => (dc.code || '').split('_')[0] === 'BP01-050') ||
              winnerPlayer.hand.some((hc) => (hc.code || '').split('_')[0] === 'BP01-050');
            const scoreNormal = (c: ActionCard): number => {
              const bCode = (c.code || '').split('_')[0];
              if (bCode === 'TP01-002') return hasBp050 ? 110 : 55;
              if (bCode === 'BP01-045') return 90;
              if (bCode === 'BP01-059') return 85;
              if (bCode === 'TP01-003') return winnerPlayer.hasDominance ? 75 : 50;
              return (c.damage || 0) * 15 + (c.pursuitCount || 0) * 12 + (c.speed || 0);
            };
            reclaimed = [...normalAttacks].sort((a, b) => scoreNormal(b) - scoreNormal(a))[0];
          }
          winnerPlayer.dropZone = winnerPlayer.dropZone.filter((c) => c.id !== reclaimed.id);
          addCardsToHand(winnerPlayer, [reclaimed]);
          newState = addLog(
            newState,
            `[카멜리아 BP01-005 리더 효과] [트래시 회수] 판정 승리로 트래시에서 [${reclaimed.nameKr}]을(를) 패에 회수했습니다!`,
            'ACTION',
            winnerIndex,
            { cardArt: reclaimed.artUrl, cardName: reclaimed.nameKr, effectTag: '트래시 회수' }
          );
        } else {
          const camChoice: PendingChoice = {
            id: `choice-${engineTick()}-${engineTag()}`,
            playerIndex: winnerIndex,
            title: '카멜리아 판정 효과 (트래시 회수)',
            sourceCardName: '카멜리아 [BP01-005]',
            sourceCardArt: winnerPlayer.slots.leader.artUrl,
            description: '판정 승리 효과로 트래시 에리어의 <일반 공격> 카드 1장을 패에 추가할 수 있습니다.',
            revealedCards: normalAttacks,
            sourceZone: 'DROP',
            minSelect: 0,
            maxSelect: 1,
            onResolveType: 'RECOVER_FROM_DROP',
          };
          newState = queueChoice(newState, camChoice, true);
        }
      } else {
        newState = addLog(
          newState,
          `[카멜리아 BP01-005 리더 효과] 판정 승리했으나 트래시 에리어에 회수 가능한 <일반 공격> 카드가 없습니다.`,
          'ACTION',
          winnerIndex
        );
      }
    }

    // BP01-010 파수인 리더 승리: 녹색 카드로 승리 시 HP 1pt 회복 (진화 시 하위 카드 스킬 계승 포함, 공식 Q&A Q7: 생명력에는 상한이 없음)
    const hasShorekeeper0Leader = winnerLeaderCards.some(
      (c) =>
        c.code?.startsWith('BP01-010') ||
        (c.level === 0 && (c.characterName === '파수인' || c.nameKr.includes('파수인')))
    );
    if (
      hasShorekeeper0Leader &&
      winCard.color === 'GREEN'
    ) {
      const prevHp = winnerPlayer.hp;
      winnerPlayer.hp = winnerPlayer.hp + 1;
      const actualHealed = winnerPlayer.hp - prevHp;
      if (actualHealed > 0) {
        newState = recordHpChange(
          newState,
          winnerIndex,
          'HEAL',
          actualHealed,
          prevHp,
          winnerPlayer.hp,
          '[파수인 BP01-010] 녹색 카드 판정 승리 리더 효과 회복',
          '파수인 [BP01-010]',
          winnerPlayer.slots.leader.artUrl
        );
      }
      triggeredEffects.push({
        id: `eff-${engineTick()}-leader-heal`,
        sourceCardName: '파수인 [BP01-010]',
        sourceCardArt: winnerPlayer.slots.leader.artUrl,
        effectType: 'HEAL',
        title: '생명력 회복 (리더 효과)',
        description: '녹색 카드 판정 승리로 생명력(HP)을 1 회복했습니다.',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[파수인 BP01-010 리더 효과] 녹색 카드 판정 승리로 HP +1을 회복했습니다! (현재 HP: ${winnerPlayer.hp}/${winnerPlayer.maxHp})`,
        'HEAL',
        winnerIndex,
        { cardArt: winnerPlayer.slots.leader.artUrl, cardName: '파수인 [BP01-010]', amount: 1, effectTag: '리더 회복' }
      );
      if (!winnerPlayer.isAi) {
        const healNotice: PendingChoice = {
          id: `choice-${engineTick()}-sh-leader-heal`,
          playerIndex: winnerIndex,
          title: '파수인 [BP01-010] 리더 효과 발동',
          sourceCardName: '파수인 [BP01-010]',
          sourceCardArt: winnerPlayer.slots.leader.artUrl,
          description: `【리더 스킬 판정 승리】 녹색 카드로 승리하여 생명력(HP)을 +1 회복했습니다! (현재 HP: ${winnerPlayer.hp}/${winnerPlayer.maxHp})`,
          revealedCards: [],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
        };
        newState = queueChoice(newState, healNotice, true);
      }
      newState = triggerShorekeeperHealPassive(newState, winnerIndex, winnerPlayer, true);
      // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
      Object.assign(winnerPlayer, newState.players[winnerIndex]);
    }

    // 혼돈의 이론 [BP01-056] 승리 효과: 파수인 레벨업!
    if (winCard.code === 'BP01-056') {
      const shSlotKey = (['leader', 'leftSupport', 'rightSupport'] as const).find(
        (k) => winnerPlayer.slots[k]?.characterName === '파수인'
      );
      if (shSlotKey && winnerPlayer.slots[shSlotKey]) {
        const currentSh = winnerPlayer.slots[shSlotKey]!;
        const upgradableShs = findAllUpgradableCards(winnerPlayer.characterDeck, currentSh);
        if (upgradableShs.length > 0) {
          if (winnerPlayer.isAi) {
            const nextSh = findEvolutionCard(winnerPlayer.characterDeck, currentSh) || upgradableShs[0];
            winnerPlayer.characterDeck = winnerPlayer.characterDeck.filter((c) => c.id !== nextSh.id);
            const prevUnderlying = currentSh.underlyingCards || [];
            winnerPlayer.slots[shSlotKey] = {
              ...nextSh,
              underlyingCards: [...prevUnderlying, currentSh],
            };
            emitUpgradeFx({
              id: `upgrade-${engineTick()}-${engineTag()}`,
              playerIndex: winnerIndex,
              playerName: winnerPlayer.name,
              character: { ...nextSh },
              previousLevel: currentSh.level as 0 | 1,
              newLevel: nextSh.level as 1 | 2,
              slotName: shSlotKey,
            });
            newState = addLog(
              newState,
              `[혼돈의 이론 BP01-056 효과] [파수인]이 [${nextSh.nameKr}](Lv.${nextSh.level})(으)로 각성 레벨업했습니다!`,
              'ACTION',
              winnerIndex,
              { cardArt: nextSh.artUrl, cardName: nextSh.nameKr, effectTag: '판정 레벨업' }
            );
            newState.players[winnerIndex] = winnerPlayer;
            newState = applyCharacterEvolutionSkills(newState, winnerIndex, shSlotKey, nextSh, currentSh, true);
            winnerPlayer = { ...newState.players[winnerIndex] };
            if (winnerIndex === 0) p0 = winnerPlayer;
            else p1 = winnerPlayer;
          } else {
            const upgradeChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex: winnerIndex,
              title: '혼돈의 이론 — 파수인 레벨업 대상 선택',
              sourceCardName: '혼돈의 이론 [BP01-056]',
              sourceCardArt: winCard.artUrl,
              description: `캐릭터 덱에서 [파수인](현재 Lv.${currentSh.level}) 위에 겹쳐 레벨업할 카드를 직접 선택하세요.`,
              revealedCards: upgradableShs,
              minSelect: 1,
              maxSelect: 1,
              onResolveType: 'SELECT_EFFECT_UPGRADE',
              targetSlot: shSlotKey,
            };
            newState = queueChoice(newState, upgradeChoice, true);
          }
        } else {
          newState = addLog(
            newState,
            `[혼돈의 이론 BP01-056 효과] 캐릭터 덱에 [파수인](현재 Lv.${currentSh.level})에 겹칠 수 있는 진화 카드가 없어 레벨업이 불발되었습니다. (공식 룰: 레벨업 대상은 동일 레벨 또는 +1 레벨의 동명 캐릭터만 가능)`,
            'ACTION',
            winnerIndex
          );
        }
      }
    }

    // 매서운 가시 [BP01-076] 승리 효과: 산화 레벨업!
    if (winCard.code === 'BP01-076' && winnerPlayer.slots.leader.characterName === '산화') {
      const currentSanhua = winnerPlayer.slots.leader;
      const upgradableSanhuas = findAllUpgradableCards(winnerPlayer.characterDeck, currentSanhua);
      if (upgradableSanhuas.length > 0) {
        if (winnerPlayer.isAi) {
          const nextSanhua = findEvolutionCard(winnerPlayer.characterDeck, currentSanhua) || upgradableSanhuas[0];
          winnerPlayer.characterDeck = winnerPlayer.characterDeck.filter((c) => c.id !== nextSanhua.id);
          const prevUnderlying = currentSanhua.underlyingCards || [];
          winnerPlayer.slots.leader = {
            ...nextSanhua,
            underlyingCards: [...prevUnderlying, currentSanhua],
          };
          emitUpgradeFx({
            id: `upgrade-${engineTick()}-${engineTag()}`,
            playerIndex: winnerIndex,
            playerName: winnerPlayer.name,
            character: { ...nextSanhua },
            previousLevel: currentSanhua.level as 0 | 1,
            newLevel: nextSanhua.level as 1 | 2,
            slotName: 'leader',
          });
          newState = addLog(
            newState,
            `[매서운 가시 BP01-076 효과] [산화]가 [${nextSanhua.nameKr}](Lv.${nextSanhua.level})(으)로 각성 레벨업했습니다!`,
            'ACTION',
            winnerIndex,
            { cardArt: nextSanhua.artUrl, cardName: nextSanhua.nameKr, effectTag: '판정 레벨업' }
          );
          newState.players[winnerIndex] = winnerPlayer;
          newState = applyCharacterEvolutionSkills(newState, winnerIndex, 'leader', nextSanhua, currentSanhua, true);
          winnerPlayer = { ...newState.players[winnerIndex] };
          if (winnerIndex === 0) p0 = winnerPlayer;
          else p1 = winnerPlayer;
        } else {
          const upgradeChoice: PendingChoice = {
            id: `choice-${engineTick()}-${engineTag()}`,
            playerIndex: winnerIndex,
            title: '매서운 가시 — 산화 레벨업 대상 선택',
            sourceCardName: '매서운 가시 [BP01-076]',
            sourceCardArt: winCard.artUrl,
            description: `캐릭터 덱에서 [산화](현재 Lv.${currentSanhua.level}) 위에 겹쳐 레벨업할 카드를 직접 선택하세요.`,
            revealedCards: upgradableSanhuas,
            minSelect: 1,
            maxSelect: 1,
            onResolveType: 'SELECT_EFFECT_UPGRADE',
            targetSlot: 'leader',
          };
          newState = queueChoice(newState, upgradeChoice, true);
        }
      } else {
        newState = addLog(
          newState,
          `[매서운 가시 BP01-076 효과] 캐릭터 덱에 [산화](현재 Lv.${currentSanhua.level})에 겹칠 수 있는 진화 카드가 없어 레벨업이 불발되었습니다. (공식 룰: 레벨업 대상은 동일 레벨 또는 +1 레벨의 동명 캐릭터만 가능)`,
          'ACTION',
          winnerIndex
        );
      }
    }

    // 바람의 영역 [BP01-070] 승리 효과: 트래시에서 청색(방어) 카드 1장 패로 회수
    if (winCard.code === 'BP01-070') {
      const blueIdx = winnerPlayer.dropZone.findIndex((c) => c.kind === 'ACTION' && (c as ActionCard).color === 'BLUE');
      if (blueIdx !== -1) {
        const [blueCard] = winnerPlayer.dropZone.splice(blueIdx, 1);
        addCardsToHand(winnerPlayer, [blueCard as ActionCard]);
        triggeredEffects.push({
          id: `eff-${engineTick()}-bp01-070`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          effectType: 'DRAW',
          title: '트래시 청색 카드 회수',
          description: `트래시 에리어에서 청색 카드 [${blueCard.nameKr}]을(를) 패에 회수했습니다.`,
          playerIndex: winnerIndex,
          timestamp: logTimestamp(),
        });
        newState = addLog(
          newState,
          `[트래시 회수] [바람의 영역 BP01-070 효과] 트래시 에리어에서 청색 카드 [${blueCard.nameKr}]을(를) 패에 회수했습니다!`,
          'ACTION',
          winnerIndex,
          { cardArt: blueCard.artUrl, cardName: blueCard.nameKr, effectTag: '트래시 회수' }
        );
      }
    }

    // 만년적설 [SD02-015] 승리 효과: 덱 위 2장 협주 에리어에 배치
    if (winCard.code === 'SD02-015') {
      const chargedList: ActionCard[] = [];
      for (let i = 0; i < 2; i++) {
        const c = drawSingleCardFromDeck(winnerPlayer);
        if (c) chargedList.push(c);
      }
      if (chargedList.length > 0) {
        addCardsToConcertoZone(winnerPlayer, chargedList);
        triggeredEffects.push({
          id: `eff-${engineTick()}-sd02-015`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          effectType: 'CHARGE',
          title: `협주 에리어 +${chargedList.length}장 배치`,
          description: `판정 승리로 덱 위 카드 ${chargedList.length}장을 협주 에리어에 배치했습니다!`,
          playerIndex: winnerIndex,
          timestamp: logTimestamp(),
        });
        newState = addLog(
          newState,
          `[협주 충전] [만년적설 SD02-015 효과] 판정 승리로 덱에서 ${chargedList.map((c) => `[${c.nameKr}]`).join(', ')}을(를) 협주 에리어에 충전했습니다! (현재 협주: ${winnerPlayer.concertoZone.length}/10)`,
          'ACTION',
          winnerIndex,
          { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '협주 2장 충전' }
        );
        if (!winnerPlayer.isAi) {
          const concertoNotice: PendingChoice = {
            id: `choice-${engineTick()}-sd02-015-concerto`,
            playerIndex: winnerIndex,
            title: '만년적설 — 협주 에리어 배치 확인',
            sourceCardName: '만년적설 [SD02-015]',
            sourceCardArt: winCard.artUrl,
            description: `【판정 승리 효과】 덱 위의 ${chargedList.map((c) => `[${c.nameKr}]`).join(', ')} 카드가 협주 에리어에 배치되었습니다! (현재 협주 에리어: ${winnerPlayer.concertoZone.length}/10)`,
            revealedCards: chargedList,
            minSelect: 0,
            maxSelect: 0,
            onResolveType: 'VIEW_ONLY',
            sourceZone: 'DECK',
          };
          newState = queueChoice(newState, concertoNotice, true);
        }
      }
    }

    // 창공의 무지개 [BP01-073] 승리 효과: 덱에서 [용을 타고 하늘로 향해] 서치 후 셔플
    if (winCard.code === 'BP01-073') {
      const targetIdx = winnerPlayer.actionDeck.findIndex(
        (c) => c.code === 'SD02-010' || c.nameKr.includes('용을 타고 하늘로 향해')
      );
      if (targetIdx !== -1) {
        const [card] = winnerPlayer.actionDeck.splice(targetIdx, 1);
        card.isRevealed = true;
        winnerPlayer.actionDeck = shuffleActionDeck(winnerPlayer.actionDeck);
        triggeredEffects.push({
          id: `eff-${engineTick()}-rainbow`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          effectType: 'DRAW',
          title: '용을 타고 하늘로 향해 서치',
          description: '덱에서 [용을 타고 하늘로 향해]를 찾아 패에 추가하고 덱을 셔플합니다.',
          playerIndex: winnerIndex,
          timestamp: logTimestamp(),
        });
        if (winnerPlayer.isAi) {
          addCardsToHand(winnerPlayer, [card]);
          if (!newState.players[0].isAi) {
            const oppRainbowReveal: PendingChoice = {
              id: `choice-${engineTick()}-opp-rainbow-reveal`,
              playerIndex: 0,
              title: '📢 [상대 카드 공개] 창공의 무지개 서치 효과',
              sourceCardName: winCard.nameKr,
              sourceCardArt: winCard.artUrl,
              description: `${winnerPlayer.name}이(가) [${winCard.nameKr}] 승리 효과로 덱에서 [${card.nameKr}]을(를) 공개하고 손패에 추가했습니다.`,
              revealedCards: [card],
              minSelect: 0,
              maxSelect: 0,
              onResolveType: 'VIEW_ONLY',
              sourceZone: 'DECK',
              isPublicReveal: true,
            };
            newState = queueChoice(newState, oppRainbowReveal, true);
          }
          newState = addLog(
            newState,
            `[카드 공개] [창공의 무지개 BP01-073 효과] 덱에서 [${card.nameKr}]을(를) 공개하여 패에 추가하고 덱을 셔플했습니다!`,
            'ACTION',
            winnerIndex,
            { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '덱 서치 공개' }
          );
        } else {
          const searchChoice: PendingChoice = {
            id: `choice-${engineTick()}-rainbow-search`,
            playerIndex: winnerIndex,
            title: '창공의 무지개 — 서치 카드 공개 및 패 추가',
            sourceCardName: winCard.nameKr,
            sourceCardArt: winCard.artUrl,
            description: `[양측 공개] [${winCard.nameKr}] 승리 효과로 덱에서 [${card.nameKr}]을(를) 찾아 상대에게 공개한 뒤 패에 추가합니다.`,
            revealedCards: [card],
            minSelect: 1,
            maxSelect: 1,
            onResolveType: 'ADD_TO_HAND',
            sourceZone: 'DECK',
            isPublicReveal: true,
          };
          newState = queueChoice(newState, searchChoice, true);
        }
      }
    }

    // 결말의 순환 [BP01-057] 배틀 효과: 이번 턴에 다음 사용한 2장의 <변주 스킬>은 『【콤보】카드 1장을 뽑는다.』 획득
    if (winCard.code === 'BP01-057') {
      winnerPlayer.introSkillBonusDrawCount = 2;
      triggeredEffects.push({
        id: `eff-${engineTick()}-bp01-057`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'BUFF',
        title: '변주 스킬 드로우 부여',
        description: '이번 턴에 다음 사용할 2장의 <변주 스킬>에 【콤보】카드 1장 드로우 효과가 부여되었습니다!',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[결말의 순환 BP01-057 효과] 이번 턴에 다음 사용할 2장의 <변주 스킬>에 드로우 효과가 부여되었습니다!`,
        'ACTION',
        winnerIndex,
        { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '변주 드로우 부여' }
      );
    }

    // G. 드로우 효과 카드 (SD02-010: 3장, BP01-058/WW-AC-G04: 2장, 기타 1장)
    let drawN = 0;
    if (winCard.code === 'SD02-010') {
      drawN = 3;
    } else if (winCard.code === 'BP01-058' || winCard.code === 'WW-AC-G04') {
      drawN = 2;
    } else if (
      winCard.code === 'BP01-051' ||
      winCard.code === 'BP01-047' ||
      winCard.code === 'BP01-066' ||
      winCard.code === 'BP01-068' ||
      winCard.code === 'BP01-075' ||
      winCard.code === 'SD01-015' ||
      winCard.code === 'SD01-020' ||
      winCard.code === 'SD01-021' ||
      winCard.code === 'SD02-020' ||
      winCard.code === 'SD02-021' ||
      winCard.effectType === 'DRAW'
    ) {
      drawN = 1;
    }
    // BP01-060: 데미지를 입힐 시 리더가 앙코면 1장 드로우
    if (winCard.code === 'BP01-060' && slotHasCharacterSkill(winnerPlayer.slots.leader, '앙코') && damageDealt > 0) {
      drawN += 1;
    }

    if (drawN > 0) {
      const drawnCards: ActionCard[] = [];
      for (let i = 0; i < drawN; i++) {
        const card = drawSingleCardFromDeck(winnerPlayer);
        if (card) drawnCards.push(card);
      }
      if (drawnCards.length > 0) {
        addCardsToHand(winnerPlayer, drawnCards);
        triggeredEffects.push({
          id: `eff-${engineTick()}-draw`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          effectType: 'DRAW',
          title: `카드 드로우 +${drawnCards.length}장`,
          description: `덱에서 카드 ${drawnCards.length}장을 뽑아 패에 추가합니다.`,
          playerIndex: winnerIndex,
          timestamp: logTimestamp(),
        });
        if (winnerPlayer.isAi) {
          newState = addLog(
            newState,
            `[효과 드로우] [${winCard.nameKr}]의 효과로 카드 ${drawnCards.length}장(${drawnCards.map((c) => `[${c.nameKr}]`).join(', ')})을 뽑아 패에 보충했습니다.`,
            'ACTION',
            winnerIndex,
            {
              cardArt: winCard.artUrl,
              cardName: winCard.nameKr,
              effectTag: '카드 드로우',
            }
          );
        } else {
          // 플레이어: 미리 팝업으로 카드를 보여주지 않고, 3D 드로우 화면을 먼저 띄운 뒤 드로우 모션에서 짠! 공개
          const effectDrawObj: EffectDrawAnimation = {
            id: `eff-draw-${engineTick()}`,
            playerIndex: winnerIndex,
            cards: drawnCards,
            sourceCardName: winCard.nameKr,
            sourceCardArt: winCard.artUrl,
            nextPendingChoice: null,
          };
          newState = queueEffectDraw(newState, effectDrawObj);
          newState = addLog(
            newState,
            `[효과 드로우] [${winCard.nameKr}]의 효과로 카드 ${drawnCards.length}장을 드로우합니다!`,
            'ACTION',
            winnerIndex,
            {
              cardArt: winCard.artUrl,
              cardName: winCard.nameKr,
              effectTag: '카드 드로우',
            }
          );
        }
      }
    }

    // 스캔 [SD01-020 / SD02-020]: 1장 드로우 후 상대의 패 확인
    if (winCard.code === 'SD01-020' || winCard.code === 'SD02-020') {
      const loserIndex = (winnerIndex === 0 ? 1 : 0) as 0 | 1;
      const loserPlayer = loserIndex === 0 ? p0 : p1;
      triggeredEffects.push({
        id: `eff-${engineTick()}-scan`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'BUFF',
        title: '상대의 패 확인 [스캔]',
        description: `상대방(${loserPlayer.name})의 패(${loserPlayer.hand.length}장)를 모두 확인합니다.`,
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      if (!winnerPlayer.isAi) {
        const scanChoice: PendingChoice = {
          id: `choice-${engineTick()}-scan`,
          playerIndex: winnerIndex,
          title: `${winCard.nameKr} [상대의 패 확인]`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          description: `[${winCard.nameKr}] 효과로 상대방(${loserPlayer.name})의 패(${loserPlayer.hand.length}장)를 모두 확인합니다.`,
          revealedCards: [...loserPlayer.hand],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
        };
        newState = queueChoice(newState, scanChoice, true);
      } else {
        newState = addLog(
          newState,
          `[${winCard.nameKr} 효과] ${winnerPlayer.name}이(가) ${loserPlayer.name}의 패(${loserPlayer.hand.length}장)를 확인했습니다.`,
          'ACTION',
          winnerIndex,
          { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '상대 패 확인' }
        );
      }
    }

    // 소리의 변화·회피 [SD01-018 / SD02-018]: 승리 시 1장 드로우 후 패 1장 버리기
    if (winCard.code === 'SD01-018' || winCard.code === 'SD02-018') {
      const drawn = drawSingleCardFromDeck(winnerPlayer);
      if (drawn) {
        triggeredEffects.push({
          id: `eff-${engineTick()}-sd018-draw-discard`,
          sourceCardName: winCard.nameKr,
          sourceCardArt: winCard.artUrl,
          effectType: 'DRAW',
          title: '1장 드로우 후 패 1장 버리기',
          description: '판정 승리로 카드 1장을 뽑고, 자신의 패 1장을 트래시 에리어로 버립니다.',
          playerIndex: winnerIndex,
          timestamp: logTimestamp(),
        });
      }
      if (winnerPlayer.isAi) {
        if (drawn) addCardsToHand(winnerPlayer, [drawn]);
        let discardedCard: ActionCard | undefined;
        if (winnerPlayer.hand.length > 0) {
          let discardIdx = 0;
          let minVal = 999;
          winnerPlayer.hand.forEach((c, idx) => {
            const usable = canPlayerUseActionCard(winnerPlayer.slots, c).canUse;
            const val = (usable ? 10 : 0) + (c.damage || 0) + (c.pursuitCount || 0) * 2;
            if (val < minVal) {
              minVal = val;
              discardIdx = idx;
            }
          });
          const [discarded] = winnerPlayer.hand.splice(discardIdx, 1);
          if (discarded) {
            discardedCard = discarded;
            addCardsToDropZone(winnerPlayer, [discarded]);
          }
        }
        newState = addLog(
          newState,
          `[${winCard.nameKr} 효과] [효과 드로우] [${drawn?.nameKr || '카드'}]을(를) 뽑고, [트래시 이동] [${discardedCard?.nameKr || '카드'}]을(를) 트래시로 버렸습니다.`,
          'ACTION',
          winnerIndex,
          { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '드로우&디스카드' }
        );
      } else {
        if (drawn) {
          // 플레이어: 미리 카드를 까발리지 않고 3D 드로우 화면을 먼저 띄운 뒤, 손패 안착 후 버릴 카드 선택 모달 오픈!
          addCardsToHand(winnerPlayer, [drawn]);
          const discardChoice: PendingChoice = {
            id: `choice-${engineTick()}-sd018-discard`,
            playerIndex: winnerIndex,
            title: `${winCard.nameKr} — 버릴 카드 선택`,
            sourceCardName: winCard.nameKr,
            sourceCardArt: drawn.artUrl,
            description: `방금 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다!\n승리 효과 규칙(1장 드로우 후 패 1장 버리기)에 따라 트래시 에리어로 보낼 패 1장을 골라주세요.`,
            revealedCards: [...winnerPlayer.hand],
            minSelect: 1,
            maxSelect: 1,
            onResolveType: 'DISCARD_FROM_HAND',
            sourceZone: 'HAND',
          };
          const effectDrawObj: EffectDrawAnimation = {
            id: `eff-draw-${engineTick()}`,
            playerIndex: winnerIndex,
            cards: [drawn],
            sourceCardName: winCard.nameKr,
            sourceCardArt: drawn.artUrl,
            nextPendingChoice: discardChoice,
          };
          newState = queueEffectDraw(newState, effectDrawObj);
        }
      }
    }

    // H. 회복 효과 카드 (SD01-023: 5pt, BP01-053/057: 1pt, 기본 HEAL: 2~3pt)
    let healAmount = 0;
    if (winCard.code === 'SD01-023') {
      healAmount = 5;
    } else if (winCard.code === 'BP01-053' || winCard.code === 'BP01-057') {
      healAmount = 1;
    } else if (winCard.effectType === 'HEAL') {
      healAmount = winCard.code === 'WW-AC-B04' ? 3 : 2;
    }

    if (healAmount > 0) {
      const prevHp = winnerPlayer.hp;
      // 공식 Q&A Q7: 플레이어의 생명력에는 상한이 없으므로 20을 초과하여 회복 가능
      winnerPlayer.hp = winnerPlayer.hp + healAmount;
      const actualHealed = winnerPlayer.hp - prevHp;
      if (actualHealed > 0) {
        newState = recordHpChange(
          newState,
          winnerIndex,
          'HEAL',
          actualHealed,
          prevHp,
          winnerPlayer.hp,
          `[${winCard.nameKr}] 승리 효과 회복`,
          winCard.nameKr,
          winCard.artUrl
        );
      }
      triggeredEffects.push({
        id: `eff-${engineTick()}-heal`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'HEAL',
        title: '생명력 회복 효과',
        description: `생명력(HP)을 ${healAmount} 회복했습니다.`,
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[생명력 회복 발동!] [${winCard.nameKr}]의 효과로 생명력을 +${healAmount} 회복했습니다! (현재 HP: ${winnerPlayer.hp}/${winnerPlayer.maxHp})`,
        'HEAL',
        winnerIndex,
        {
          cardArt: winCard.artUrl,
          cardName: winCard.nameKr,
          amount: healAmount,
          effectTag: 'HP 회복',
        }
      );
      newState = triggerShorekeeperHealPassive(newState, winnerIndex, winnerPlayer, true);
      // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
      Object.assign(winnerPlayer, newState.players[winnerIndex]);
    }

    // I. CHARGE 기본 효과
    if (winCard.effectType === 'CHARGE') {
      const c1 = drawSingleCardFromDeck(winnerPlayer);
      if (c1) addCardsToConcertoZone(winnerPlayer, [c1]);
      const c2 = drawSingleCardFromDeck(winnerPlayer);
      if (c2) addCardsToHand(winnerPlayer, [c2]);
      triggeredEffects.push({
        id: `eff-${engineTick()}-charge`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'CHARGE',
        title: '협주 급속 충전',
        description: '협주 에너지를 1장 충전하고 카드 1장을 드로우했습니다.',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[협주 급속 충전!] [${winCard.nameKr}]의 효과로 [협주 충전] [${c1 ? c1.nameKr : '카드'}]을(를) 협주 에리어에 충전(현재 협주: ${winnerPlayer.concertoZone.length}/10)하고 [효과 드로우] [${c2 ? c2.nameKr : '카드'}]을(를) 드로우했습니다.`,
        'ACTION',
        winnerIndex,
        {
          cardArt: winCard.artUrl,
          cardName: winCard.nameKr,
          effectTag: '협주 충전',
        }
      );
    }

    // 4. 연격권(Combo Count) 및 무제한 여부 계산 (공식 룰 604.1.2.7)
    // 604.1.2.7: 배틀에서 적색 카드로 승리한 경우, 이번 턴에서 콤보 횟수 제한이 없음!
    if (winCard.color === 'RED') {
      comboGranted = 99;
      winnerPlayer.comboUnlimited = true;
      triggeredEffects.push({
        id: `eff-${engineTick()}-red-combo`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'COMBO',
        title: '적색 승리 [연격 무제한]',
        description: '적색 카드로 승리하여 이번 턴 연속 연격 공격이 무제한으로 가능합니다!',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
    } else {
      comboGranted = 0;
      winnerPlayer.comboUnlimited = false;
    }

    // 카드 자체 [추격 X] 및 캐릭터 추격 효과 가산 (winCard.pursuitCount 중복 가산 방지)
    let officialPursuit = winCard.pursuitCount ?? 0;
    if (officialPursuit === 0) {
      if (winCard.code === 'SD02-010' || winCard.code === 'BP01-057') officialPursuit = 8;
      else if (
        winCard.code === 'SD01-013' ||
        winCard.code === 'SD01-021' ||
        winCard.code === 'SD02-013' ||
        winCard.code === 'SD02-021'
      ) {
        officialPursuit = 2;
      } else if (winCard.code === 'BP01-069' || winCard.code === 'SD01-015') {
        officialPursuit = 1;
      }
    }

    // 방랑자(남) Lv.2 [BP01-019] 리더 판정: 자신이 녹색 카드로 승리했을 경우 【추격 3】
    if (winnerLeaderCards.some((c) => c.code?.startsWith('BP01-019')) && winCard.color === 'GREEN') {
      officialPursuit += 3;
    }
    // 산화 Lv.2 [BP01-031] 리더 판정: 자신이 청색 카드로 승리했을 경우 【추격 3】 및 리더 교체 가능
    const isSanhuaLv2Leader = winnerLeaderCards.some((c) => c.code?.startsWith('BP01-031'));
    if (isSanhuaLv2Leader && winCard.color === 'BLUE') {
      officialPursuit += 3;
    }

    // BP01-077 얼음 파편 판정: 자신이 승리하고 협주 에리어에 [산화]가 있을 경우 리더 교체 가능
    const isIceShardWin = winCard.code === 'BP01-077';
    const hasSanhuaInConcerto = winnerPlayer.concertoZone.some(
      (c) => c.characterExclusive?.includes('산화') || (c as any).characterName === '산화' || c.nameKr?.includes('산화')
    );

    const canSanhuaSwitchLeader =
      !winnerPlayer.actionFlags.leaderSwapLockedThisTurn &&
      ((isSanhuaLv2Leader && winCard.color === 'BLUE') ||
        (isIceShardWin && hasSanhuaInConcerto));

    if (canSanhuaSwitchLeader) {
      const availableSupports = [winnerPlayer.slots.leftSupport, winnerPlayer.slots.rightSupport].filter(
        Boolean
      ) as CharacterCard[];

      if (availableSupports.length > 0) {
        if (winnerPlayer.isAi) {
          const supportKey: 'leftSupport' | 'rightSupport' = winnerPlayer.slots.leftSupport
            ? 'leftSupport'
            : 'rightSupport';
          const prevLeader = winnerPlayer.slots.leader;
          const nextLeader = winnerPlayer.slots[supportKey]!;
          winnerPlayer.slots.leader = nextLeader;
          winnerPlayer.slots[supportKey] = prevLeader;
          newState.players[winnerIndex] = winnerPlayer;
          newState = triggerShorekeeperSwitchSkill(newState, winnerIndex, winnerPlayer, prevLeader, nextLeader, true);
          // 위 함수는 플레이어를 복제해 결과를 newState에 넣는다. 이 함수 끝에서 지역 변수로 덮어쓰므로 결과를 지역 변수에 되돌려 놓는다
          Object.assign(winnerPlayer, newState.players[winnerIndex]);
          newState = addLog(
            newState,
            `[${isSanhuaLv2Leader ? '산화 Lv.2 BP01-031' : '얼음 파편 BP01-077'} 판정 효과] ${winnerPlayer.name}이(가) 리더를 [${prevLeader.nameKr}]에서 [${winnerPlayer.slots.leader.nameKr}](으)로 교체했습니다!`,
            'ACTION',
            winnerIndex,
            { cardName: winnerPlayer.slots.leader.nameKr, cardArt: winnerPlayer.slots.leader.artUrl, effectTag: '리더 교체' }
          );
        } else {
          const choice: PendingChoice = {
            id: `choice-${engineTick()}-sanhua-swap`,
            playerIndex: winnerIndex,
            title: `${isSanhuaLv2Leader ? '산화 Lv.2' : '얼음 파편'} — 리더 교체 선택`,
            sourceCardName: isSanhuaLv2Leader ? '산화 Lv.2 [BP01-031]' : '얼음 파편 [BP01-077]',
            sourceCardArt: winCard.artUrl,
            description: '【판정 효과】리더를 교체할 서포터 캐릭터를 1명 선택하세요 (교체를 원치 않으면 건너뛰기를 누르세요).',
            revealedCards: availableSupports,
            minSelect: 0,
            maxSelect: 1,
            onResolveType: 'SWAP_LEADER',
          };
          newState = queueChoice(newState, choice, true);
        }
      }
    }

    if (officialPursuit > 0) {
      if (!winnerPlayer.comboUnlimited) {
        comboGranted += officialPursuit;
      }
      triggeredEffects.push({
        id: `eff-${engineTick()}-pursuit`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'COMBO',
        title: `카드 특수 효과 [추격 +${officialPursuit}]`,
        description: `연격 연속 공격 횟수를 +${officialPursuit}회 획득했습니다!`,
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
    }

    // 북풍의 소용돌이 [SD01-016] 승리 효과: 다음 턴 상대 적색 카드 COST+1
    if (winCard.code === 'SD01-016') {
      loserPlayer.tempCostPenaltyRed = (loserPlayer.tempCostPenaltyRed || 0) + 1;
      loserPlayer.tempCostPenaltyRedTurns = activeIdx === loserIndex ? 2 : 1;
      triggeredEffects.push({
        id: `eff-${engineTick()}-sd01-016`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'CANCEL',
        title: '상대 적색 카드 COST +1',
        description: '다음 상대의 턴 종료 시까지 상대가 사용하는 적색 카드의 코스트가 +1 증가합니다!',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[북풍의 소용돌이 SD01-016 효과] 다음 턴에 상대방의 적색 카드 코스트가 +1 증가합니다!`,
        'ACTION',
        winnerIndex,
        { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '코스트 증가' }
      );
    }

    // 죽음의 눈보라 [SD02-016] 승리 효과: 다음 턴 상대 콤보 발동 불가
    if (winCard.code === 'SD02-016') {
      loserPlayer.comboBlockedNextTurn = true;
      loserPlayer.comboBlockedTurns = activeIdx === loserIndex ? 2 : 1;
      triggeredEffects.push({
        id: `eff-${engineTick()}-sd02-016`,
        sourceCardName: winCard.nameKr,
        sourceCardArt: winCard.artUrl,
        effectType: 'CANCEL',
        title: '다음 턴 상대 콤보 봉쇄',
        description: '다음 상대의 턴 종료 시까지 상대는 콤보를 발동할 수 없습니다!',
        playerIndex: winnerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[죽음의 눈보라 SD02-016 효과] 다음 턴에 상대방은 콤보를 발동할 수 없습니다!`,
        'ACTION',
        winnerIndex,
        { cardArt: winCard.artUrl, cardName: winCard.nameKr, effectTag: '콤보 봉쇄' }
      );
    }

    // 콤보 금지/봉쇄 스킬 체크
    // SD02-016 죽음의 눈보라 디버프가 걸려있는 경우
    if (winnerPlayer.comboBlockedNextTurn) {
      comboGranted = 0;
      winnerPlayer.comboUnlimited = false;
      comboBlockedReason = `[죽음의 눈보라 SD02-016 디버프] 이번 턴에 콤보를 발동할 수 없습니다!`;
      newState = addLog(newState, comboBlockedReason, 'SYSTEM', winnerIndex);
    }

    // BP01-074 승천하는 용 / BP01-061 그늘이와 구름이: 이번 턴에 자신은 콤보를 발동할 수 없다.
    if (winCard.code === 'BP01-074' || winCard.code === 'BP01-061') {
      comboGranted = 0;
      winnerPlayer.comboUnlimited = false;
      comboBlockedReason = `[${winCard.nameKr} 제약] 이번 턴에 콤보를 발동할 수 없습니다.`;
      newState = addLog(newState, comboBlockedReason, 'SYSTEM', winnerIndex);
    }

    // BP01-058 해금: 【판정】【우세】자신의 리더가 「파수인」인 경우, 이 카드가 배틀에 패배할 시 상대는 이번 턴에 <콤보> 발동 불가
    const loserLeaderCards = getAllCardsInSlot(loserPlayer.slots.leader);
    if (
      loserCard?.code === 'BP01-058' &&
      loserPlayer.hasDominance &&
      loserLeaderCards.some((c) => c.characterName?.includes('파수인') || c.nameKr?.includes('파수인'))
    ) {
      comboGranted = 0;
      winnerPlayer.comboUnlimited = false;
      comboBlockedReason = `상대(${loserPlayer.name})의 [해금 BP01-058] 우세 효과로 이번 턴 연격(추격)이 봉쇄되었습니다!`;
      newState = addLog(newState, comboBlockedReason, 'SYSTEM', winnerIndex);
    }

    if (comboBlockedReason) {
      // 콤보/추격이 봉쇄된 경우, 이전 단계에서 추가된 '추격 +N 획득' 이벤트들을 취소/제거하고 봉쇄 이벤트를 등록
      for (let i = triggeredEffects.length - 1; i >= 0; i--) {
        if (triggeredEffects[i].effectType === 'COMBO' || triggeredEffects[i].title.includes('추격')) {
          triggeredEffects.splice(i, 1);
        }
      }
      triggeredEffects.push({
        id: `eff-${engineTick()}-combo-blocked`,
        sourceCardName: loserCard?.code === 'BP01-058' ? loserCard.nameKr : winCard.nameKr,
        sourceCardArt: loserCard?.code === 'BP01-058' ? loserCard.artUrl : winCard.artUrl,
        effectType: 'CANCEL',
        title: loserCard?.code === 'BP01-058' ? '[해금] 우세 효과 [연격 봉쇄]' : '연격(콤보) 제약 발동',
        description: comboBlockedReason,
        playerIndex: loserCard?.code === 'BP01-058' ? loserIndex : winnerIndex,
        timestamp: logTimestamp(),
      });
    }

    winnerPlayer.comboCount = comboGranted;
  }

  // 5. 패배자 효과 처리 (SD01-010 패배 회수 및 캐릭터 Lv.1 패시브 효과)
  if (winnerIndex !== -1) {
    const loserIndex = (winnerIndex === 0 ? 1 : 0) as 0 | 1;
    const loserPlayer = loserIndex === 0 ? p0 : p1;
    const loserCard = loserIndex === 0 ? c0 : c1;
    const winnerCard = winnerIndex === 0 ? c0 : c1;
    const loserLeaderCards = getAllCardsInSlot(loserPlayer.slots.leader);

    // SD01-010 투쟁의 마음: 청색 카드에 패배 시 패로 회수 (actionArea & dropZone & clashCard 정리)
    if (loserCard?.code === 'SD01-010' && winnerCard?.color === 'BLUE') {
      loserPlayer.dropZone = loserPlayer.dropZone.filter((c) => c.id !== loserCard.id);
      loserPlayer.actionArea = (loserPlayer.actionArea || []).filter((c) => c.id !== loserCard.id);
      addCardsToHand(loserPlayer, [loserCard]);
      loserPlayer.clashCard = null;
      triggeredEffects.push({
        id: `eff-${engineTick()}-sd01-010-recover`,
        sourceCardName: loserCard.nameKr,
        sourceCardArt: loserCard.artUrl,
        effectType: 'DRAW',
        title: '청색 카드 패배 시 패 회수',
        description: '청색 카드에 패배하여 [투쟁의 마음]을(를) 패로 회수했습니다!',
        playerIndex: loserIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(newState, `[투쟁의 마음 SD01-010 효과] 청색 카드에 패배하여 패로 회수했습니다!`, 'ACTION', loserIndex);
    }

    // 앙코 Lv.1 [BP01-014] 리더 효과: 앙코 <강공격>/<공명 회로>가 배틀에서 적색 카드에 패배한 경우 배틀 페이즈 종료 시 반격 데미지
    // (BP01-013 앙코 Lv.1은 등장/레벨업 카드이므로 BP01-014 코드만 정확히 판별!)
    const hasAnkeBp01014 = loserLeaderCards.some((c) => c.code?.startsWith('BP01-014'));
    if (
      hasAnkeBp01014 &&
      loserCard &&
      loserCard.characterExclusive?.includes('앙코') &&
      (loserCard.nameKr.includes('강공격') || (loserCard as any).feature?.includes('강공격') || (loserCard as any).feature?.includes('공명 회로')) &&
      winnerCard?.color === 'RED'
    ) {
      loserPlayer.ankePendingRetaliationDmg = loserCard.damage;
      triggeredEffects.push({
        id: `eff-${engineTick()}-anke-retaliation`,
        sourceCardName: loserPlayer.slots.leader.nameKr,
        sourceCardArt: loserPlayer.slots.leader.artUrl,
        effectType: 'DAMAGE',
        title: `배틀 종료 반격 ${loserCard.damage} 데미지 예약`,
        description: `적색 카드에 패배하여 배틀 페이즈 종료 시 상대에게 ${loserCard.damage} 데미지를 입힙니다!`,
        playerIndex: loserIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[앙코 Lv.1 BP01-014 리더 효과] 적색 카드에 패배하여 배틀 페이즈 종료 시 ${loserCard.damage} 반격 데미지가 예약되었습니다!`,
        'ACTION',
        loserIndex
      );
    }

    // 캐릭터 Lv.1 역경 패시브: 상성 패배 시 덱 위 1장 패 보충 (해당 스킬을 가진 정확한 카드 코드 확인!)
    const isRoverDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('SD01-002') || c.code?.startsWith('SD02-002')) &&
      loserCard?.color === 'GREEN' &&
      winnerCard?.color === 'RED';
    const isYangyangDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('SD01-004')) &&
      loserCard?.color === 'BLUE' &&
      winnerCard?.color === 'GREEN';
    const isChixiaDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('SD01-006')) &&
      loserCard?.color === 'RED' &&
      winnerCard?.color === 'BLUE';
    const isSanhuaDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('SD02-004')) &&
      loserCard?.color === 'BLUE' &&
      winnerCard?.color === 'GREEN';
    const isJinhsiDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('SD02-006')) &&
      loserCard?.color === 'RED' &&
      winnerCard?.color === 'BLUE';
    const isCamellyaDefeat =
      loserLeaderCards.some((c) => c.code?.startsWith('BP01-004')) &&
      loserCard?.color === 'RED' &&
      winnerCard?.color === 'BLUE';

    if (isRoverDefeat || isYangyangDefeat || isChixiaDefeat || isSanhuaDefeat || isJinhsiDefeat || isCamellyaDefeat) {
      const revealed = loserPlayer.actionDeck.splice(0, Math.min(1, loserPlayer.actionDeck.length));
      if (revealed.length > 0) {
        revealed.forEach((c) => {
          c.isRevealed = true;
        });
        triggeredEffects.push({
          id: `eff-${engineTick()}-leader-defeat-draw`,
          sourceCardName: loserPlayer.slots.leader.nameKr,
          sourceCardArt: loserPlayer.slots.leader.artUrl,
          effectType: 'DRAW',
          title: `${loserPlayer.slots.leader.nameKr} [판정 패배 지원]`,
          description: '상성 패배 시 덱 위의 카드를 공개하고 패에 추가하는 리더 효과가 발동했습니다!',
          playerIndex: loserIndex,
          timestamp: logTimestamp(),
        });
        if (loserPlayer.isAi) {
          addCardsToHand(loserPlayer, revealed);
          if (!newState.players[0].isAi) {
            const oppDefeatReveal: PendingChoice = {
              id: `choice-${engineTick()}-opp-defeat-reveal`,
              playerIndex: 0,
              title: `📢 [상대 카드 공개] ${loserPlayer.slots.leader.nameKr} 판정 패배 효과`,
              sourceCardName: loserPlayer.slots.leader.nameKr,
              sourceCardArt: loserPlayer.slots.leader.artUrl,
              description: `${loserPlayer.name}이(가) 상성 패배 리더 효과로 덱 위 카드 [${revealed[0].nameKr}]을(를) 공개하고 손패에 추가했습니다.`,
              revealedCards: revealed,
              minSelect: 0,
              maxSelect: 0,
              onResolveType: 'VIEW_ONLY',
              sourceZone: 'DECK',
              isPublicReveal: true,
            };
            newState = queueChoice(newState, oppDefeatReveal, true);
          }
          newState = addLog(
            newState,
            `[카드 공개] [${loserPlayer.slots.leader.nameKr} 리더 효과] ${loserPlayer.name}이(가) 상성 패배 시 덱 위 1장([${revealed[0].nameKr}])을 공개하고 패에 추가했습니다.`,
            'ACTION',
            loserIndex,
            { cardArt: revealed[0].artUrl, cardName: revealed[0].nameKr, effectTag: '공개 후 패 추가' }
          );
        } else {
          const defeatChoice: PendingChoice = {
            id: `choice-${engineTick()}-${engineTag()}`,
            playerIndex: loserIndex,
            title: `${loserPlayer.slots.leader.nameKr} 판정 패배 효과 (공개 후 패 추가)`,
            sourceCardName: loserPlayer.slots.leader.nameKr,
            sourceCardArt: loserPlayer.slots.leader.artUrl,
            description: '[양측 공개] 상성 패배로 덱 위의 카드를 상대에게 공개했습니다. 패에 추가할지 선택하세요 (0장 또는 1장 선택).',
            revealedCards: revealed,
            minSelect: 0,
            maxSelect: 1,
            onResolveType: 'ADD_TO_HAND',
            sourceZone: 'DECK',
            isPublicReveal: true,
          };
          newState = queueChoice(newState, defeatChoice, true);
        }
      }
    }
  }

  // TP01 카드 판정 효과 (다른 판정 효과가 끝난 뒤, 아래 【우세】 갱신 전)
  if (winnerIndex === 0 || winnerIndex === 1) {
    const loserIdx = (winnerIndex === 0 ? 1 : 0) as 0 | 1;
    newState.players = [p0, p1];
    newState = applyTp01JudgmentEffects(newState, winnerIndex, winnerIndex === 0 ? c0 : c1, true, triggeredEffects);
    newState = applyTp01JudgmentEffects(newState, loserIdx, loserIdx === 0 ? c0 : c1, false, triggeredEffects);
    p0 = newState.players[0];
    p1 = newState.players[1];
  }

  const clashResult: ClashResult = {
    // 결과 화면용 복사본에만 판정 스피드를 담는다 (clashResult.p*Card는 화면 표시 전용)
    p0Card: c0 && shownSpeed0 !== c0.speed ? { ...c0, speed: shownSpeed0 } : c0,
    p1Card: c1 && shownSpeed1 !== c1.speed ? { ...c1, speed: shownSpeed1 } : c1,
    winnerIndex,
    reason,
    winnerColor,
    damageDealt,
    comboGranted,
    comboBlockedReason,
    logText,
    triggeredEffects,
    p0HpBefore: state.clashInitialHp?.[0] ?? p0.hp,
    p1HpBefore: state.clashInitialHp?.[1] ?? p1.hp,
    p0HpAfter: p0.hp,
    p1HpAfter: p1.hp,
    p0BaseSpeed: origSpeed0,
    p1BaseSpeed: origSpeed1,
    comboUnlimited: winnerIndex !== -1 ? Boolean((winnerIndex === 0 ? p0 : p1).comboUnlimited) : false,
  };

  newState.clashResult = clashResult;
  newState.lastClashWinnerIndex = winnerIndex;
  // 공식 룰 【우세】 갱신: 대결 판정 승리 플레이어가 【우세】 상태 획득 (무승부 시 해제)
  if (winnerIndex === 0 || winnerIndex === 1) {
    p0.hasDominance = winnerIndex === 0;
    p1.hasDominance = winnerIndex === 1;
  } else if (winnerIndex === -1) {
    p0.hasDominance = false;
    p1.hasDominance = false;
  }
  newState.players = [p0, p1];
  // (예전: deferredEffectEvent = triggeredEffects[0] — 결과창 뒤에 다시 보여 주던 알림. 각 효과는 발생 시점에
  //  emitEffectFx로 이미 내보냈고, 결과창이 닫힐 때까지 기다리는 일은 fxRegistry의 waitFor가 맡는다)

  const winCard = winnerIndex === 0 ? c0 : c1;
  if (winnerIndex !== -1 && winCard) {
    const isUnlimitedCombo = Boolean((winnerIndex === 0 ? p0 : p1).comboUnlimited);
    const comboLogSuffix = isUnlimitedCombo
      ? ' (연격 무제한)'
      : comboGranted > 0
      ? ` (추격 +${comboGranted}회)`
      : '';
    newState = addLog(
      newState,
      `【대결 판정 승리】 ${logText}\n💥 [${winCard.nameKr}] 공격 적중! 상대에게 ${damageDealt} 피해를 입혔습니다!${comboLogSuffix}`,
      'DAMAGE',
      winnerIndex,
      {
        cardArt: winCard.artUrl,
        cardName: winCard.nameKr,
        amount: damageDealt,
        effectTag: '판정 피해',
      }
    );
  } else {
    newState = addLog(
      newState,
      `【대결 결과】 ${logText}`,
      'CLASH'
    );
  }

  // 승패 체크는 대결 오픈 및 판정 결과 연출(ClashAnimationOverlay)을 유저가
  // 화면에서 무엇을 맞고 몇의 피해를 입었는지 온전히 확인한 뒤,
  // 결과창 닫기(proceedAfterClashReveal) 시점에 최종 반영하도록 위임합니다.
  return newState;
}

// 특정 플레이어가 실제로 연격(COMBO_STEP) 공격을 실행할 수 있는지 검사 (공식 룰 604.1.3)
export function canPlayerExecuteCombo(player: PlayerState): boolean {
  if (player.comboBlockedNextTurn) return false;
  if (!player.comboUnlimited && player.comboCount <= 0) return false;
  return player.hand.some((c) => canComboWithCard(player, c));
}

// 연격에 낼 수 있는 카드인지: executeComboAttack 과 같은 규칙 (적색, 유효 코스트, 전용·에코 조건)
// (예전: 화면용 판정만 카드 텍스트에 없는 "금희 리더 코스트 -1"을 적용하고 우세 할인·에코 검사를 빼서 엔진과 어긋났다)
export function canComboWithCard(player: PlayerState, c: ActionCard): boolean {
  return (
    c.color === 'RED' &&
    player.concertoZone.length >= getEffectiveCardCost(player, c) &&
    canPlayerUseActionCard(player.slots, c, player.actionArea).canUse
  );
}

