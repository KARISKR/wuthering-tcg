import { engineRandom, engineTick, engineTag, logTimestamp } from '../rng';
import { emitEffectFx } from '../fxSink';
import {
  GameState,
  PlayerState,
  ActionCard,
  CharacterCard,
  TriggeredEffectEvent,
  PendingChoice,
  HpHistoryEntry,
  EffectDrawAnimation,
} from '../../types/tcg';
import {
  getAllCardsInSlot,
  getActiveCharacterCards,
  hasActiveCharacterSkill,
  slotHasCharacterSkill,
  playerHasCharacterSkill,
  canPlayerUseActionCard,
  isEchoCard,
  isNormalAttackCard,
  isIntroSkillCard,
} from './cardRules';
import {
  drawSingleCardFromDeck,
  clonePlayer,
  addCardsToHand,
  addCardsToDropZone,
  addCardsToConcertoZone,
  addLog,
  queueChoice,
  queueEffectDraw,
} from './stateUtils';
import { getCardEffect } from '../effects/cardEffectRegistry';

// 등장 및 레벨업 스킬 공통 발동 헬퍼 (공식 Q&A Q6 기준)
export function applyCharacterEvolutionSkills(
  state: GameState,
  playerIndex: 0 | 1,
  targetSlot: 'leader' | 'leftSupport' | 'rightSupport',
  upgradeCard: CharacterCard,
  currentSlotCard: CharacterCard,
  isDeferred = false
): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };
  const player = newState.players[playerIndex];

  // ==========================================
  // 【등장】 및 【레벨업】 효과 발동 처리
  // 1) 0 -> 1 레벨업 시: 새로 필드에 올라온 1레벨 카드의 【등장】 효과 발동!
  // 2) 1 -> 2 레벨업 시: 그 위에 2레벨 카드가 겹쳐지면서 밑에 깔린 1레벨 카드의 【레벨업】 효과 발동!
  // ==========================================

  const stackCards = getAllCardsInSlot(currentSlotCard);

  // 1~4. Lv.1 【등장】/【레벨업】 "트래시에서 카드 1장을 패에 추가 가능" (2026-11-12: 같은 코드 4벌 → 표 하나)
  //   이 캐릭터 카드가 새로 올라왔으면 【등장】, 아래에 깔려 있으면 【레벨업】으로 발동한다
  const TRASH_RECOVERY_SKILLS: {
    code: string;
    name: string;
    key: string;
    what: string;
    emptyWhat: string;
    pick: (c: ActionCard | CharacterCard) => boolean;
    emptyFx?: boolean;
  }[] = [
    { code: 'BP01-003', name: '카멜리아', key: 'cam1', what: '<일반 공격>', emptyWhat: '<일반 공격>', pick: isNormalAttackCard, emptyFx: true },
    { code: 'BP01-009', name: '파수인', key: 'sh1', what: '<변주 스킬>', emptyWhat: '<변주 스킬>', pick: (c) => c.kind === 'ACTION' && isIntroSkillCard(c as ActionCard) },
    { code: 'BP01-013', name: '앙코', key: 'anke1', what: '【앙코】의 적색', emptyWhat: '【앙코】 적색', pick: (c) => c.kind === 'ACTION' && (c as ActionCard).color === 'RED' && Boolean(c.characterExclusive?.includes('앙코')) },
    { code: 'BP01-026', name: '치샤', key: 'chixia1', what: '<기본 공격>', emptyWhat: '<기본 공격>', pick: isNormalAttackCard },
  ];
  for (const skill of TRASH_RECOVERY_SKILLS) {
    const isThis = (c: CharacterCard | null | undefined) => Boolean(c && c.code?.startsWith(skill.code));
    const src = isThis(upgradeCard) ? upgradeCard : stackCards.find(isThis) || null;
    if (!src) continue;
    const when = src === upgradeCard ? '등장' : '레벨업';
    const sourceCardName = `${skill.name} [${skill.code}]`;
    const candidates = player.dropZone.filter(skill.pick) as ActionCard[];
    if (candidates.length > 0) {
      if (player.isAi) {
        let chosenCard = candidates[0];
        const hasTp01OrCustom =
          player.hand.some((c) => (c.code || '').startsWith('TP01-')) ||
          player.dropZone.some((c) => (c.code || '').startsWith('TP01-')) ||
          player.actionDeck.some((c) => (c.code || '').startsWith('TP01-')) ||
          candidates.some((c) => ['TP01-002', 'BP01-062', 'BP01-060', 'BP01-045', 'BP01-059', 'BP01-046'].includes((c.code || '').split('_')[0]));
        if (player.name !== 'LEGACY_AI' && candidates.length > 1 && hasTp01OrCustom) {
          const hasBp050 =
            player.dropZone.some((dc) => (dc.code || '').split('_')[0] === 'BP01-050') ||
            player.hand.some((hc) => (hc.code || '').split('_')[0] === 'BP01-050');
          const scoreDropRecover = (c: ActionCard): number => {
            const bCode = (c.code || '').split('_')[0];
            if (bCode === 'TP01-002') return hasBp050 ? 110 : 55;
            if (bCode === 'BP01-062') return 105;
            if (bCode === 'BP01-060') return 95;
            if (bCode === 'BP01-045') return 90;
            if (bCode === 'BP01-059') return 85;
            if (bCode === 'BP01-061') return 80;
            if (bCode === 'BP01-046') return 88;
            if (bCode === 'SD01-014' || bCode === 'SD02-014') return 82;
            if (bCode === 'SD01-019' || bCode === 'SD02-019' || bCode === 'BP01-063') return 78;
            if (bCode === 'TP01-003') return player.hasDominance ? 75 : 50;
            return (c.damage || 0) * 15 + (c.pursuitCount || 0) * 12 + (c.speed || 0);
          };
          chosenCard = [...candidates].sort((a, b) => scoreDropRecover(b) - scoreDropRecover(a))[0];
        }
        const dropIdx = player.dropZone.findIndex((c) => c.id === chosenCard.id);
        const [reclaimed] = player.dropZone.splice(dropIdx !== -1 ? dropIdx : 0, 1);
        addCardsToHand(player, [reclaimed as ActionCard]);
        newState.players[playerIndex] = player;
        newState = addLog(
          newState,
          `[트래시 회수] [${skill.name} Lv.1 ${when} 효과] 트래시에서 [${reclaimed.nameKr}] 카드를 패에 회수했습니다.`,
          'ACTION',
          playerIndex,
          { cardArt: reclaimed.artUrl, cardName: reclaimed.nameKr, effectTag: '트래시 회수' }
        );
      } else {
        newState = queueChoice(
          newState,
          {
            id: `choice-${engineTick()}-${engineTag()}`,
            playerIndex,
            title: `${skill.name} Lv.1 ${when} 효과 발동 (트래시 회수)`,
            sourceCardName,
            sourceCardArt: src.artUrl,
            description: `【${when} 효과 발동】 트래시 에리어에서 ${skill.what} 카드 1장을 패에 추가할 수 있습니다.`,
            revealedCards: candidates,
            minSelect: 0,
            maxSelect: 1,
            onResolveType: 'RECOVER_FROM_DROP',
            sourceZone: 'DROP',
          },
          isDeferred
        );
        newState.players[playerIndex] = player;
      }
    } else {
      const emptyText = `트래시 에리어에 회수 가능한 ${skill.emptyWhat} 카드가 없어 효과가 종료되었습니다.`;
      newState = addLog(newState, `[${skill.name} Lv.1 ${when} 효과] ${emptyText}`, 'ACTION', playerIndex, {
        cardArt: src.artUrl,
        cardName: src.nameKr,
        effectTag: '효과 대상 없음',
      });
      if (skill.emptyFx) {
        emitEffectFx({
          id: `eff-${engineTick()}-${skill.key}-empty`,
          sourceCardName,
          sourceCardArt: src.artUrl,
          effectType: 'DRAW',
          title: `${skill.name} Lv.1 ${when} 효과`,
          description: `트래시 에리어에 회수할 수 있는 ${skill.emptyWhat} 카드가 없습니다.`,
          playerIndex,
          timestamp: logTimestamp(),
        });
      }
      if (!player.isAi) {
        newState = queueChoice(
          newState,
          {
            id: `choice-${engineTick()}-${skill.key}-empty`,
            playerIndex,
            title: `${skill.name} Lv.1 ${when} 효과 발동`,
            sourceCardName,
            sourceCardArt: src.artUrl,
            description: `【${when} 효과 발동】 ${emptyText}`,
            revealedCards: [],
            minSelect: 0,
            maxSelect: 0,
            onResolveType: 'VIEW_ONLY',
          },
          isDeferred
        );
      }
    }
  }

  // 5. BP01-032 산화 Lv.1: 트래시에서 카드 1장을 협주 에리어에 배치 가능
  const sanhua1 = upgradeCard.code?.startsWith('BP01-032')
    ? upgradeCard
    : stackCards.find((c) => c.code?.startsWith('BP01-032')) || null;
  if (sanhua1) {
    const isEntry = sanhua1 === upgradeCard;
    const dropCards = player.dropZone.filter((c) => c.kind === 'ACTION') as ActionCard[];
    if (dropCards.length > 0) {
      if (player.isAi) {
        let targetDropIdx = 0;
        if (player.name !== 'LEGACY_AI' && dropCards.length > 1) {
          const scoreConcertoFromDrop = (c: ActionCard): number => {
            const bCode = (c.code || '').split('_')[0];
            // 0코스트 에코는 협주 에리어 배치 시 협주 데미지 +1 시너지가 켜지므로 최우선 배치!
            if (isEchoCard(c) && c.cost === 0) return 100;
            // 반대로 트래시 회수 대상(BP01-050 넝쿨의 춤, TP01-002, 파수인/앙코/일반공격 핵심 카드)은 트래시에 남겨두어야 회수 가능하므로 후순위!
            if (bCode === 'BP01-050' || bCode === 'TP01-002') return -50;
            if (c.characterExclusive?.includes('파수인') && bCode !== 'TP01-001') return -30;
            if (c.characterExclusive?.includes('앙코') && c.color === 'RED') return -25;
            if (isNormalAttackCard(c)) return -15;
            return 10 - (c.damage || 0);
          };
          const bestForConcerto = [...dropCards].sort((a, b) => scoreConcertoFromDrop(b) - scoreConcertoFromDrop(a))[0];
          const foundIdx = player.dropZone.findIndex((c) => c.id === bestForConcerto.id);
          if (foundIdx !== -1) targetDropIdx = foundIdx;
        }
        const [chosen] = player.dropZone.splice(targetDropIdx, 1);
        addCardsToConcertoZone(player, [chosen as ActionCard]);
        newState.players[playerIndex] = player;
        newState = addLog(
          newState,
          `[협주 충전] [산화 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과] 트래시에서 [${(chosen as ActionCard).nameKr}] 카드를 협주 에리어에 배치했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
          'ACTION',
          playerIndex
        );
      } else {
        const choice: PendingChoice = {
          id: `choice-${engineTick()}-${engineTag()}`,
          playerIndex,
          title: `산화 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과 발동 (협주 배치)`,
          sourceCardName: '산화 [BP01-032]',
          sourceCardArt: sanhua1.artUrl,
          description: `【${isEntry ? '등장' : '레벨업'} 효과 발동】 트래시 에리어에서 카드 1장을 협주 에리어에 배치할 수 있습니다.`,
          revealedCards: dropCards,
          minSelect: 0,
          maxSelect: 1,
          onResolveType: 'SET_CONCERTO',
          sourceZone: 'DROP',
        };
        newState = queueChoice(newState, choice, isDeferred);
        newState.players[playerIndex] = player;
      }
    } else {
      newState = addLog(
        newState,
        `[산화 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과] 트래시 에리어에 협주 에리어로 배치 가능한 카드가 없어 효과가 종료되었습니다.`,
        'ACTION',
        playerIndex,
        { cardArt: sanhua1.artUrl, cardName: sanhua1.nameKr, effectTag: '효과 대상 없음' }
      );
      if (!player.isAi) {
        const infoChoice: PendingChoice = {
          id: `choice-${engineTick()}-sanhua1-empty`,
          playerIndex,
          title: `산화 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과 발동`,
          sourceCardName: '산화 [BP01-032]',
          sourceCardArt: sanhua1.artUrl,
          description: `【${isEntry ? '등장' : '레벨업'} 효과 발동】 트래시 에리어에 협주 에리어로 배치 가능한 카드가 없어 효과가 종료되었습니다.`,
          revealedCards: [],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
        };
        newState = queueChoice(newState, infoChoice, isDeferred);
      }
    }
  }

  // 6. BP01-017 / BP01-020 방랑자 Lv.1: 덱 위의 카드 1장을 공개하고 패에 추가 가능
  const rover1 = (upgradeCard.code?.startsWith('BP01-017') || upgradeCard.code?.startsWith('BP01-020'))
    ? upgradeCard
    : stackCards.find((c) => c.code?.startsWith('BP01-017') || c.code?.startsWith('BP01-020')) || null;
  if (rover1) {
    const isEntry = rover1 === upgradeCard;
    const topCard = drawSingleCardFromDeck(player);
    if (topCard) {
      topCard.isRevealed = true;
      if (player.isAi) {
        addCardsToHand(player, [topCard]);
        newState.players[playerIndex] = player;
        newState = addLog(
          newState,
          `[카드 공개 & 패 추가] [방랑자 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과] ${player.name}이(가) 덱 위의 [${topCard.nameKr}] 카드를 공개하고 패에 추가했습니다.`,
          'ACTION',
          playerIndex,
          { cardArt: topCard.artUrl, cardName: topCard.nameKr, effectTag: '카드 공개 & 패 추가' }
        );
        if (!newState.players[0].isAi) {
          const aiRevealChoice: PendingChoice = {
            id: `choice-${engineTick()}-ai-rover1-reveal`,
            playerIndex: 0,
            title: `상대 카드 공개 확인 — 방랑자 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과`,
            sourceCardName: `${rover1.nameKr} [${rover1.code}]`,
            sourceCardArt: rover1.artUrl,
            description: `상대(${player.name})가 【${isEntry ? '등장' : '레벨업'}】 효과로 덱 위의 카드 1장([${topCard.nameKr}])을 공개하고 손패에 추가했습니다!`,
            revealedCards: [topCard],
            minSelect: 0,
            maxSelect: 0,
            onResolveType: 'VIEW_ONLY',
            isPublicReveal: true,
            sourceZone: 'DECK',
          };
          newState = queueChoice(newState, aiRevealChoice, isDeferred);
        }
      } else {
        const choice: PendingChoice = {
          id: `choice-${engineTick()}-${engineTag()}`,
          playerIndex,
          title: `방랑자 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과 — 카드 공개 및 패 추가`,
          sourceCardName: `${rover1.nameKr} [${rover1.code}]`,
          sourceCardArt: rover1.artUrl,
          description: `【${isEntry ? '등장' : '레벨업'} 효과 발동】 덱 위의 카드 1장을 양측(상대 포함)에 공개했습니다! 공개된 카드를 손패에 추가할 수 있습니다 (0장 선택 시 덱 맨 위 유지).`,
          revealedCards: [topCard],
          minSelect: 0,
          maxSelect: 1,
          onResolveType: 'ADD_TO_HAND',
          isPublicReveal: true,
          sourceZone: 'DECK',
        };
        newState = queueChoice(newState, choice, isDeferred);
        newState.players[playerIndex] = player;
      }
    } else {
      if (!player.isAi) {
        const infoChoice: PendingChoice = {
          id: `choice-${engineTick()}-rover1-empty`,
          playerIndex,
          title: `방랑자 Lv.1 ${isEntry ? '등장' : '레벨업'} 효과 발동`,
          sourceCardName: `${rover1.nameKr} [${rover1.code}]`,
          sourceCardArt: rover1.artUrl,
          description: `【${isEntry ? '등장' : '레벨업'} 효과 발동】 덱에 남은 카드가 없어 효과가 종료되었습니다.`,
          revealedCards: [],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
        };
        newState = queueChoice(newState, infoChoice, isDeferred);
      }
    }
  }

  // 7. 양양 Lv.1 [BP01-023]: 【등장】/【레벨업】자신의 덱 위의 카드 1장을 협주 에리어에 배치한다.
  // (SD01-004 양양 Lv.1은 패배 드로우 카드이므로 BP01-023 코드만 정확히 판별!)
  const isYangyangBp023 = (c: CharacterCard | undefined | null) =>
    Boolean(c && c.code?.startsWith('BP01-023'));

  const isYangEntry = isYangyangBp023(upgradeCard);
  const yangStackCard = stackCards.find(isYangyangBp023) || null;

  if (isYangEntry || yangStackCard) {
    const yangCard = isYangEntry ? upgradeCard : yangStackCard!;
    const topCard = drawSingleCardFromDeck(player);
    if (topCard) {
      addCardsToConcertoZone(player, [topCard]);
      newState.players[playerIndex] = player;
      emitEffectFx({
        id: `eff-${engineTick()}-yang1-${playerIndex}`,
        sourceCardName: `${yangCard.nameKr} [${yangCard.code}]`,
        sourceCardArt: yangCard.artUrl,
        effectType: 'CHARGE',
        title: `양양 Lv.1 ${isYangEntry ? '등장' : '레벨업'} 효과`,
        description: `【${isYangEntry ? '등장' : '레벨업'}】 효과로 덱 위의 카드 1장을 협주 에리어에 배치했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
        playerIndex,
        timestamp: logTimestamp(),
      });
      newState = addLog(
        newState,
        `[협주 충전] [양양 Lv.1 ${isYangEntry ? '등장' : '레벨업'} 효과] 덱에서 [${topCard.nameKr}] 카드를 협주 에리어에 배치했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
        'ACTION',
        playerIndex,
        { cardArt: yangCard.artUrl, cardName: '양양 Lv.1', effectTag: '협주 충전' }
      );
      if (!player.isAi) {
        const infoChoice: PendingChoice = {
          id: `choice-${engineTick()}-yang1-concerto`,
          playerIndex,
          title: `양양 Lv.1 ${isYangEntry ? '등장' : '레벨업'} 효과 발동`,
          sourceCardName: `${yangCard.nameKr} [${yangCard.code}]`,
          sourceCardArt: yangCard.artUrl,
          description: `【${isYangEntry ? '등장' : '레벨업'} 효과 발동】 덱 위의 [${topCard.nameKr}] 카드가 협주 에리어에 배치되었습니다! (현재 협주 에리어: ${player.concertoZone.length}/10)`,
          revealedCards: [topCard],
          minSelect: 0,
          maxSelect: 0,
          onResolveType: 'VIEW_ONLY',
          sourceZone: 'DECK',
        };
        newState = queueChoice(newState, infoChoice, isDeferred);
      }
    }
  }

  // 8. BP01-001 / BP01-002 카멜리아 Lv.2: 【레벨업】이 카드를 캐릭터 덱으로 되돌린다.
  const cam2ReturnCard = stackCards.find(
    (c) => c.code?.startsWith('BP01-001') || c.code?.startsWith('BP01-002')
  );
  if (cam2ReturnCard) {
    player.characterDeck.push({ ...cam2ReturnCard, underlyingCards: undefined });
    if (player.slots[targetSlot]?.underlyingCards) {
      player.slots[targetSlot]!.underlyingCards = player.slots[targetSlot]!.underlyingCards!.filter(
        (c) => c.id !== cam2ReturnCard.id
      );
    }
    newState.players[playerIndex] = player;
    newState = addLog(
      newState,
      `[카멜리아 Lv.2 레벨업 효과] [${cam2ReturnCard.nameKr}] 카드가 캐릭터 덱으로 되돌아갔습니다.`,
      'ACTION',
      playerIndex
    );
    if (!player.isAi) {
      const infoChoice: PendingChoice = {
        id: `choice-${engineTick()}-cam2-return`,
        playerIndex,
        title: '카멜리아 Lv.2 레벨업 효과 발동',
        sourceCardName: `${cam2ReturnCard.nameKr} [${cam2ReturnCard.code}]`,
        sourceCardArt: cam2ReturnCard.artUrl,
        description: `【레벨업 효과 발동】 [${cam2ReturnCard.nameKr}] 카드가 캐릭터 덱으로 되돌아갔습니다.`,
        revealedCards: [cam2ReturnCard],
        minSelect: 0,
        maxSelect: 0,
        onResolveType: 'VIEW_ONLY',
      };
      newState = queueChoice(newState, infoChoice, isDeferred);
    }
  }

  newState.players[playerIndex] = player;
  const evoPlugin = getCardEffect(upgradeCard.code);
  if (evoPlugin?.onCharacterEvolution) {
    newState = evoPlugin.onCharacterEvolution({
      state: newState,
      playerIndex,
      slotKey: targetSlot,
      evolvedCard: upgradeCard,
    });
  }
  return newState;
}

// 파수인 Lv.1 [BP01-008] 【교체】 공통 발동 헬퍼
export function triggerShorekeeperSwitchSkill(
  state: GameState,
  playerIndex: 0 | 1,
  player: PlayerState,
  prevLeader: CharacterCard | null | undefined,
  nextLeader: CharacterCard | null | undefined,
  isDeferred = false
): GameState {
  const isShorekeeperSwitchCard = (c: CharacterCard) =>
    Boolean(
      c.code?.startsWith('BP01-008') ||
        ((c.characterName === '파수인' || c.nameKr?.includes('파수인')) &&
          c.level === 1 &&
          c.description?.includes('교체'))
    );

  const hasShorekeeperSwitch =
    getAllCardsInSlot(prevLeader).some(isShorekeeperSwitchCard) ||
    getAllCardsInSlot(nextLeader).some(isShorekeeperSwitchCard);
  if (!hasShorekeeperSwitch) return state;

  if (player.actionDeck.length === 0 && player.dropZone.filter((c) => c.kind === 'ACTION').length === 0) return state;

  const p0 = playerIndex === 0 ? clonePlayer(player) : clonePlayer(state.players[0]);
  const p1 = playerIndex === 1 ? clonePlayer(player) : clonePlayer(state.players[1]);
  const targetPlayer = playerIndex === 0 ? p0 : p1;
  let newState: GameState = { ...state, players: [p0, p1] };

  if (targetPlayer.isAi) {
    const drawn = drawSingleCardFromDeck(targetPlayer);
    if (!drawn) return state;
    addCardsToHand(targetPlayer, [drawn]);
    newState.players[playerIndex] = targetPlayer;
    newState = addLog(
      newState,
      `[효과 드로우] [파수인 Lv.1 BP01-008 교체 효과] 리더 교대로 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다!`,
      'ACTION',
      playerIndex,
      { cardArt: drawn.artUrl, cardName: drawn.nameKr, effectTag: '효과 드로우' }
    );

    // AI는 최저 가치 카드를 자동 트래시
    let discardIdx = 0;
    let minVal = 999;
    targetPlayer.hand.forEach((c, idx) => {
      const usable = canPlayerUseActionCard(targetPlayer.slots, c).canUse;
      const val = (usable ? 10 : 0) + (c.damage || 0) + (c.pursuitCount || 0) * 2;
      if (val < minVal) {
        minVal = val;
        discardIdx = idx;
      }
    });
    const [discarded] = targetPlayer.hand.splice(discardIdx, 1);
    if (discarded) addCardsToDropZone(targetPlayer, [discarded]);
    newState.players[playerIndex] = targetPlayer;
    newState = addLog(
      newState,
      `[트래시 이동] [파수인 Lv.1 BP01-008 교체 효과] 패에서 [${discarded?.nameKr || '카드'}]을(를) 트래시 에리어로 보냈습니다.`,
      'ACTION',
      playerIndex
    );
  } else {
    // 플레이어: 뽑기 "가능"이므로 덱에서 뽑을 것인지 먼저 확인 (덱 카드는 아직 뽑지 않음)
    const sourceArt =
      getAllCardsInSlot(prevLeader).find(isShorekeeperSwitchCard)?.artUrl ||
      getAllCardsInSlot(nextLeader).find(isShorekeeperSwitchCard)?.artUrl ||
      '/cards/card_images/BP01-008_파수인_1908.webp';

    const decisionChoice: PendingChoice = {
      id: `choice-${engineTick()}-${engineTag()}-sh-switch-prompt`,
      playerIndex,
      title: '파수인 Lv.1 교체 효과 — 카드 드로우 여부 선택',
      sourceCardName: '파수인 Lv.1 [BP01-008]',
      sourceCardArt: sourceArt,
      description: '【교체 효과】카드 1장 뽑기 가능. 카드를 뽑았을 경우, 자신의 패 1장을 버린다.\n\n파수인(Lv.1)의 교체 효과를 발동하여 덱에서 카드 1장을 뽑으시겠습니까?',
      revealedCards: [],
      minSelect: 0,
      maxSelect: 0,
      onResolveType: 'SHOREKEEPER_SWITCH_PROMPT',
    };
    newState = addLog(
      newState,
      `[파수인 Lv.1 BP01-008 교체 효과] 리더 교대로 【교체】 효과 발동 여부(카드 1장 뽑기)를 선택합니다.`,
      'ACTION',
      playerIndex,
      { cardArt: sourceArt, cardName: '파수인 Lv.1', effectTag: '교체 효과' }
    );
    newState = queueChoice(newState, decisionChoice, isDeferred || Boolean(state.clashResult));
    newState.players[playerIndex] = targetPlayer;
  }
  return newState;
}

// 생명력(HP) 변동 상세 기록 헬퍼
export function recordHpChange(
  state: GameState,
  playerIndex: 0 | 1,
  type: 'DAMAGE' | 'HEAL',
  amount: number,
  prevHp: number,
  newHp: number,
  reason: string,
  sourceCardName?: string,
  sourceCardArt?: string
): GameState {
  if (amount <= 0 && prevHp === newHp) return state;
  const entry: HpHistoryEntry = {
    id: `hp-${engineTick()}-${engineTag()}`,
    turn: state.turn,
    playerIndex,
    type,
    amount,
    prevHp,
    newHp,
    reason,
    sourceCardName,
    sourceCardArt,
    timestamp: logTimestamp(),
  };
  return {
    ...state,
    hpHistory: [...(state.hpHistory || []), entry],
  };
}

// 파수인 Lv.2 [BP01-006] 【상시】 생명력 회복 시 1장 드로우 (1턴 2회) 공통 헬퍼
export function triggerShorekeeperHealPassive(
  state: GameState,
  playerIndex: 0 | 1,
  player: PlayerState,
  isDeferred = false
): GameState {
  const hasShorekeeperLv2 = hasActiveCharacterSkill(player, (info) =>
    getAllCardsInSlot(info.card).some((c) => c.code?.startsWith('BP01-006'))
  );
  const currentCount = player.actionFlags.shorekeeperLv2HealDrawCount || 0;
  if (!hasShorekeeperLv2 || currentCount >= 2) return state;

  const p0 = playerIndex === 0 ? clonePlayer(player) : clonePlayer(state.players[0]);
  const p1 = playerIndex === 1 ? clonePlayer(player) : clonePlayer(state.players[1]);
  const targetPlayer = playerIndex === 0 ? p0 : p1;

  if (targetPlayer.actionDeck.length === 0) return state;

  if (targetPlayer.isAi) {
    if (targetPlayer.hand.length < 8) {
      targetPlayer.actionFlags.shorekeeperLv2HealDrawCount = currentCount + 1;
      const drawn = drawSingleCardFromDeck(targetPlayer);
      let newState: GameState = { ...state, players: [p0, p1] };
      if (drawn) {
        addCardsToHand(targetPlayer, [drawn]);
        newState.players[playerIndex] = targetPlayer;
        newState = addLog(
          newState,
          `[효과 드로우] [파수인 Lv.2 BP01-006 상시 효과] 생명력이 회복되어 덱에서 [${drawn.nameKr}] 카드를 드로우했습니다! (${targetPlayer.actionFlags.shorekeeperLv2HealDrawCount}/2회)`,
          'ACTION',
          playerIndex,
          { cardArt: drawn.artUrl, cardName: drawn.nameKr, effectTag: '효과 드로우' }
        );
      }
      return newState;
    }
    return state;
  }

  // 플레이어: 뽑기 "가능"이므로 덱에서 뽑을 것인지 선택 요청
  const decisionChoice: PendingChoice = {
    id: `choice-${engineTick()}-${engineTag()}-sh-lv2-heal-prompt`,
    playerIndex,
    title: '파수인 Lv.2 상시 효과 — 카드 드로우 여부 선택',
    sourceCardName: '파수인 Lv.2 [BP01-006]',
    sourceCardArt: '/cards/card_images/BP01-006_파수인_1906.webp',
    description: `【상시】자신의 생명력 회복 시, 카드 1장 뽑기 가능. (1턴 2회, 이번 턴 ${currentCount + 1}/2회)\n\n파수인(Lv.2)의 상시 효과를 발동하여 덱에서 카드 1장을 뽑으시겠습니까?`,
    revealedCards: [],
    minSelect: 0,
    maxSelect: 0,
    onResolveType: 'SHOREKEEPER_LV2_HEAL_DRAW_PROMPT',
  };
  let newState: GameState = { ...state, players: [p0, p1] };
  newState = addLog(
    newState,
    `[파수인 Lv.2 BP01-006 상시 효과] 생명력이 회복되어 카드 드로우 발동 여부(${currentCount + 1}/2회)를 선택합니다.`,
    'ACTION',
    playerIndex,
    { cardArt: '/cards/card_images/BP01-006_파수인_1906.webp', cardName: '파수인 Lv.2', effectTag: '상시 효과' }
  );
  const shouldDefer = isDeferred || Boolean(state.clashResult);
  newState = queueChoice(newState, decisionChoice, shouldDefer);
  return newState;
}

// 피격자 리더 데미지 보정 및 피격 플래그 기록 공통 헬퍼
// - BP01-001 카멜리아 Lv.2 리더: 받는 데미지 +1 (includeVulnerability=true일 때)
// - BP01-002 카멜리아 Lv.2 리더: 매 턴 처음 받는 데미지 -1
// - BP01-012 앙코 Lv.2 리더 조건용 damageTakenThisTurn 기록
export function applyDamageWithLeaderModifiers(
  targetPlayer: PlayerState,
  rawDmg: number,
  includeVulnerability: boolean = false
): number {
  if (rawDmg < 0) return 0;
  let finalDmg = rawDmg;
  const targetLeaderCards = getAllCardsInSlot(targetPlayer.slots.leader);

  // 카멜리아 Lv.2 [BP01-001] 리더: 자신이 받는 데미지 +1
  // (0데미지 공격에 피격당하더라도 판정/연격 적중 시 기본 데미지 0 + 취약 1 = 1 데미지 피격)
  if (includeVulnerability && targetLeaderCards.some((c) => c.code?.startsWith('BP01-001'))) {
    finalDmg += 1;
  }

  // 카멜리아 Lv.2 [BP01-002] 리더: 매 턴 처음 받는 데미지 -1
  if (
    targetLeaderCards.some((c) => c.code?.startsWith('BP01-002')) &&
    !targetPlayer.actionFlags.firstDamageTakenReducedThisTurn &&
    finalDmg > 0
  ) {
    finalDmg = Math.max(0, finalDmg - 1);
    targetPlayer.actionFlags.firstDamageTakenReducedThisTurn = true;
  }

  if (finalDmg > 0) {
    targetPlayer.hp = Math.max(0, targetPlayer.hp - finalDmg);
    targetPlayer.actionFlags.damageTakenThisTurn = true;
  }

  return finalDmg;
}

// 1코스트 보스 에코 5종 (BP01-035, BP01-037, BP01-039, BP01-041, BP01-043) 【우세】 데미지 적중 효과
export function applyBossEchoHitEffects(
  state: GameState,
  attackerIndex: 0 | 1,
  attacker: PlayerState,
  defender: PlayerState,
  card: ActionCard,
  dmgDealt: number
): { newState: GameState; triggeredEffects: TriggeredEffectEvent[] } {
  if (dmgDealt <= 0 || !attacker.hasDominance) return { newState: state, triggeredEffects: [] };
  let newState = { ...state };
  const baseCode = (card.code || '').split('_')[0];
  const triggeredEffects: TriggeredEffectEvent[] = [];

  // BP01-035 지옥불 기사: 【우세】상대에게 데미지를 입힐 시 상대 패 4장당 상대의 패를 무작위로 1장 제거한다.
  if (baseCode === 'BP01-035' && defender.hand.length >= 4) {
    const removeCount = Math.floor(defender.hand.length / 4);
    const removedNames: string[] = [];
    const discardedCards: ActionCard[] = [];
    for (let k = 0; k < removeCount && defender.hand.length > 0; k++) {
      const randIdx = Math.floor(engineRandom() * defender.hand.length); // [WP6] 시드 난수
      const [discarded] = defender.hand.splice(randIdx, 1);
      if (discarded) {
        discardedCards.push(discarded);
        removedNames.push(discarded.nameKr);
      }
    }
    if (discardedCards.length > 0) {
      addCardsToDropZone(defender, discardedCards);
      const desc = `상대의 패에서 [${removedNames.join(', ')}] (${discardedCards.length}장)을 트래시 에리어로 제거했습니다!`;
      newState = addLog(
        newState,
        `[트래시 이동] [지옥불 기사 BP01-035 우세 효과] ${desc}`,
        'ACTION',
        attackerIndex
      );
      const eff: TriggeredEffectEvent = {
        id: `eff-bp01-035-${engineTick()}`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'DISCARD',
        title: '지옥불 기사 — 【우세】 패 제거',
        description: desc,
        playerIndex: attackerIndex,
        timestamp: logTimestamp(),
      };
      triggeredEffects.push(eff);
      emitEffectFx(eff);
    }
  }

  // BP01-037 반디의 군세: 【우세】상대에게 데미지를 입힐 시 상대 협주 에리어에 있는 카드 1장을 트래시 에리어에 놓는다.
  if (baseCode === 'BP01-037' && defender.concertoZone.length > 0) {
    const [discarded] = defender.concertoZone.splice(0, 1);
    addCardsToDropZone(defender, [discarded]);
    const desc = `상대의 협주 에너지 [${discarded.nameKr}] 카드를 트래시 에리어로 보냈습니다!`;
    newState = addLog(
      newState,
      `[트래시 이동] [반디의 군세 BP01-037 우세 효과] ${desc}`,
      'ACTION',
      attackerIndex
    );
    const eff: TriggeredEffectEvent = {
      id: `eff-bp01-037-${engineTick()}`,
      sourceCardName: card.nameKr,
      sourceCardArt: card.artUrl,
      effectType: 'DISCARD',
      title: '반디의 군세 — 【우세】 협주 파괴',
      description: desc,
      playerIndex: attackerIndex,
      timestamp: logTimestamp(),
    };
    triggeredEffects.push(eff);
    emitEffectFx(eff);
  }

  // BP01-039 폭주의 고릴라: 【우세】상대에게 데미지를 입힐 시 상대의 패를 무작위로 1장 상대 덱 맨 아래로 되돌린다.
  if (baseCode === 'BP01-039' && defender.hand.length > 0) {
    const randIdx = Math.floor(engineRandom() * defender.hand.length); // [WP6] 시드 난수
    const [returnedCard] = defender.hand.splice(randIdx, 1);
    if (returnedCard) {
      defender.actionDeck.push(returnedCard);
      // 공식 룰: 상대의 패에서 비공개로 덱 맨 아래로 되돌아가므로 카드 이름은 비공개 유지
      const desc = `상대의 패를 무작위로 1장 상대 덱 맨 아래로 되돌렸습니다!`;
      newState = addLog(
        newState,
        `[폭주의 고릴라 BP01-039 우세 효과] ${desc}`,
        'ACTION',
        attackerIndex
      );
      const eff: TriggeredEffectEvent = {
        id: `eff-bp01-039-${engineTick()}`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'DISCARD',
        title: '폭주의 고릴라 — 【우세】 패 덱 귀환',
        description: desc,
        playerIndex: attackerIndex,
        timestamp: logTimestamp(),
      };
      triggeredEffects.push(eff);
      emitEffectFx(eff);
    }
  }

  // BP01-041 크라운리스: 【우세】상대에게 데미지를 입힐 시 상대의 덱 위의 카드 3장을 트래시 에리어에 놓는다.
  if (baseCode === 'BP01-041' && defender.actionDeck.length > 0) {
    const milled = defender.actionDeck.splice(0, Math.min(3, defender.actionDeck.length));
    addCardsToDropZone(defender, milled);
    const desc = `상대의 덱 위에서 [${milled.map((c) => c.nameKr).join(', ')}] (${milled.length}장)을 트래시 에리어로 버렸습니다!`;
    newState = addLog(
      newState,
      `[트래시 이동] [크라운리스 BP01-041 우세 효과] ${desc}`,
      'ACTION',
      attackerIndex
    );
    const eff: TriggeredEffectEvent = {
      id: `eff-bp01-041-${engineTick()}`,
      sourceCardName: card.nameKr,
      sourceCardArt: card.artUrl,
      effectType: 'DISCARD',
      title: '크라운리스 — 【우세】 덱 밀링',
      description: desc,
      playerIndex: attackerIndex,
      timestamp: logTimestamp(),
    };
    triggeredEffects.push(eff);
    emitEffectFx(eff);
  }

  // BP01-043 애곡하는 아익스: 【우세】상대에게 데미지를 입힐 시 상대의 트래시 에리어에서 카드를 최대 2장까지 상대의 덱 맨 아래로 되돌린다.
  if (baseCode === 'BP01-043') {
    const actionDrops = defender.dropZone.filter((c) => c.kind === 'ACTION') as ActionCard[];
    if (actionDrops.length > 0) {
      const toReturn = actionDrops.slice(0, Math.min(2, actionDrops.length));
      for (const ret of toReturn) {
        const dIdx = defender.dropZone.findIndex((c) => c.id === ret.id);
        if (dIdx !== -1) {
          defender.dropZone.splice(dIdx, 1);
          defender.actionDeck.push(ret);
        }
      }
      const returnedNames = toReturn.map((c) => c.nameKr).join(', ');
      const desc = `상대의 트래시 에리어에서 [${returnedNames}] (${toReturn.length}장)을 상대 덱 맨 아래로 되돌렸습니다!`;
      newState = addLog(
        newState,
        `[애곡하는 아익스 BP01-043 우세 효과] ${desc}`,
        'ACTION',
        attackerIndex
      );
      const eff: TriggeredEffectEvent = {
        id: `eff-bp01-043-${engineTick()}`,
        sourceCardName: card.nameKr,
        sourceCardArt: card.artUrl,
        effectType: 'CANCEL',
        title: '애곡하는 아익스 — 【우세】 트래시 덱 귀환',
        description: desc,
        playerIndex: attackerIndex,
        timestamp: logTimestamp(),
      };
      triggeredEffects.push(eff);
      emitEffectFx(eff);
    }
  }

  return { newState, triggeredEffects };
}

