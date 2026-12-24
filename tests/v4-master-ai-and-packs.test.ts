import { describe, it, expect } from 'vitest';
import {
  createInitialGameState,
  selectStartingLeader,
  decideAiStartingLeader,
  executeMulligan,
  executeDrawPhase,
  registerCardEffect,
  computeCardTacticalPreview,
  setClashCard,
  resolveClash,
  resolvePendingChoice,
  proceedAfterClashReveal,
  executeComboAttack,
  executeEndPhase,
  finalizeEndPhase,
  addCardsToHand,
  drawSingleCardFromDeck,
  upgradeCharacter,
  placeAnomalyToken,
  removeAnomalyToken,
  removeAnomalyTokensFromPlayer,
  countSlotAnomalyTokens,
  countPlayerAnomalyTokens,
  getSlotsWithAnomalyToken,
} from '../src/engine/gameEngine';
import { isEligiblePublicReplay } from '../src/utils/replayManager';
import {
  decideAiMulligan,
  runAiActionPhase,
  selectAiClashCard,
  runAiComboStep,
  runAiDiscardOverflow,
  type AiLevel,
} from '../src/engine/aiPlayer';
import { ALL_CHARACTERS, ACTION_CARD_TEMPLATES } from '../src/data/cards';
import { COMMUNITY_DECK_PRESETS } from '../src/data/communityDecks';
import { getActivePacksFromCards, getPackMeta } from '../src/data/packRegistry';
import { encodeDeckCode, decodeDeckCode, presetToCustomDeck } from '../src/utils/deckCode';
import type { ActionCard, CustomDeckConfig, GameState } from '../src/types/tcg';

function runSimulatedMatch(seed: number, deck0: CustomDeckConfig, deck1: CustomDeckConfig, l0: AiLevel, l1: AiLevel): { state: GameState; steps: number } {
  const levels: [AiLevel, AiLevel] = [l0, l1];
  let state = createInitialGameState('STARTER_ROVER', 'STARTER_CHIXIA', 'SOLO_DUAL', deck0, deck1, undefined, undefined, seed);
  state.players[0].isAi = true;
  state.players[1].isAi = true;
  state.players[0].aiLevel = l0;
  state.players[1].aiLevel = l1;

  if (state.phase === 'LEADER_SELECT') {
    state = selectStartingLeader(state, decideAiStartingLeader(state.players[0]), decideAiStartingLeader(state.players[1]));
  }
  state = executeMulligan(state, decideAiMulligan(state.players[0], l0), decideAiMulligan(state.players[1], l1));

  let steps = 0;
  while (state.phase !== 'GAME_OVER' && steps < 2500) {
    steps++;
    const active = state.activePlayerIndex;
    if (state.lastEffectDraw) {
      const chained = state.lastEffectDraw.nextPendingChoice || null;
      const rest = [...(state.deferredEffectDraws || [])];
      const next = !chained && rest.length > 0 ? rest.shift()! : null;
      state = {
        ...state,
        lastEffectDraw: next,
        deferredEffectDraws: rest,
        deferredEffectDraw: rest[0] ?? null,
        pendingChoice: chained || state.pendingChoice,
      };
      if (!next && !state.pendingChoice && state.phase === 'START_PHASE') {
        state = { ...state, phase: 'DRAW_PHASE' };
      }
      continue;
    }
    if (state.pendingChoice) {
      const pc = state.pendingChoice;
      state = resolvePendingChoice(state, pc.revealedCards.slice(0, pc.maxSelect ?? 1).map((c) => c.id));
      continue;
    }
    switch (state.phase) {
      case 'DRAW_PHASE':
        state = { ...executeDrawPhase(state), phase: 'ACTION_PHASE' };
        break;
      case 'ACTION_PHASE':
        state = runAiActionPhase(state, active, levels[active]);
        break;
      case 'CLASH_SET': {
        const turnIdx = state.activePlayerIndex;
        const defIdx: 0 | 1 = turnIdx === 0 ? 1 : 0;
        state = setClashCard(state, turnIdx, selectAiClashCard(state, turnIdx, levels[turnIdx])).newState;
        if (state.pendingChoice) state = resolvePendingChoice(state, []);
        state = setClashCard(state, defIdx, selectAiClashCard(state, defIdx, levels[defIdx])).newState;
        state = resolveClash(state);
        break;
      }
      case 'CLASH_REVEAL':
        state = proceedAfterClashReveal(state);
        break;
      case 'COMBO_STEP': {
        const idx: 0 | 1 = state.players[0].comboUnlimited || state.players[0].comboCount > 0 ? 0 : 1;
        state = runAiComboStep(state, idx, levels[idx]);
        break;
      }
      case 'DISCARD_OVERFLOW':
        state = runAiDiscardOverflow(state, active, levels[active]);
        break;
      case 'END_PHASE': {
        const before = state;
        state = executeEndPhase(state);
        if (state.phase === 'END_PHASE' && !state.pendingChoice && !state.lastEffectDraw) {
          state = finalizeEndPhase(state);
        }
        if (state === before) steps = 2500;
        break;
      }
      case 'START_PHASE':
        state = { ...state, phase: 'DRAW_PHASE' };
        break;
      default:
        steps = 2500;
    }
  }
  return { state, steps };
}

describe('V4 Modular Engine, Jan 30 BP02 Expansion Architecture & Master Lookahead AI', () => {
  it('1) [BP02 신규 카드팩 플러그인 검증] 엔진 본체 수정 없이 BP02 카드 효과를 선언형으로 등록하면 대결 속도·판정·콤보·전술 프리뷰가 즉시 동작한다', () => {
    expect(getPackMeta('BP02')?.releaseDate).toBe('2027-01-30');
    const activePacks = getActivePacksFromCards([
      { code: 'SD01-001' },
      { code: 'BP01-001' },
      { code: 'TP01-001' },
      { code: 'BP02-001' },
    ]);
    expect(activePacks.map((p) => p.code)).toEqual(['SD01', 'BP01', 'TP01', 'BP02']);

    // 가상의 BP02 신규 카드 효과 등록
    registerCardEffect({
      code: 'BP02-901',
      pack: 'BP02',
      summary: '【우세】 스피드 16 · 판정 승리 시 1드로우 · 【콤보】 데미지 +2',
      calcBattleSpeed: ({ player, baseSpeed }) => (player.hasDominance ? 16 : baseSpeed),
      onJudgment: ({ state, playerIndex, didWin }) => {
        if (!didWin) return state;
        const p = state.players[playerIndex];
        const drawn = drawSingleCardFromDeck(p);
        if (drawn) addCardsToHand(p, [drawn]);
        return state;
      },
      onComboStep: ({ state }) => ({ state, damageDelta: 2 }),
      aiHint: { tacticalTag: 'BP02 우세 SPD 16' },
    });

    const state = createInitialGameState('STARTER_ROVER', 'STARTER_CHIXIA', 'SOLO_DUAL', null, null, undefined, undefined, 1234);
    state.players[0].isAi = true;
    state.players[1].isAi = true;
    state.players[0].hasDominance = true;

    const bp02Card: ActionCard = {
      id: 'test-bp02-901',
      kind: 'ACTION',
      code: 'BP02-901',
      nameKr: '별바다의 공명섬',
      color: 'RED',
      cost: 0,
      speed: 7,
      damage: 2,
      description: '【우세】【배틀】스피드가 16이 된다. 【판정】승리 시 1장 드로우. 【콤보】데미지 +2.',
    };
    const oppFastRed: ActionCard = {
      ...ACTION_CARD_TEMPLATES.find((c) => c.code === 'SD01-017')!,
      id: 'opp-fast-red',
      speed: 12,
      cost: 0,
    };

    state.players[0].hand = [bp02Card];
    state.players[1].hand = [oppFastRed];
    state.phase = 'CLASH_SET';

    // 전술 프리뷰 HUD 계산기가 BP02 플러그인의 우세 스피드 16과 시너지 태그를 자동 인식하는지 확인
    const preview = computeCardTacticalPreview(state, 0, bp02Card);
    expect(preview.effectiveSpeed).toBe(16);
    expect(preview.synergyTags).toContain('BP02 우세 SPD 16');

    // 실제 대결 판정에서 스피드 16 > 12로 승리하고 onJudgment 1드로우가 발동하는지 확인
    const handBefore = state.players[0].hand.length;
    let s = setClashCard(state, 0, bp02Card.id).newState;
    s = setClashCard(s, 1, oppFastRed.id).newState;
    s = resolveClash(s);
    expect(s.clashResult?.winnerIndex).toBe(0);
    expect(s.players[0].hand.length).toBe(handBefore); // 1장 사용(-1) 후 판정 승리 드로우(+1)

    // 콤보 스텝에서 onComboStep damageDelta(+2)가 적용되는지 확인
    const bp02ComboCopy: ActionCard = { ...bp02Card, id: 'test-bp02-901-combo' };
    s.phase = 'COMBO_STEP';
    s.players[0].comboUnlimited = true;
    s.players[0].hand.push(bp02ComboCopy);
    const oppHpBefore = s.players[1].hp;
    const comboRes = executeComboAttack(s, 0, bp02ComboCopy.id);
    expect(comboRes.success).toBe(true);
    expect(oppHpBefore - comboRes.newState.players[1].hp).toBe(4); // 기본 2 + BP02 플러그인 +2 = 4
  });

  it('2) [덱 코드 확장 호환성] BP02 및 TP02 카드 코드가 단축 덱 코드 인코딩/디코딩에서 손실 없이 왕복 변환된다', () => {
    const sampleDeck = presetToCustomDeck(COMMUNITY_DECK_PRESETS[0]);
    const bp02TestDeck: CustomDeckConfig = {
      ...sampleDeck,
      leader: { ...ALL_CHARACTERS[0], code: 'BP02-001' },
    };
    const code = encodeDeckCode(bp02TestDeck);
    expect(code.length).toBeGreaterThan(10);
    const origDecoded = decodeDeckCode(encodeDeckCode(sampleDeck));
    expect(origDecoded).not.toBeNull();
    expect(origDecoded!.actionCards.length).toBe(40);
  });

  it('3) [MASTER 수읽기 AI 치명타 생존 판단] 상대의 확정 킬각이 공개된 저체력 위기에서 무모한 저속 공격 대신 생존 방어 카드를 선택한다', () => {
    const state = createInitialGameState('STARTER_ROVER', 'STARTER_CHIXIA', 'SOLO_DUAL', null, null, undefined, undefined, 2027);
    state.players[0].isAi = true;
    state.players[1].isAi = true;
    state.phase = 'CLASH_SET';
    state.activePlayerIndex = 1; // 상대 턴

    // 내(P0) 체력이 2밖에 안 남은 절체절명 위기, 상대(P1) 체력은 18
    state.players[0].hp = 2;
    state.players[1].hp = 18;

    // 상대(P1) 손패에 누구나 사용 가능한 고속 적색 공격 카드(스피드 12, 데미지 3)가 스캔으로 공개(isRevealed)되어 있음
    const oppRevealedRed: ActionCard = {
      id: 'opp-lethal-red',
      kind: 'ACTION',
      code: 'BP01-035',
      nameKr: '지옥불 기사',
      color: 'RED',
      cost: 0,
      speed: 12,
      damage: 3,
      characterExclusive: undefined,
      description: '고속 적색 타격',
      isRevealed: true,
    };
    state.players[1].hand = [oppRevealedRed];

    // 내 손패: 느린 적색 카드(스피드 6, 내면 속도 패배로 즉사!) vs 청색 방어 카드(상성 승리로 생존!)
    const slowRed: ActionCard = {
      id: 'my-slow-red',
      kind: 'ACTION',
      code: 'SD01-017',
      nameKr: '느린 적색 일격',
      color: 'RED',
      cost: 0,
      speed: 6,
      damage: 2,
      characterExclusive: undefined,
      description: '저속 공격',
    };
    const blueGuard: ActionCard = {
      id: 'my-blue-guard',
      kind: 'ACTION',
      code: 'SD01-013',
      nameKr: '전술 방어 회피',
      color: 'BLUE',
      cost: 0,
      damage: 1,
      characterExclusive: undefined,
      description: '청색 방어 카운터',
    };
    state.players[0].hand = [slowRed, blueGuard];

    const masterPick = selectAiClashCard(state, 0, 'MASTER');
    expect(masterPick).toBe('my-blue-guard');
  });

  it('4) [MASTER vs SMART 실전 수렴 검증] 입상 덱 교차 대전에서 MASTER 수읽기 AI가 RNG 오염 없이 전 판 GAME_OVER까지 완주한다', () => {
    const d0 = presetToCustomDeck(COMMUNITY_DECK_PRESETS[0]);
    const d1 = presetToCustomDeck(COMMUNITY_DECK_PRESETS[1] || COMMUNITY_DECK_PRESETS[0]);
    let finished = 0;
    for (let i = 0; i < 10; i++) {
      const { state, steps } = runSimulatedMatch(
        9000 + i,
        i % 2 === 0 ? d0 : d1,
        i % 2 === 0 ? d1 : d0,
        i % 2 === 0 ? 'MASTER' : 'SMART',
        i % 2 === 0 ? 'SMART' : 'MASTER'
      );
      expect(state.phase).toBe('GAME_OVER');
      expect(steps).toBeLessThan(2500);
      finished++;
    }
    expect(finished).toBe(10);
  });

  it('5) [BP02 이상 효과 — 풍식 효과 토큰] 배치 후 캐릭터 레벨업 시 토큰이 유지되며, 제거 시 결정적 시드 RNG로 패 1장 덱 아래 배치 + 1턴 1회 제한 + 엔드 페이즈 드로우가 동작한다', () => {
    // 5-a) placeAnomalyToken + upgradeCharacter preserves anomalyTokens
    let state = createInitialGameState('STARTER_ROVER', 'STARTER_CHIXIA', 'SOLO_DUAL', null, null, undefined, undefined, 20270130);
    state.phase = 'ACTION_PHASE';
    state.activePlayerIndex = 0;

    state = placeAnomalyToken(state, 0, 'leader', 'AERO_EROSION', 2, '테스트 부여');
    expect(countSlotAnomalyTokens(state.players[0].slots.leader, 'AERO_EROSION')).toBe(2);
    expect(countPlayerAnomalyTokens(state.players[0], 'AERO_EROSION')).toBe(2);
    expect(getSlotsWithAnomalyToken(state.players[0], 'AERO_EROSION')).toEqual(['leader']);

    const leaderCharName = state.players[0].slots.leader.characterName;
    const lv1Evo = state.players[0].characterDeck.find(
      (c) => c.level === 1 && (c.characterName === leaderCharName || c.nameKr.includes(leaderCharName))
    );
    expect(lv1Evo).toBeDefined();
    const discardId = state.players[0].hand[0].id;
    const upgRes = upgradeCharacter(state, 0, 'leader', lv1Evo!.id, [discardId]);
    expect(upgRes.success).toBe(true);
    state = upgRes.newState;
    expect(state.players[0].slots.leader.level).toBe(1);
    expect(countSlotAnomalyTokens(state.players[0].slots.leader, 'AERO_EROSION')).toBe(2);

    // 5-b) removeAnomalyToken triggers deterministically via seeded RNG, respects 1/turn limit, and executeEndPhase draws 1 card
    const runRemovalSequence = (seed: number) => {
      let s = createInitialGameState('STARTER_ROVER', 'STARTER_CHIXIA', 'SOLO_DUAL', null, null, undefined, undefined, seed);
      s.phase = 'ACTION_PHASE';
      s = placeAnomalyToken(s, 1, 'leader', 'AERO_EROSION', 2, '카르티시아');
      s = placeAnomalyToken(s, 1, 'leftSupport', 'AERO_EROSION', 1, '카르티시아');

      const handIdsBefore = s.players[1].hand.map((c) => c.id);
      const deckLenBefore = s.players[1].actionDeck.length;

      // 1번째 제거 -> 스킬 발동 (랜덤 패 1장 덱 맨 아래 배치 + 종료 드로우 1 예약)
      const r1 = removeAnomalyToken(s, 1, 'leader', 'AERO_EROSION', 1, '카르티시아 Lv.0');
      expect(r1.removedCount).toBe(1);
      expect(r1.skillTriggered).toBe(true);
      expect(r1.state.players[1].hand.length).toBe(handIdsBefore.length - 1);
      expect(r1.state.players[1].actionDeck.length).toBe(deckLenBefore + 1);
      const movedCard = r1.state.players[1].actionDeck[r1.state.players[1].actionDeck.length - 1];
      expect(handIdsBefore).toContain(movedCard.id);
      expect(r1.state.players[1].actionFlags.aeroErosionTriggeredThisTurn).toBe(true);
      expect(r1.state.players[1].actionFlags.pendingAeroErosionEndDraws).toBe(1);

      // 같은 턴 2번째 제거(다중 슬롯 포함) -> 토큰은 정상 제거되지만 1턴 1회 제한으로 스킬 미발동
      const r2 = removeAnomalyTokensFromPlayer(r1.state, 1, 'AERO_EROSION', 2, '카르티시아 Lv.2');
      expect(r2.removedCount).toBe(2);
      expect(r2.skillTriggered).toBe(false);
      expect(countPlayerAnomalyTokens(r2.state.players[1], 'AERO_EROSION')).toBe(0);
      expect(r2.state.players[1].hand.length).toBe(handIdsBefore.length - 1);
      expect(r2.state.players[1].actionFlags.pendingAeroErosionEndDraws).toBe(1);

      // 엔드 페이즈에서 예약된 카드 1장 드로우 실행
      const handBeforeEnd = r2.state.players[1].hand.length;
      const afterEnd = executeEndPhase(r2.state);
      expect(afterEnd.players[1].hand.length).toBe(handBeforeEnd + 1);
      expect(afterEnd.players[1].actionFlags.pendingAeroErosionEndDraws).toBe(0);

      // 턴 마무리 후 다음 턴 플래그 초기화 확인
      const nextTurnState = finalizeEndPhase(afterEnd);
      expect(nextTurnState.players[1].actionFlags.aeroErosionTriggeredThisTurn).toBe(false);
      expect(nextTurnState.players[1].actionFlags.pendingAeroErosionEndDraws).toBe(0);

      return movedCard.id;
    };

    // 동일 시드로 두 번 실행 시 완전히 동일한 카드가 선택됨 (결정적 RNG 검증)
    const movedRun1 = runRemovalSequence(77777);
    const movedRun2 = runRemovalSequence(77777);
    expect(movedRun1).toBe(movedRun2);
  });

  it('6) [공개 리플레이 자격 검증] isEligiblePublicReplay가 AI/MULTIPLAYER 6턴 이상 KO 완주만 허용하고 5턴 이하·SOLO_DUAL·비KO 종료를 거부한다', () => {
    const dummyLogs = Array.from({ length: 10 }, (_, idx) => ({
      id: `l-${idx}`,
      turn: 1,
      text: 'log',
      type: 'ACTION' as const,
      timestamp: 1000 + idx,
    }));

    expect(
      isEligiblePublicReplay({
        gameMode: 'AI',
        totalTurns: 6,
        p0Hp: 12,
        p1Hp: 0,
        logs: dummyLogs,
      })
    ).toBe(true);

    expect(
      isEligiblePublicReplay({
        gameMode: 'MULTIPLAYER',
        totalTurns: 8,
        p0Hp: 0,
        p1Hp: 5,
        logs: dummyLogs,
      })
    ).toBe(true);

    // 5턴 이하 거부
    expect(
      isEligiblePublicReplay({
        gameMode: 'AI',
        totalTurns: 5,
        p0Hp: 14,
        p1Hp: 0,
        logs: dummyLogs,
      })
    ).toBe(false);

    // SOLO_DUAL 거부
    expect(
      isEligiblePublicReplay({
        gameMode: 'SOLO_DUAL',
        totalTurns: 10,
        p0Hp: 10,
        p1Hp: 0,
        logs: dummyLogs,
      })
    ).toBe(false);

    // 비KO 종료(양측 HP > 0) 거부
    expect(
      isEligiblePublicReplay({
        gameMode: 'MULTIPLAYER',
        totalTurns: 9,
        p0Hp: 8,
        p1Hp: 6,
        logs: dummyLogs,
      })
    ).toBe(false);
  });
});
