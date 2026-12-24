import { engineTick, engineTag, logTimestamp } from '../rng';
import { emitUpgradeFx, emitEffectFx } from '../fxSink';
import {
  GameState,
  ActionCard,
  CharacterCard,
  TriggeredEffectEvent,
  PendingChoice,
  EffectDrawAnimation,
} from '../../types/tcg';
import {
  getAllCardsInSlot,
  hasActiveCharacterSkill,
  slotHasCharacterSkill,
  playerHasCharacterSkill,
  isLeaderSkillCard,
  canPlayerUseActionCard,
  isNormalAttackCard,
  isComboDiscardBonusCard,
  isAerialCard,
  getEffectiveCardCost,
  getConcertoSonataBonusDamage,
  findEvolutionCard,
  findAllUpgradableCards,
  isIntroSkillCard,
  getIntroSkillTargetChar,
  doesCharMatchIntroTarget,
} from './cardRules';
import {
  spendConcertoCost,
  drawSingleCardFromDeck,
  clonePlayer,
  addCardsToHand,
  addCardsToDropZone,
  addCardsToConcertoZone,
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
  applyBossEchoHitEffects,
} from './damageAndPassives';
import { canPlayerExecuteCombo, canComboWithCard } from './clashAndJudgment';
import { executeEndPhase } from './turnLifecycle';
import { getCardEffect } from '../effects/cardEffectRegistry';

// 대결 공개 후 연격 단계 또는 턴 종료 단계로 이동
export function proceedAfterClashReveal(state: GameState): GameState {
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = {
    ...state,
    lastComboStrike: null,
    clashResult: null,
    clashInitialHp: null,
    battleStepEffects: [],
    players: [p0, p1],
  };

  // 대결 결과 확인 후, 생명력이 0 이하인 플레이어가 있다면 결착(게임 종료 피니시)으로 진입!
  if (p0.hp <= 0 || p1.hp <= 0) {
    return checkGameOver(newState);
  }

  // 대결 카드 슬롯 정리 (단, 사용한 카드는 액션 에리어에 이미 보존되어 있음)
  p0.clashCard = null;
  p0.clashCardReady = false;
  p1.clashCard = null;
  p1.clashCardReady = false;

  newState.players = [p0, p1];

  // 전투 데미지 결과 후 보류(deferred)되었던 효과 발동 화면들을 활성화!
  const allDeferred: PendingChoice[] = [];
  const seenChoiceIds = new Set<string>();

  for (const c of newState.deferredChoices || []) {
    if (!seenChoiceIds.has(c.id)) {
      seenChoiceIds.add(c.id);
      allDeferred.push(c);
    }
  }
  if (newState.deferredChoice && !seenChoiceIds.has(newState.deferredChoice.id)) {
    seenChoiceIds.add(newState.deferredChoice.id);
    allDeferred.push(newState.deferredChoice);
  }

  const existingQueue = newState.pendingChoiceQueue || [];
  const newQueueItems = allDeferred.filter(
    (c) => c.id !== newState.pendingChoice?.id && !existingQueue.some((q) => q.id === c.id)
  );

  if (!newState.pendingChoice && newQueueItems.length > 0) {
    const [first, ...rest] = newQueueItems;
    newState.pendingChoice = first;
    newState.pendingChoiceQueue = [...existingQueue, ...rest];
  } else if (newQueueItems.length > 0) {
    newState.pendingChoiceQueue = [...existingQueue, ...newQueueItems];
  }
  newState.deferredChoices = [];
  newState.deferredChoice = null;
  // 결과창이 닫히는 시점에 이번 대결의 첫 효과를 알림으로 표시
  // (예전: resolveClash에서 deferredEffectEvent = triggeredEffects[0]로 미뤄 두었다가 여기서 lastEffectEvent로 승격.
  //  같은 목록이 clashResult.triggeredEffects에 남아 있으므로 그 첫 항목을 그대로 사용)
  //  예전 화면은 알림을 보여 준 뒤 CLEAR_LAST_EFFECT_EVENT로 지웠기 때문에, 배틀 스텝에서 이미 본 효과도 여기서 한 번 더 표시됐다. 같은 동작 유지)
  const firstClashEffect = state.clashResult?.triggeredEffects?.[0];
  if (firstClashEffect) emitEffectFx(firstClashEffect);

  // 보류되었던 효과 드로우 활성화 (대결 판정 결과창이 닫힌 후 화면 겹침 없이 순차적으로 3D 드로우 실행)
  if (newState.deferredEffectDraws && newState.deferredEffectDraws.length > 0) {
    const [firstDraw, ...remainingDraws] = newState.deferredEffectDraws;
    newState.lastEffectDraw = firstDraw;
    newState.deferredEffectDraws = remainingDraws;
    newState.deferredEffectDraw = null;
  } else if (newState.deferredEffectDraw) {
    newState.lastEffectDraw = newState.deferredEffectDraw;
    newState.deferredEffectDraw = null;
  }

  return continuePostClashOrBattlePhase(newState);
}

// 대결 판정 종료 후 또는 보류된 효과/드로우 완료 후 연격 단계(COMBO_STEP) 또는 배틀 종료 스텝으로 진행하는 공통 헬퍼
export function continuePostClashOrBattlePhase(state: GameState): GameState {
  let newState = { ...state };

  // 0. 어느 한 쪽의 생명력이 0 이하이거나 이미 GAME_OVER 상태라면 즉시 결착(GAME_OVER) 확정 (연격 단계 진입 원천 차단!)
  if (
    newState.phase === 'GAME_OVER' ||
    newState.players[0].hp <= 0 ||
    newState.players[1].hp <= 0
  ) {
    return checkGameOver(newState);
  }

  // 1. 보류된 선택지나 효과 드로우가 아직 남아있다면 먼저 처리 대기
  if (newState.pendingChoice || newState.lastEffectDraw) {
    return newState;
  }
  if (newState.pendingChoiceQueue && newState.pendingChoiceQueue.length > 0) {
    const [nextChoice, ...rest] = newState.pendingChoiceQueue;
    newState.pendingChoice = nextChoice;
    newState.pendingChoiceQueue = rest;
    return newState;
  }
  if (newState.deferredEffectDraws && newState.deferredEffectDraws.length > 0) {
    const [firstDraw, ...remainingDraws] = newState.deferredEffectDraws;
    newState.lastEffectDraw = firstDraw;
    newState.deferredEffectDraws = remainingDraws;
    newState.deferredEffectDraw = null;
    return newState;
  }

  // 2. 만약 CLASH_REVEAL 상태이고 clashResult가 이미 닫힌 상태라면 연격 단계 또는 배틀 종료 스텝으로 진행
  if (newState.phase === 'CLASH_REVEAL' && !newState.clashResult) {
    const p0State = newState.players[0];
    const p1State = newState.players[1];
    const p0HasComboPerm = Boolean(p0State.comboUnlimited) || (p0State.comboCount ?? 0) > 0;
    const p1HasComboPerm = Boolean(p1State.comboUnlimited) || (p1State.comboCount ?? 0) > 0;

    if (p0HasComboPerm || p1HasComboPerm) {
      const comboPlayerIdx: 0 | 1 = p0HasComboPerm ? 0 : 1;
      const comboPlayer = newState.players[comboPlayerIdx];

      newState.phase = 'COMBO_STEP';
      newState = addLog(
        newState,
        `⚡ ${comboPlayer.name}의 [연격 단계(Combo Step)] 돌입! ${
          comboPlayer.comboUnlimited
            ? '적색 승리: 연속 연격 무제한 가능!'
            : `남은 연격 횟수: ${comboPlayer.comboCount}회`
        }`,
        'ACTION',
        comboPlayerIdx
      );
      return newState;
    } else {
      p0State.comboCount = 0;
      p0State.comboUnlimited = false;
      p1State.comboCount = 0;
      p1State.comboUnlimited = false;
      newState.players = [p0State, p1State];
      newState.phase = 'COMBO_STEP';
      newState = addLog(
        newState,
        `배틀이 종료되었습니다. 우측의 [턴 종료] 버튼을 눌러 턴을 마치세요.`,
        'ACTION',
        newState.activePlayerIndex
      );
      return newState;
    }
  }

  return newState;
}

// ==========================================
// 7. 연격 단계 (COMBO_STEP - 공식 룰 604.1.3)
// ==========================================

export function executeComboAttack(
  state: GameState,
  playerIndex: 0 | 1,
  cardId: string,
  spentConcertoIds?: string[],
  discardForBonusDmgId?: string,
  swapSupportSlot?: 'leftSupport' | 'rightSupport'
): { success: boolean; newState: GameState; error?: string } {
  if (state.pendingChoice) {
    return { success: false, newState: state, error: '진행 중인 효과 선택을 먼저 완료해야 합니다.' };
  }
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let player = playerIndex === 0 ? p0 : p1;
  const opponent = playerIndex === 0 ? p1 : p0;

  if (!player.comboUnlimited && player.comboCount <= 0) {
    return { success: false, newState: state, error: '남은 연격 횟수가 없습니다.' };
  }

  const card = player.hand.find((c) => c.id === cardId);
  if (!card) {
    return { success: false, newState: state, error: '패에 카드가 없습니다.' };
  }

  if (card.color !== 'RED') {
    return { success: false, newState: state, error: '연격 단계에서는 빨간색(RED) 카드만 사용할 수 있습니다.' };
  }

  // 전용 카드 및 에코 중복 조건 검증
  const cardUsage = canPlayerUseActionCard(player.slots, card, player.actionArea);
  if (!cardUsage.canUse) {
    return {
      success: false,
      newState: state,
      error: cardUsage.reason || '이 카드는 사용할 수 없습니다.',
    };
  }

  // 유효 코스트 계산 (SD01-016 북풍의 소용돌이 적색 코스트 페널티 반영)
  const effectiveCost = getEffectiveCardCost(player, card);

  if (player.concertoZone.length < effectiveCost) {
    return {
      success: false,
      newState: state,
      error: `비용이 부족합니다 (필요 협주: ${effectiveCost}, 보유: ${player.concertoZone.length}).`,
    };
  }

  // 비용 지불: 에코 카드 보존 우선 소모
  spendConcertoCost(player, effectiveCost, spentConcertoIds);

  // 패에서 액션 에리어로 배치 (공식 룰 604.1.3.2)
  player.hand = player.hand.filter((c) => c.id !== cardId);
  if (!(player.actionArea || []).some((c) => c.id === card.id)) {
    player.actionArea = [...(player.actionArea || []), card];
  }

  // 콤보 횟수 차감: 무제한이 아닐 때만 1회 차감
  if (!player.comboUnlimited) {
    player.comboCount -= 1;
  }

  let newState: GameState = { ...state, players: [p0, p1] };
  let introBonusDmg = 0;
  let comboSwappedFrom: CharacterCard | undefined = undefined;
  let comboSwappedTo: CharacterCard | undefined = undefined;
  let comboEffectTitle: string | undefined = undefined;
  let comboEffectDesc: string | undefined = undefined;

  // 공식 Q&A Q8, Q9: 콤보 카드 발동 시점(변주 스킬 리더 교체 전)의 리더 슬롯 스킬 상태 기록
  // (SD02-005 Lv.2 금희가 리더일 때 사용한 적색 카드는 『【콤보】이 카드의 데미지 +1.』을 획득한 상태로 발동되며,
  //  백 포지션에서 리더로 교체되어 들어오는 경우에는 발동 시점에 리더가 아니었으므로 +1 효과를 받지 않음)
  const leaderCardsBeforeCombo = getAllCardsInSlot(player.slots.leader);

  // ==========================================
  // <변주 스킬> 9종 공통 리더 교체 & 고유 변주 효과 처리
  // 공식 텍스트: "【콤보】자신의 리더를 교체한다. 「캐릭터명」이(가) 교체될 경우, [효과]."
  // ★ 대상 캐릭터가 이미 리더(Leader) 자리에 있는 경우에도 후열(백) 캐릭터와 정상 교체되며,
  //   리더에서 후열로 교체된 것 역시 「캐릭터명」이 교체된 것이므로 변주 추가 효과가 정상 발동됩니다!
  // ★ 단, SD02-010 「용을 타고 하늘로 향해」 【배틀】 효과로 이번 턴 리더 교체 불가 상태일 경우(공식 Q&A Q9),
  //   리더는 교체하지 않고(추가 변주 효과 미발동) 콤보 공격을 진행합니다.
  // ==========================================
  if (isIntroSkillCard(card)) {
    const introTargetName = getIntroSkillTargetChar(card);
    let chosenSupportKey: 'leftSupport' | 'rightSupport' | null = null;

    if (!player.actionFlags.leaderSwapLockedThisTurn) {
      if (swapSupportSlot && player.slots[swapSupportSlot]) {
        chosenSupportKey = swapSupportSlot;
      } else {
        const matchedSupport = (['leftSupport', 'rightSupport'] as const).find((k) =>
          doesCharMatchIntroTarget(player.slots[k], introTargetName)
        );
        if (matchedSupport && player.slots[matchedSupport]) {
          chosenSupportKey = matchedSupport;
        } else {
          // 대상 캐릭터가 이미 리더 자리에 있는 경우: 백(후열 서포터) 캐릭터와 교체!
          chosenSupportKey = player.slots.leftSupport ? 'leftSupport' : player.slots.rightSupport ? 'rightSupport' : null;
        }
      }
    } else {
      comboEffectTitle = `【콤보】 리더 교체 불가 (${card.nameKr})`;
      comboEffectDesc = `이번 턴 [용을 타고 하늘로 향해]의 효과로 리더를 교체할 수 없어 리더를 유지한 채 공격합니다.`;
    }

    let wasTargetSwapped = false;
    let prevMatched = false;
    let nextMatched = false;
    let swappedSlotAfter: 'leader' | 'leftSupport' | 'rightSupport' = 'leader';
    let swappedPrevLeader: CharacterCard | null = null;
    let swappedNextLeader: CharacterCard | null = null;

    if (chosenSupportKey && player.slots[chosenSupportKey]) {
      const prevLeader = player.slots.leader;
      const nextLeader = player.slots[chosenSupportKey]!;
      player.slots.leader = nextLeader;
      player.slots[chosenSupportKey] = prevLeader;

      prevMatched = doesCharMatchIntroTarget(prevLeader, introTargetName);
      nextMatched = doesCharMatchIntroTarget(nextLeader, introTargetName);
      wasTargetSwapped = prevMatched || nextMatched;
      swappedSlotAfter = nextMatched ? 'leader' : chosenSupportKey;
      swappedPrevLeader = prevLeader;
      swappedNextLeader = nextLeader;
      comboSwappedFrom = prevLeader;
      comboSwappedTo = nextLeader;
      comboEffectTitle = `【콤보】 리더 교체! [${prevLeader.nameKr}] ➔ [${nextLeader.nameKr}]`;
      comboEffectDesc = `변주 스킬 [${card.nameKr}] 효과로 리더를 [${prevLeader.nameKr}]에서 [${nextLeader.nameKr}](으)로 교체했습니다!`;

      newState.players[playerIndex] = player;
    }

    const newLeaderName = player.slots.leader.characterName || player.slots.leader.nameKr;

    // 1. 도약의 불빛 [SD01-009] (치샤) / 2. 반룡의 빛 [SD02-009] (금희): 교체 시 데미지 +2
    if (card.code === 'SD01-009' || card.code === 'SD02-009') {
      if (wasTargetSwapped) {
        introBonusDmg += 2;
        comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 변주 보너스로 이 카드의 데미지가 +2 증가했습니다!`;
      }
      newState = addLog(
        newState,
        player.actionFlags.leaderSwapLockedThisTurn
          ? `[${card.nameKr} ${card.code} 변주 효과] 이번 턴 리더 교체 불가 상태로 인해 리더를 교체하지 않습니다.`
          : `[${card.nameKr} ${card.code} 변주 효과] 리더를 [${newLeaderName}](으)로 교체했습니다!${wasTargetSwapped ? ' (변주 효과: 데미지 +2)' : ''}`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: player.actionFlags.leaderSwapLockedThisTurn ? '리더 교체 불가' : '리더 교체' }
      );
    }

    // 3. 팔천의 춘추 [BP01-046] (카멜리아): 「카멜리아」가 리더로 교체된 경우에만 레벨업! (공식 텍스트 규정)
    if (card.code === 'BP01-046') {
      const isCamellyaSwappedToLeader = nextMatched && doesCharMatchIntroTarget(player.slots.leader, '카멜리아');
      if (isCamellyaSwappedToLeader) {
        comboEffectDesc = `리더를 [카멜리아]로 교체하고 즉시 레벨업 효과를 발동합니다!`;
        const curCam = player.slots.leader;
        if (curCam && doesCharMatchIntroTarget(curCam, '카멜리아')) {
          const upgradableCams = findAllUpgradableCards(player.characterDeck, curCam);
          if (upgradableCams.length > 0) {
            if (player.isAi) {
              const nextCam = findEvolutionCard(player.characterDeck, curCam) || upgradableCams[0];
              player.characterDeck = player.characterDeck.filter((c) => c.id !== nextCam.id);
              const prevUnder = curCam.underlyingCards || [];
              player.slots.leader = {
                ...nextCam,
                underlyingCards: [...prevUnder, { ...curCam, underlyingCards: undefined }],
              };
              comboSwappedTo = player.slots.leader;
              emitUpgradeFx({
                id: `upgrade-${engineTick()}-${engineTag()}`,
                playerIndex,
                playerName: player.name,
                character: { ...nextCam },
                previousLevel: curCam.level as 0 | 1 | 2,
                newLevel: nextCam.level as 1 | 2,
                slotName: 'leader',
              });
              newState.players[playerIndex] = player;
              newState = applyCharacterEvolutionSkills(newState, playerIndex, 'leader', nextCam, curCam, false);
              player = { ...newState.players[playerIndex] };
            } else {
              const upgradeChoice: PendingChoice = {
                id: `choice-${engineTick()}-${engineTag()}`,
                playerIndex,
                title: '팔천의 춘추 — 카멜리아 레벨업 대상 선택',
                sourceCardName: '팔천의 춘추 [BP01-046]',
                sourceCardArt: card.artUrl,
                description: `[카멜리아]가 리더로 교체되었습니다! 캐릭터 덱에서 [카멜리아](현재 Lv.${curCam.level}) 위에 겹쳐 레벨업할 카드를 직접 선택하세요.`,
                revealedCards: upgradableCams,
                minSelect: 1,
                maxSelect: 1,
                onResolveType: 'SELECT_EFFECT_UPGRADE',
                targetSlot: 'leader',
              };
              newState = queueChoice(newState, upgradeChoice, false);
            }
          }
        }
      }
      newState = addLog(
        newState,
        `[팔천의 춘추 BP01-046 변주 효과] 리더를 [${newLeaderName}](으)로 교체했습니다!${
          isCamellyaSwappedToLeader
            ? ' (카멜리아 리더 교체 진입: 레벨업 발동)'
            : prevMatched
            ? ' (카멜리아가 서포터로 이동하여 레벨업은 발동하지 않습니다. 공식 룰: 「카멜리아」가 리더로 교체된 경우에만 레벨업)'
            : ''
        }`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '리더 교체&진화' }
      );
    }

    // 4. 계발 [BP01-054] (파수인): 파수인이 교체될 경우 생명력 1pt 회복 (공식 Q&A Q7: 생명력 상한 없음)
    if (card.code === 'BP01-054') {
      if (wasTargetSwapped) {
        const prevHp = player.hp;
        player.hp = player.hp + 1;
        const actualHealed = player.hp - prevHp;
        comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 생명력(HP)을 +1 회복했습니다! (현재 HP: ${player.hp}/${player.maxHp})`;
        if (actualHealed > 0) {
          newState = recordHpChange(
            newState,
            playerIndex,
            'HEAL',
            actualHealed,
            prevHp,
            player.hp,
            '[계발 BP01-054] 파수인 교체 회복 효과',
            '계발 [BP01-054]',
            card.artUrl
          );
        }
        emitEffectFx({
          id: `eff-bp054-heal-${engineTick()}`,
          sourceCardName: '계발 [BP01-054]',
          sourceCardArt: card.artUrl,
          effectType: 'HEAL',
          title: '계발 [BP01-054] 변주 회복!',
          description: `「파수인」이 교체되어 생명력(HP)을 +1 회복했습니다! (현재 HP: ${player.hp}/${player.maxHp})`,
          playerIndex,
          timestamp: logTimestamp(),
        });
      }
      newState = addLog(
        newState,
        `[계발 BP01-054 변주 효과] 리더를 [${newLeaderName}](으)로 교체${wasTargetSwapped ? `하고 생명력을 +1 회복했습니다! (현재 HP: ${player.hp}/${player.maxHp})` : '했습니다!'}`,
        wasTargetSwapped ? 'HEAL' : 'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, amount: wasTargetSwapped ? 1 : undefined, effectTag: '리더 교체&회복' }
      );
      if (wasTargetSwapped) {
        newState.players[playerIndex] = player;
        newState = triggerShorekeeperHealPassive(newState, playerIndex, player);
        player = newState.players[playerIndex];
      }
    }

    // 5. 양들의 도움 [BP01-063] (앙코): 앙코가 교체될 경우 트래시에서 <변주 스킬> 외의 앙코 적색 카드 1장 패에 추가
    if (card.code === 'BP01-063') {
      if (wasTargetSwapped) {
        comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 트래시에서 [앙코] 적색 카드를 회수합니다!`;
        const eligibleRedAnke = player.dropZone.filter(
          (c) =>
            c.kind === 'ACTION' &&
            (c as ActionCard).characterExclusive?.includes('앙코') &&
            (c as ActionCard).color === 'RED' &&
            !isIntroSkillCard(c as ActionCard)
        ) as ActionCard[];

        if (eligibleRedAnke.length > 0) {
          if (player.isAi) {
            let targetAnke = eligibleRedAnke[0];
            if (player.name !== 'LEGACY_AI' && eligibleRedAnke.length > 1) {
              const scoreAnkeRed = (c: ActionCard): number => {
                const bCode = (c.code || '').split('_')[0];
                if (bCode === 'BP01-062') return 105;
                if (bCode === 'BP01-060') return 95;
                if (bCode === 'BP01-059') return 85;
                if (bCode === 'BP01-061') return 80;
                if (bCode === 'TP01-003') return player.hasDominance ? 75 : 50;
                return (c.damage || 0) * 15 + (c.speed || 0);
              };
              targetAnke = [...eligibleRedAnke].sort((a, b) => scoreAnkeRed(b) - scoreAnkeRed(a))[0];
            }
            const redAnkeIdx = player.dropZone.findIndex((c) => c.id === targetAnke.id);
            if (redAnkeIdx !== -1) {
              const [reclaimed] = player.dropZone.splice(redAnkeIdx, 1);
              addCardsToHand(player, [reclaimed as ActionCard]);
              comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 트래시에서 [${reclaimed.nameKr}]을(를) 패에 회수했습니다!`;
              newState = addLog(
                newState,
                `[트래시 회수] [양들의 도움 BP01-063 효과] 트래시 에리어에서 [${reclaimed.nameKr}]을(를) 패에 회수했습니다!`,
                'ACTION',
                playerIndex,
                { cardArt: reclaimed.artUrl, cardName: reclaimed.nameKr, effectTag: '트래시 회수' }
              );
            }
          } else {
            const recoverChoice: PendingChoice = {
              id: `choice-${engineTick()}-${engineTag()}`,
              playerIndex,
              title: '양들의 도움 — 앙코 적색 카드 회수',
              sourceCardName: '양들의 도움 [BP01-063]',
              sourceCardArt: card.artUrl,
              description: '트래시 에리어에서 <변주 스킬> 외의 [앙코] 적색 카드 1장을 선택하여 패에 추가하세요.',
              revealedCards: eligibleRedAnke,
              sourceZone: 'DROP',
              minSelect: 0,
              maxSelect: 1,
              onResolveType: 'RECOVER_FROM_DROP',
            };
            newState = queueChoice(newState, recoverChoice, false);
          }
        }
      }
      newState = addLog(
        newState,
        `[양들의 도움 BP01-063 변주 효과] 리더를 [${newLeaderName}](으)로 교체했습니다!${wasTargetSwapped ? ' (앙코 적색 카드 회수 발동)' : ''}`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '리더 교체&회수' }
      );
    }

    // 6. 숨결 [SD01-014] (양양) / 7. 차가운 눈꽃 [SD02-014] (산화): 교체 시 덱 위 1장 협주 에리어에 배치
    if (card.code === 'SD01-014' || card.code === 'SD02-014') {
      let chargedCard: ActionCard | null = null;
      if (wasTargetSwapped) {
        const charged = drawSingleCardFromDeck(player);
        if (charged) {
          chargedCard = charged;
          addCardsToConcertoZone(player, [charged]);
          comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 덱 위에서 [${charged.nameKr}]을(를) 협주 에리어에 충전했습니다! (협주: ${player.concertoZone.length}/10)`;
          if (!player.isAi) {
            const concertoInfoChoice: PendingChoice = {
              id: `choice-${engineTick()}-${card.code}-concerto`,
              playerIndex,
              title: `${card.nameKr} — 협주 에리어 배치 확인`,
              sourceCardName: `${card.nameKr} [${card.code}]`,
              sourceCardArt: card.artUrl,
              description: `【변주 효과 발동】 리더를 [${newLeaderName}](으)로 교체하고 덱 위의 [${charged.nameKr}] 카드가 협주 에리어에 배치되었습니다! (현재 협주 에리어: ${player.concertoZone.length}/10)`,
              revealedCards: [charged],
              minSelect: 0,
              maxSelect: 0,
              onResolveType: 'VIEW_ONLY',
              sourceZone: 'DECK',
            };
            newState = queueChoice(newState, concertoInfoChoice, false);
          }
        }
      }
      newState = addLog(
        newState,
        `[${card.nameKr} ${card.code} 변주 효과] 리더를 [${newLeaderName}](으)로 교체했습니다!${wasTargetSwapped && chargedCard ? ` [협주 충전] [${chargedCard.nameKr}]을(를) 협주 에리어에 충전했습니다! (현재 협주: ${player.concertoZone.length}/10)` : ''}`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '리더 교체&충전' }
      );
    }

    // 8. 진동 소리 [SD01-019 / SD02-019] (방랑자): 교체 시 카드 1장 드로우
    if (card.code === 'SD01-019' || card.code === 'SD02-019') {
      let drawnCard: ActionCard | null = null;
      if (wasTargetSwapped) {
        const drawn = drawSingleCardFromDeck(player);
        if (drawn) {
          drawnCard = drawn;
          addCardsToHand(player, [drawn]);
          comboEffectDesc = `리더를 [${newLeaderName}](으)로 교체하고 덱에서 [${drawn.nameKr}] 카드를 1장 드로우했습니다!`;
          if (!player.isAi) {
            const effectDrawObj: EffectDrawAnimation = {
              id: `eff-draw-${engineTick()}-wanderer`,
              playerIndex,
              cards: [drawn],
              sourceCardName: `${card.nameKr} [${card.code}]`,
              sourceCardArt: card.artUrl,
              nextPendingChoice: null,
            };
            newState = queueEffectDraw(newState, effectDrawObj);
          }
        }
      }
      newState = addLog(
        newState,
        `[진동 소리 ${card.code} 변주 효과] 리더를 [${newLeaderName}](으)로 교체했습니다!${wasTargetSwapped && drawnCard ? ` [효과 드로우] [${drawnCard.nameKr}]을(를) 드로우했습니다!` : ''}`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '리더 교체&드로우' }
      );
    }

    // 변주 스킬 효과 처리 직후 파수인 Lv.1 [BP01-008] 【교체】 효과 연쇄 발동
    if (swappedPrevLeader && swappedNextLeader) {
      newState.players[playerIndex] = player;
      newState = triggerShorekeeperSwitchSkill(newState, playerIndex, player, swappedPrevLeader, swappedNextLeader);
      player = newState.players[playerIndex];
    }
  }

  // 9. 복성재우 [BP01-071]: 덱 위 1장 협주 에리어에 배치
  // 공식 텍스트: "【콤보】이번 턴에 자신이 방금 사용한 카드가 <체공>인 경우, 자신의 덱 위의 카드 1장을 협주 에리어에 배치한다."
  if (card.code === 'BP01-071') {
    const prevActionCard = (player.actionArea && player.actionArea.length >= 2)
      ? player.actionArea[player.actionArea.length - 2]
      : null;
    const isAerial = isAerialCard(prevActionCard);

    if (isAerial) {
      const charged = drawSingleCardFromDeck(player);
      if (charged) {
        addCardsToConcertoZone(player, [charged]);
        comboEffectTitle = '【콤보】 협주 에너지 +1 충전!';
        comboEffectDesc = `직전 <체공> 카드 연계로 덱 위에서 [${charged.nameKr}]을(를) 협주 에리어에 충전했습니다.`;
        emitEffectFx({
          id: `eff-combo-bp071-${engineTick()}`,
          sourceCardName: '복성재우 [BP01-071]',
          sourceCardArt: card.artUrl,
          effectType: 'CHARGE',
          title: '복성재우 콤보 효과 발동!',
          description: `방금 사용한 <체공> 카드([${prevActionCard?.nameKr || '체공'}])의 연계로 덱 맨 위에서 협주 에너지 1장을 충전했습니다!`,
          playerIndex,
          timestamp: logTimestamp(),
        });
        if (!player.isAi) {
          const bp071InfoChoice: PendingChoice = {
            id: `choice-${engineTick()}-bp071-concerto`,
            playerIndex,
            title: '복성재우 — 협주 에리어 배치 확인',
            sourceCardName: '복성재우 [BP01-071]',
            sourceCardArt: card.artUrl,
            description: `【콤보 효과 발동】 방금 사용한 <체공> 카드([${prevActionCard?.nameKr || '체공'}]) 연계로 덱 위의 [${charged.nameKr}] 카드가 협주 에리어에 배치되었습니다! (현재 협주 에리어: ${player.concertoZone.length}/10)`,
            revealedCards: [charged],
            minSelect: 0,
            maxSelect: 0,
            onResolveType: 'VIEW_ONLY',
            sourceZone: 'DECK',
          };
          newState = queueChoice(newState, bp071InfoChoice, false);
        }
        newState = addLog(
          newState,
          `⚡ [복성재우 BP01-071 연격 효과 발동!] [협주 충전] 방금 사용한 카드가 <체공>(${prevActionCard?.nameKr || '체공'})이므로 덱 위에서 [${charged.nameKr}]을(를) 협주 에리어에 충전했습니다! (현재 협주: ${player.concertoZone.length}/10)`,
          'ACTION',
          playerIndex,
          { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '협주 충전' }
        );
      }
    } else if (prevActionCard) {
      newState = addLog(
        newState,
        `[복성재우 BP01-071 연격] 직전에 사용한 카드 [${prevActionCard.nameKr}]이(가) <체공> 카드가 아니므로 협주 충전이 발동하지 않았습니다. (체공 카드: 점프, 로프, 날개의 뜻·회피 등)`,
        'ACTION',
        playerIndex
      );
    }
  }

  // 10. 결말의 순환 [BP01-057] 변주 스킬 드로우 보너스
  if (isIntroSkillCard(card) && player.introSkillBonusDrawCount && player.introSkillBonusDrawCount > 0) {
    player.introSkillBonusDrawCount -= 1;
    const d = drawSingleCardFromDeck(player);
    if (d) {
      addCardsToHand(player, [d]);
      if (!player.isAi) {
        const effectDrawObj: EffectDrawAnimation = {
          id: `eff-draw-${engineTick()}-bp057-bonus`,
          playerIndex,
          cards: [d],
          sourceCardName: '결말의 순환 [BP01-057]',
          sourceCardArt: d.artUrl,
          nextPendingChoice: null,
        };
        newState = queueEffectDraw(newState, effectDrawObj);
      }
      newState = addLog(
        newState,
        `[효과 드로우] [결말의 순환 BP01-057 효과] <변주 스킬> 연격으로 덱에서 [${d.nameKr}]을(를) 드로우했습니다!`,
        'ACTION',
        playerIndex
      );
    }
  }

  // 대미지 계산
  let dmg = card.damage + introBonusDmg;

  // 0코스트 프리즘/후슈슈 에코 【협주】 시너지 데미지 보너스
  dmg += getConcertoSonataBonusDamage(player, card);

  // SD02-011 만물의 정화: 액션 에리어에 카드가 3장 이상 있을 경우 데미지 +3
  if (card.code === 'SD02-011' && (player.actionArea?.length || 0) >= 3) {
    dmg += 3;
    comboEffectTitle = '【콤보】 만물의 정화 보너스 발동!';
    comboEffectDesc = `액션 에리어 카드 3장 이상 조건 달성! 데미지 +3 증가!`;
  }

  // BP01-050 넝쿨의 춤: 액션 에리어에 일반 공격 카드가 2장 이상 있을 경우 데미지 +1
  if (card.code === 'BP01-050') {
    const normalAttackCount = (player.actionArea || []).filter(isNormalAttackCard).length;
    if (normalAttackCount >= 2) {
      dmg += 1;
      comboEffectTitle = '【콤보】 넝쿨의 춤 보너스 발동!';
      comboEffectDesc = `액션 에리어 <일반 공격> 2장 이상 조건 달성! 데미지 +1 증가!`;
    }
  }

  // BP01-055 근원의 추구·강공격: 자신의 생명력이 상대보다 많을 경우 이 카드의 데미지 +1
  if (card.code === 'BP01-055' && player.hp > opponent.hp) {
    dmg += 1;
  }

  // BP01-074 승천하는 용: 액션 에리어에 있는 카드 1장당 데미지 +1 & 이번 턴 연격 종료
  if (card.code === 'BP01-074') {
    dmg += Math.max(0, (player.actionArea?.length || 1) - 1);
    player.comboCount = 0;
    player.comboUnlimited = false;
  }

  // BP01-061 그늘이와 구름이: 이번 턴 연격 종료
  if (card.code === 'BP01-061') {
    player.comboCount = 0;
    player.comboUnlimited = false;
  }

  // BP01-065 / BP01-067 소리의 변화·강공격: 패 1장 버리고 데미지 +1
  if (isComboDiscardBonusCard(card)) {
    if (discardForBonusDmgId) {
      const idx = player.hand.findIndex((c) => c.id === discardForBonusDmgId);
      if (idx !== -1) {
        const [discarded] = player.hand.splice(idx, 1);
        addCardsToDropZone(player, [discarded]);
        dmg += 1;
        newState = addLog(newState, `[${card.nameKr} 콤보 효과] [트래시 이동] [${discarded.nameKr}]을(를) 버리고 데미지가 +1 증가했습니다!`, 'ACTION', playerIndex);
      }
    } else if (player.isAi && player.hand.length > 0) {
      // AI는 이번 연격에서 당장 쓸 수 없는 카드(비적색 또는 코스트 부족)가 있거나 킬각일 때만 버림
      const nonComboIdx = player.hand.findIndex(
        (c) => c.color !== 'RED' || !canPlayerUseActionCard(player.slots, c, player.actionArea).canUse
      );
      const shouldDiscardForLethal = opponent.hp <= dmg + 1 && opponent.hp > dmg;
      const targetDiscardIdx = nonComboIdx !== -1 ? nonComboIdx : shouldDiscardForLethal ? 0 : -1;
      if (targetDiscardIdx !== -1) {
        const [discarded] = player.hand.splice(targetDiscardIdx, 1);
        if (discarded) {
          addCardsToDropZone(player, [discarded]);
          dmg += 1;
          newState = addLog(newState, `[${card.nameKr} 콤보 효과] [트래시 이동] [${discarded.nameKr}]을(를) 버리고 데미지가 +1 증가했습니다!`, 'ACTION', playerIndex);
        }
      }
    }
  }

  const leaderCards = getAllCardsInSlot(player.slots.leader);

  // 금희 Lv.2 [SD02-005] 리더: 적색 카드가 『【콤보】이 카드의 데미지 +1.』 획득
  // 공식 Q&A Q8, Q9: 콤보 카드 사용 시점에 SD02-005가 리더였는지를 기준으로 판정!
  // (SD02-005를 리더 -> 백으로 교체 시 +1 적용되어 총 3pt, 백 -> 리더로 교체 시 +1 미적용되어 총 2pt)
  if (leaderCardsBeforeCombo.some((c) => c.code?.startsWith('SD02-005')) && card.color === 'RED') {
    dmg += 1;
  }

  // 치샤 Lv.2 [SD01-005]: 자신의 【리더 스킬】을 가진 【치샤】의 카드 데미지 +3 (필드 어디든 유효)
  const hasChixiaSd01005 = hasActiveCharacterSkill(player, (info) =>
    getAllCardsInSlot(info.card).some((c) => c.code?.startsWith('SD01-005'))
  );
  if (hasChixiaSd01005 && card.characterExclusive?.includes('치샤') && isLeaderSkillCard(card)) {
    dmg += 3;
  }

  // 앙코 Lv.0 [BP01-015] 리더: 매 턴 처음 사용한 앙코 기본 공격 데미지 +2 (【리더】 전용!)
  if (
    leaderCards.some((c) => c.code?.startsWith('BP01-015')) &&
    card.characterExclusive?.includes('앙코') &&
    isNormalAttackCard(card) &&
    !player.actionFlags.firstNormalAttackBonusUsed
  ) {
    dmg += 2;
    player.actionFlags.firstNormalAttackBonusUsed = true;
  } else if (card.characterExclusive?.includes('앙코') && isNormalAttackCard(card)) {
    player.actionFlags.firstNormalAttackBonusUsed = true;
  }

  // 앙코 Lv.2 [BP01-011]: 자신의 【앙코】 적색 카드 데미지 +1 (필드 어디든 유효)
  const hasAnkeBp01011 = hasActiveCharacterSkill(player, (info) =>
    getAllCardsInSlot(info.card).some((c) => c.code?.startsWith('BP01-011'))
  );
  if (hasAnkeBp01011 && card.characterExclusive?.includes('앙코') && card.color === 'RED') {
    dmg += 1;
  }

  // 카멜리아 Lv.2 [BP01-001] 리더: 자신의 【카멜리아】 적색 카드 데미지 +1
  if (leaderCards.some((c) => c.code?.startsWith('BP01-001')) && card.characterExclusive?.includes('카멜리아') && card.color === 'RED') {
    dmg += 1;
  }

  // 신규 확장팩(BP02+) 선언형 【콤보】 훅 실행
  const comboPlugin = getCardEffect(card.code);
  let forceTerminateCombo = false;
  if (comboPlugin?.onComboStep) {
    newState.players[playerIndex] = player;
    newState.players[playerIndex === 0 ? 1 : 0] = opponent;
    const hookRes = comboPlugin.onComboStep({
      state: newState,
      playerIndex,
      opponentIndex: playerIndex === 0 ? 1 : 0,
      card,
      currentDamage: dmg,
      discardForBonusDmgId,
    });
    newState = hookRes.state;
    if (hookRes.damageDelta) dmg = Math.max(0, dmg + hookRes.damageDelta);
    if (hookRes.terminateCombo) forceTerminateCombo = true;
  }
  if (forceTerminateCombo) {
    player.comboCount = 0;
    player.comboUnlimited = false;
  }

  // 피격자 데미지 보정 및 피격 플래그 적용 (BP01-001 +1, BP01-002 초회 -1, damageTakenThisTurn)
  const prevOppHp = opponent.hp;
  dmg = applyDamageWithLeaderModifiers(opponent, dmg, true);
  if (dmg > 0) {
    newState = recordHpChange(
      newState,
      playerIndex === 0 ? 1 : 0,
      'DAMAGE',
      dmg,
      prevOppHp,
      opponent.hp,
      `[${card.nameKr}] 연격 공격 대미지`,
      card.nameKr,
      card.artUrl
    );
  }

  newState.players[playerIndex] = player;
  newState.players[playerIndex === 0 ? 1 : 0] = opponent;
  const currentComboCount = Math.max(1, (player.actionArea || []).length - 1);
  const isLethal = opponent.hp <= 0;

  newState.lastComboStrike = {
    id: `combo-${engineTick()}-${engineTag()}`,
    attackerIndex: playerIndex,
    attackerName: player.slots.leader.characterName || player.name,
    card,
    damage: dmg,
    comboCount: currentComboCount,
    swappedFromLeader: comboSwappedFrom,
    swappedToLeader: comboSwappedTo,
    comboEffectTitle,
    comboEffectDesc,
    isLethal,
    defenderName: opponent.name,
    defenderHpBefore: prevOppHp,
    defenderHpAfter: opponent.hp,
    defenderMaxHp: opponent.maxHp || 20,
  };

  newState = addLog(
    newState,
    `[연격 공격 성공!] ${player.name}이(가) [${card.nameKr}](으)로 ${dmg}의 연격 피해를 입혔습니다!${
      player.comboUnlimited ? ' (무제한 연격 진행 중)' : ` (남은 연격: ${player.comboCount}회)`
    }`,
    'DAMAGE',
    playerIndex,
    {
      cardArt: card.artUrl,
      cardName: card.nameKr,
      amount: dmg,
      effectTag: '연격 피해',
    }
  );

  // 1코스트 보스 에코 5종 (BP01-035, BP01-037, BP01-039, BP01-041, BP01-043) 【우세】 데미지 적중 효과
  const bossEchoResult = applyBossEchoHitEffects(newState, playerIndex, player, opponent, card, dmg);
  newState = bossEchoResult.newState;
  if (bossEchoResult.triggeredEffects.length > 0 && !comboEffectTitle) {
    const firstEff = bossEchoResult.triggeredEffects[0];
    comboEffectTitle = `【우세】 ${firstEff.title}`;
    comboEffectDesc = firstEff.description;
  }

  // BP01-060 양치기 소녀의 길·강공격: 상대에게 데미지를 입힐 시, 자신의 리더가 「앙코」인 경우 카드 1장을 뽑는다.
  if (card.code === 'BP01-060' && slotHasCharacterSkill(player.slots.leader, '앙코') && dmg > 0) {
    const drawn = drawSingleCardFromDeck(player);
    if (drawn) {
      addCardsToHand(player, [drawn]);
      newState = addLog(
        newState,
        `[효과 드로우] [양치기 소녀의 길·강공격 BP01-060 효과] 상대에게 연격 피해를 입혀 덱에서 [${drawn.nameKr}]을(를) 드로우했습니다!`,
        'ACTION',
        playerIndex,
        { cardArt: card.artUrl, cardName: card.nameKr, effectTag: '카드 드로우' }
      );
      if (!player.isAi) {
        newState = queueEffectDraw(newState, {
          id: `eff-draw-${engineTick()}-bp060`,
          playerIndex,
          cards: [drawn],
          sourceCardName: card.nameKr,
          sourceCardArt: card.artUrl,
          nextPendingChoice: null,
        });
      }
    }
  }

  // 승패 확인 (치명타 연출은 유저가 데미지를 확인하고 연격 오버레이를 닫는 시점에 checkGameOver로 전환 위임)
  if (isLethal) {
    return { success: true, newState };
  }

  // 남은 콤보 가능 여부 확인
  // 연격 가능 횟수가 남아있거나(무제한 포함), 패에 비용을 지불하고 낼 수 있는 적색 카드가 남아있다면 연격 단계 유지!
  const canStillCombo =
    (player.comboUnlimited || player.comboCount > 0) && player.hand.some((c) => canComboWithCard(player, c));

  if (!canStillCombo) {
    if (player.isAi) {
      newState = addLog(
        newState,
        `[연격 단계 완료] ${player.name}이(가) 더 이상 사용할 수 있는 연격 카드가 없습니다.`,
        'ACTION',
        playerIndex
      );
    } else {
      // Human 유저:
      // 바로 checkHandOverflowOrEndTurn으로 턴을 넘겨버리지 않고 COMBO_STEP 상태를 유지하여
      // 화면에 [연격 카드 없음] 알림 팝업 모달이 떠서 유저가 확인 또는 즉시 턴 넘기기를 누를 수 있도록 함
      newState = addLog(
        newState,
        `[연격 단계 안내] ${player.name}의 패에 더 이상 사용할 수 있는 연격(적색) 카드가 없습니다.`,
        'ACTION',
        playerIndex
      );
    }
  }

  return { success: true, newState };
}

// ==========================================
// 7.5. 배틀 페이즈 종료 스텝 (Battle Phase End Step - 공식 룰 604.1.4)
// ==========================================
export function executeBattlePhaseEndStep(state: GameState): GameState {
  let preState = state;
  for (const pIdx of [0, 1] as const) {
    for (const ac of preState.players[pIdx].actionArea || []) {
      const bePlugin = getCardEffect(ac.code);
      if (bePlugin?.onBattlePhaseEnd) {
        preState = bePlugin.onBattlePhaseEnd({
          state: preState,
          playerIndex: pIdx,
          opponentIndex: pIdx === 0 ? 1 : 0,
          card: ac,
        });
      }
    }
  }
  state = preState;
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, players: [p0, p1] };

  // 1. 치샤 Lv.2 [BP01-025] 리더 배틀 종료 효과: 액션 에리어에 기본 공격 2장 이상 시 상대에게 3pt 피해
  for (let i = 0; i < 2; i++) {
    const pIdx = i as 0 | 1;
    const oppIdx = (i === 0 ? 1 : 0) as 0 | 1;
    const p = newState.players[pIdx];
    const opp = newState.players[oppIdx];

    const hasChixiaBp01025 = getAllCardsInSlot(p.slots.leader).some((c) => c.code?.startsWith('BP01-025'));
    const normalAttacksInAction = (p.actionArea || []).filter(isNormalAttackCard).length;

    if (hasChixiaBp01025 && normalAttacksInAction >= 2) {
      const prevHp = opp.hp;
      const dealt = applyDamageWithLeaderModifiers(opp, 3, true);
      newState.players[oppIdx] = opp;
      if (dealt > 0) {
        newState = recordHpChange(
          newState,
          oppIdx,
          'DAMAGE',
          dealt,
          prevHp,
          opp.hp,
          '[치샤 Lv.2 BP01-025] 배틀 종료 효과 피해',
          '치샤 Lv.2 [BP01-025]',
          p.slots.leader.artUrl
        );
        emitEffectFx({
          id: `eff-bp01-025-end-${engineTick()}`,
          playerIndex: pIdx,
          effectType: 'DAMAGE',
          title: '치샤 Lv.2 — 배틀 종료 효과',
          description: `액션 에리어에 기본 공격이 ${normalAttacksInAction}장 있어 상대 리더에게 ${dealt}pt 피해를 입혔습니다!`,
          sourceCardName: '치샤 Lv.2 [BP01-025]',
          sourceCardArt: p.slots.leader.artUrl,
          timestamp: logTimestamp(),
        });
      }
      newState = addLog(
        newState,
        `[치샤 Lv.2 BP01-025 배틀 종료 효과] 액션 에리어에 기본 공격 카드가 ${normalAttacksInAction}장 있어 상대에게 ${dealt}pt 추가 피해를 입혔습니다!`,
        'DAMAGE',
        pIdx,
        { amount: dealt, effectTag: '배틀 종료 피해' }
      );
      if (opp.hp <= 0) {
        return checkGameOver(newState);
      }
    }
  }

  // 1.5. 앙코 Lv.1 [BP01-014] 배틀 페이즈 종료 효과: 적색 카드에 패배한 경우 예약된 반격 피해 적용
  for (let i = 0; i < 2; i++) {
    const pIdx = i as 0 | 1;
    const oppIdx = (i === 0 ? 1 : 0) as 0 | 1;
    const p = newState.players[pIdx];
    const opp = newState.players[oppIdx];

    if (p.ankePendingRetaliationDmg && p.ankePendingRetaliationDmg > 0) {
      const rawDmg = p.ankePendingRetaliationDmg;
      p.ankePendingRetaliationDmg = 0;
      const prevHp = opp.hp;
      const dealt = applyDamageWithLeaderModifiers(opp, rawDmg, true);
      newState.players[pIdx] = p;
      newState.players[oppIdx] = opp;
      if (dealt > 0) {
        newState = recordHpChange(
          newState,
          oppIdx,
          'DAMAGE',
          dealt,
          prevHp,
          opp.hp,
          '[앙코 Lv.1 BP01-014] 배틀 페이즈 종료 반격 피해',
          '앙코 Lv.1 [BP01-014]',
          p.slots.leader.artUrl
        );
        emitEffectFx({
          id: `eff-bp01-014-retaliate-${engineTick()}`,
          playerIndex: pIdx,
          effectType: 'DAMAGE',
          title: '앙코 Lv.1 — 배틀 종료 반격',
          description: `적색 카드에 패배한 반격으로 상대에게 ${dealt}pt 피해를 입혔습니다!`,
          sourceCardName: '앙코 Lv.1 [BP01-014]',
          sourceCardArt: p.slots.leader.artUrl,
          timestamp: logTimestamp(),
        });
      }
      newState = addLog(
        newState,
        `[앙코 Lv.1 BP01-014 반격] 배틀 페이즈 종료 시 적색 카드에 패배한 반격으로 상대에게 ${dealt}pt 피해를 입혔습니다!`,
        'DAMAGE',
        pIdx,
        { amount: dealt, effectTag: '반격 데미지' }
      );
      if (opp.hp <= 0) {
        return checkGameOver(newState);
      }
    }
  }

  // 2. 날개의 뜻·회피 [BP01-069] 배틀 페이즈 종료 효과:
  // 공식 텍스트: "【각 배틀 페이즈 종료 시】자신의 리더가 「양양」인 경우, 1 COST를 지불하여 이 카드를 패에 추가 가능."
  // 중요: 공식 룰상 이번 턴 배틀 페이즈에 사용하여 '액션 에리어(actionArea)'에 전개된 카드만 회수 가능! (트래시에 미리 가 있던 카드는 대상 아님)
  for (let i = 0; i < 2; i++) {
    const pIdx = i as 0 | 1;
    const p = newState.players[pIdx];
    const hasYangyangLeader = slotHasCharacterSkill(p.slots.leader, '양양');
    p.actionArea = p.actionArea || [];
    const wingCard = p.actionArea.find((c) => c.code === 'BP01-069');

    if (hasYangyangLeader && wingCard && p.concertoZone.length >= 1) {
      if (p.isAi) {
        if (p.hand.length < 8 && p.concertoZone.length >= 2) {
          spendConcertoCost(p, 1);
          const aIdx = p.actionArea.findIndex((c) => c.id === wingCard.id || c.code === 'BP01-069');
          if (aIdx !== -1) {
            p.actionArea.splice(aIdx, 1);
          }
          addCardsToHand(p, [wingCard as ActionCard]);
          newState = addLog(
            newState,
            `[날개의 뜻·회피 BP01-069 배틀 페이즈 종료 효과] 1 COST를 지불하고 액션 에리어의 [날개의 뜻·회피]를 패로 회수했습니다!`,
            'ACTION',
            pIdx,
            { cardName: wingCard.nameKr, cardArt: wingCard.artUrl, effectTag: '패 회수' }
          );
        }
      } else {
        // Human 유저: 1 COST로 지불할 협주 카드 직접 선택 모달 띄우기 (공식 룰: 비용으로 소모할 협주 카드는 플레이어가 직접 선택)
        const choice: PendingChoice = {
          id: `choice-${engineTick()}-wing-recover-${pIdx}`,
          playerIndex: pIdx,
          title: '날개의 뜻·회피 — 협주 코스트 지불 및 패 회수',
          sourceCardName: '날개의 뜻·회피 [BP01-069]',
          sourceCardArt: wingCard.artUrl,
          description: '【배틀 페이즈 종료 효과】1 COST로 지불할 협주 에리어의 카드 1장을 선택하세요.\n선택한 협주 카드를 트래시로 보내고 이번 배틀에 사용한 [날개의 뜻·회피]를 패로 회수합니다.\n(회수를 원치 않으시면 0장 선택 상태로 넘어가기를 누르세요.)',
          revealedCards: [...p.concertoZone],
          minSelect: 0,
          maxSelect: 1,
          onResolveType: 'RECOVER_BP01_069',
          sourceZone: 'CONCERTO',
        };
        newState = queueChoice(newState, choice, false);
      }
    }
  }

  // 3. 타오르는 넝쿨의 춤 [TP01-002]: 【각 배틀 페이즈 종료 시】 이 카드가 액션 에리어에 있으면
  //    트래시의 「넝쿨의 춤」(BP01-050) 1장을 패에 추가할 수 있다 (선택)
  for (let i = 0; i < 2; i++) {
    const pIdx = i as 0 | 1;
    const p = newState.players[pIdx];
    const burningVine = (p.actionArea || []).find((c) => (c.code || '').split('_')[0] === 'TP01-002');
    const vines = p.dropZone.filter((c) => c.kind === 'ACTION' && (c.code || '').split('_')[0] === 'BP01-050') as ActionCard[];
    if (!burningVine || vines.length === 0) continue;

    if (p.isAi) {
      if (p.hand.length < 8) {
        const [vine] = vines;
        p.dropZone = p.dropZone.filter((c) => c.id !== vine.id);
        addCardsToHand(p, [vine]);
        newState = addLog(
          newState,
          `[타오르는 넝쿨의 춤 TP01-002 배틀 페이즈 종료 효과] 트래시에서 [넝쿨의 춤]을 패에 추가했습니다!`,
          'ACTION',
          pIdx,
          { cardName: vine.nameKr, cardArt: vine.artUrl, effectTag: '패 회수' }
        );
      }
    } else {
      newState = queueChoice(
        newState,
        {
          id: `choice-${engineTick()}-tp01-002-${pIdx}`,
          playerIndex: pIdx,
          title: '타오르는 넝쿨의 춤 — 「넝쿨의 춤」 회수',
          sourceCardName: '타오르는 넝쿨의 춤 [TP01-002]',
          sourceCardArt: burningVine.artUrl,
          description: '【배틀 페이즈 종료 효과】 트래시 에리어의 「넝쿨의 춤」 1장을 패에 추가할 수 있습니다.\n(원치 않으시면 0장 선택 상태로 넘어가기를 누르세요.)',
          revealedCards: vines,
          minSelect: 0,
          maxSelect: 1,
          onResolveType: 'RECOVER_FROM_DROP',
          sourceZone: 'DROP',
          endTurnAfterResolve: true,
        },
        false
      );
    }
  }

  // 공식 룰 【우세】 갱신: 이번 턴 배틀 페이즈가 종료될 때 다음 턴을 위한 우세 상태를 판정 결과에 따라 갱신
  if (newState.lastClashWinnerIndex !== undefined && newState.lastClashWinnerIndex !== null) {
    const wIdx = newState.lastClashWinnerIndex;
    if (wIdx === 0 || wIdx === 1) {
      newState.players[0].hasDominance = wIdx === 0;
      newState.players[1].hasDominance = wIdx === 1;
    } else if (wIdx === -1) {
      newState.players[0].hasDominance = false;
      newState.players[1].hasDominance = false;
    }
  }

  // 만약 선택 효과(날개의 뜻 회수 등)가 대기 중이라면 해당 선택 완료 후 턴 종료로 넘어가도록 대기
  if (newState.pendingChoice) {
    return newState;
  }

  return checkHandOverflowOrEndTurn(newState);
}

export function finishComboStep(state: GameState, playerIndex: 0 | 1): GameState {
  if (state.pendingChoice) return state;
  const p0 = clonePlayer(state.players[0]);
  const p1 = clonePlayer(state.players[1]);
  let newState: GameState = { ...state, lastComboStrike: null, players: [p0, p1] };
  const p = newState.players[playerIndex];

  p.comboCount = 0;
  p.comboUnlimited = false;
  newState.players[playerIndex] = p;
  newState = addLog(newState, `${p.name}이(가) 연격 단계를 마쳤습니다.`, 'ACTION', playerIndex);

  return executeBattlePhaseEndStep(newState);
}

// ==========================================
// 8. 패 상한 및 턴 종료 (END_PHASE - 공식 룰 605.1)
// ==========================================

export function checkHandOverflowOrEndTurn(state: GameState): GameState {
  return executeEndPhase(state);
}

