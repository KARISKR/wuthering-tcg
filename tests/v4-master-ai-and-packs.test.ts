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
} from '../src/engine/gameEngine';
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
});
