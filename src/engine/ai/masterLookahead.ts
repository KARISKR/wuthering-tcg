import type { ActionCard, CardColor, CharacterCard, GameState, PlayerState } from '../../types/tcg';
import { ACTION_CARD_TEMPLATES } from '../../data/cards';
import { withSandboxRng } from '../rng';
import { withFxMuted } from '../fxSink';
import {
  canPlayerUseActionCard,
  chargeConcerto,
  cloneGameState,
  decideClash,
  doesCharMatchIntroTarget,
  executeComboAttack,
  executeEndPhase,
  findEvolutionCard,
  finishComboStep,
  getAllCardsInSlot,
  getEffectiveCardCost,
  getIntroSkillTargetChar,
  isEchoCard,
  isIntroSkillCard,
  isNormalAttackCard,
  proceedAfterClashReveal,
  resolveClash,
  resolvePendingChoice,
  setClashCard,
  switchLeader,
  upgradeCharacter,
} from '../gameEngine';
import { getCardEffect } from '../effects/cardEffectRegistry';

type SlotKey = 'leader' | 'leftSupport' | 'rightSupport';
const SLOT_KEYS: SlotKey[] = ['leader', 'leftSupport', 'rightSupport'];
const other = (idx: 0 | 1): 0 | 1 => (idx === 0 ? 1 : 0);

function baseCode(code?: string): string {
  return (code || '').split('_')[0];
}

function slotHasCode(slot: CharacterCard | null | undefined, prefix: string): boolean {
  return getAllCardsInSlot(slot).some((c) => baseCode(c.code) === prefix);
}

const KEY_FINISHER_CODES = new Set([
  'BP01-049',
  'SD02-011',
  'BP01-062',
  'BP01-048',
  'BP01-056',
  'SD01-022',
  'SD02-022',
  'BP01-070',
]);

/** 손패에서 가장 약한(충전·버리기 우선) 카드를 선택한다. 핵심 피니셔는 최후순위로 보호 */
function pickWeakestHandCard(p: PlayerState): ActionCard | null {
  if (p.hand.length === 0) return null;
  let bestCard = p.hand[0];
  let lowestScore = Infinity;

  for (const c of p.hand) {
    const bc = baseCode(c.code);
    let score = 0;

    if (isEchoCard(c) && c.cost === 0) {
      score -= 20;
    } else if (KEY_FINISHER_CODES.has(bc)) {
      score += 50;
    }

    if (!canPlayerUseActionCard(p.slots, c, p.actionArea).canUse) {
      score -= 8;
    } else if (getEffectiveCardCost(p, c) > p.concertoZone.length + 1) {
      score -= 4;
    }

    if (isIntroSkillCard(c)) score += 1;
    const hintBonus = getCardEffect(bc)?.aiHint?.baseBonus ?? 0;
    score += c.damage * 2.0 + (c.speed ?? 6) * 0.4 + (c.pursuitCount ?? 0) * 1.5 + hintBonus * 0.5;

    if (score < lowestScore) {
      lowestScore = score;
      bestCard = c;
    }
  }
  return bestCard;
}

/** 단일 플레이어의 보드·패·자원·생명력 종합 정적 평가 함수 */
function scorePlayerSide(p: PlayerState, opp: PlayerState): number {
  let score = 0;

  // 1) 비선형 HP 가치: 저체력 구간(<= 7)에서 생존 가치를 크게 높여 무모한 자살 공격 차단
  if (p.hp <= 0) return -10000;
  const safeHp = Math.max(0, p.hp);
  score += safeHp * 2.1;
  if (safeHp <= 7) {
    score -= (8 - safeHp) * 1.45;
  }

  // 2) 필드 캐릭터 레벨 및 핵심 상시 패시브 가치
  for (const k of SLOT_KEYS) {
    const ch = p.slots[k];
    if (!ch) continue;
    score += ch.level === 2 ? 6.2 : ch.level === 1 ? 2.8 : 0;
    const stackCodes = getAllCardsInSlot(ch).map((c) => baseCode(c.code));
    if (stackCodes.includes('SD01-001')) score += 4.2; // 방랑자(여) Lv.2 매 턴 +1 드로우
    if (stackCodes.includes('SD02-001')) score += 4.0; // 방랑자(남) Lv.2 매 턴 종료 +1 드로우
    if (stackCodes.includes('BP01-002')) score += 2.4; // 카멜리아 Lv.2 턴당 첫 피해 -1
    if (stackCodes.includes('BP01-006')) score += 2.6; // 파수인 Lv.2 힐 드로우
    if (stackCodes.includes('SD01-005')) score += 2.8; // 치샤 Lv.2 리더스킬 +3
    if (stackCodes.includes('BP01-011')) score += 2.8; // 앙코 Lv.2 적색 +1
    if (stackCodes.includes('BP01-022')) score += 1.8; // 양양 Lv.2
    if (stackCodes.includes('BP01-029')) score += k === 'leader' ? 2.2 : 1.0; // 금희 Lv.1 적색 승리 +2딜
    if (k === 'leader') {
      if (stackCodes.includes('BP01-001')) score += 2.4; // 카멜리아 Lv.2 리더
      if (stackCodes.includes('SD02-005')) score += 2.5; // 금희 Lv.2 리더
      if (stackCodes.includes('BP01-028')) score += 2.6; // 금희 Lv.2 덱 위 5장 금희 드로우
      if (stackCodes.includes('BP01-007')) score += 2.5; // 파수인 Lv.2 배틀 5장 보충
      if (stackCodes.includes('BP01-025')) score += 2.4; // 치샤 Lv.2 배틀 종료 3번
      if (stackCodes.includes('BP01-031')) score += 2.2; // 산화 Lv.2 청색 승리 추격3 + 리더교체
      if (stackCodes.includes('BP01-019')) score += 2.0; // 남랑자 Lv.2 녹색 추격3
      if (stackCodes.includes('BP01-016')) score += 2.0; // 여랑자 Lv.2 녹>청 8장 드로우
    }
  }

  // 3) 손패 매수 및 질적 가치
  score += Math.min(p.hand.length, 8) * 1.55;
  let usableClashCount = 0;
  let hasTp002 = false;
  let hasBp050 = p.dropZone.some((dc) => baseCode(dc.code) === 'BP01-050');
  for (const c of p.hand) {
    if (
      p.concertoZone.length >= getEffectiveCardCost(p, c) &&
      canPlayerUseActionCard(p.slots, c, p.actionArea).canUse
    ) {
      usableClashCount++;
    }
    const cCode = baseCode(c.code);
    if (cCode === 'TP01-002') hasTp002 = true;
    if (cCode === 'BP01-050') hasBp050 = true;
    if (['BP01-048', 'BP01-062', 'BP01-056', 'BP01-046'].includes(cCode)) {
      score += 1.1;
    }
    const hint = getCardEffect(cCode)?.aiHint;
    if (hint?.baseBonus) score += hint.baseBonus * 0.4;
  }
  if (usableClashCount === 0) score -= 3.5;
  if (hasTp002 && hasBp050) score += 1.4;

  // 4) 협주 자원 및 0코스트 프리즘 에코 시너지
  const concLen = p.concertoZone.length;
  score += Math.min(concLen, 3) * 1.25 + Math.max(0, Math.min(concLen - 3, 4)) * 0.45;
  const zeroEchoCount = p.concertoZone.filter((c) => isEchoCard(c) && c.cost === 0).length;
  score += Math.min(zeroEchoCount, 3) * 0.85;

  // 5) 우세(Dominance) 및 우세 시너지 카드 보유 보너스
  if (p.hasDominance) {
    score += 2.3;
    const holdsDomSynergy = p.hand.some((c) => {
      const cc = baseCode(c.code);
      return (
        ['TP01-001', 'TP01-003', 'TP01-004', 'BP01-058', 'BP01-059', 'BP01-062', 'BP01-072'].includes(cc) ||
        Boolean(getCardEffect(cc)?.aiHint?.dominanceLossReward)
      );
    });
    if (holdsDomSynergy) score += 1.6;
  }

  // 6) 버프/디버프 상태
  if (p.comboBlockedNextTurn) score -= 2.6;
  if (p.tempCostPenaltyRed && p.tempCostPenaltyRed > 0) score -= 1.7 * p.tempCostPenaltyRed;
  if (p.introSkillBonusDrawCount && p.introSkillBonusDrawCount > 0) {
    score += Math.min(2, p.introSkillBonusDrawCount) * 1.1;
  }
  if (opp.hp <= 5 && p.hand.some((c) => c.color === 'RED' && c.damage >= 2)) {
    score += 1.5;
  }

  return score;
}

/** 현재 게임 상태를 aiIdx 관점에서 정량 평가 */
export function evaluateBoardState(state: GameState, aiIdx: 0 | 1): number {
  const me = state.players[aiIdx];
  const opp = state.players[other(aiIdx)];

  if (state.phase === 'GAME_OVER') {
    if (state.winner === aiIdx) return 10000 - state.turn * 5;
    if (state.winner === other(aiIdx)) return -10000 + state.turn * 5;
    return 0;
  }
  if (opp.hp <= 0 && me.hp > 0) return 10000 - state.turn * 5;
  if (me.hp <= 0) return -10000 + state.turn * 5;

  return scorePlayerSide(me, opp) - scorePlayerSide(opp, me);
}

/** 시뮬레이션 중 대기 선택지/드로우 연출을 즉시 자동 플러시 */
function flushSimulatedChoices(state: GameState): GameState {
  let cur = state;
  let guard = 0;
  while ((cur.lastEffectDraw || cur.pendingChoice) && guard < 24) {
    guard++;
    if (cur.lastEffectDraw) {
      const chained = cur.lastEffectDraw.nextPendingChoice || null;
      const rest = [...(cur.deferredEffectDraws || [])];
      const next = !chained && rest.length > 0 ? rest.shift()! : null;
      cur = {
        ...cur,
        lastEffectDraw: next,
        deferredEffectDraws: rest,
        deferredEffectDraw: rest[0] ?? null,
        pendingChoice: chained || cur.pendingChoice,
      };
      continue;
    }
    if (cur.pendingChoice) {
      const pc = cur.pendingChoice;
      const pickIds = (pc.revealedCards || []).slice(0, pc.maxSelect ?? 1).map((c) => c.id);
      cur = resolvePendingChoice(cur, pickIds);
    }
  }
  return cur;
}

/**
 * 비공개 정보를 절대 훔쳐보지 않고(Fair Imperfect-Information),
 * 상대 필드의 캐릭터 3종·현재 협주 매수·우세 여부·공개된 손패·트래시 분포만으로
 * 상대가 이번 대결에 실제로 낼 수 있는 대표 응수 카드 후보군과 가중치를 추론한다.
 */
function inferOpponentClashResponses(
  state: GameState,
  oppIdx: 0 | 1
): Array<{ card: ActionCard | null; weight: number }> {
  const opp = state.players[oppIdx];
  if (opp.hand.length === 0) {
    return [{ card: null, weight: 1 }];
  }

  // 1) 스캔 등으로 합법적으로 공개된 상대 손패 확인
  const revealedPlayable = opp.hand.filter(
    (c) =>
      Boolean(c.isRevealed) &&
      opp.concertoZone.length >= getEffectiveCardCost(opp, c) &&
      canPlayerUseActionCard(opp.slots, c).canUse
  );

  // 2) 상대 파티 캐릭터 이름 집합
  const partyNames = new Set<string>();
  for (const k of SLOT_KEYS) {
    const ch = opp.slots[k];
    if (!ch) continue;
    partyNames.add(ch.characterName);
    if (ch.nameKr.includes('방랑자')) partyNames.add('방랑자');
  }

  // 이미 공개된 묘지/협주 카드 수량 카운트 (3장 룰 반영)
  const seenCounts = new Map<string, number>();
  for (const c of [...opp.dropZone, ...opp.concertoZone]) {
    const bc = baseCode(c.code);
    seenCounts.set(bc, (seenCounts.get(bc) || 0) + 1);
  }

  // 상대가 현재 리더/서포터 및 협주 상태에서 실제로 낼 수 있는 템플릿 후보 추출
  const legalPool = ACTION_CARD_TEMPLATES.filter((tpl) => {
    const bc = baseCode(tpl.code);
    if ((seenCounts.get(bc) || 0) >= 3) return false;
    if (tpl.characterExclusive) {
      const matchesParty = Array.from(partyNames).some(
        (n) => tpl.characterExclusive!.includes(n) || n.includes(tpl.characterExclusive!)
      );
      if (!matchesParty) return false;
    }
    if (opp.concertoZone.length < getEffectiveCardCost(opp, tpl)) return false;
    return canPlayerUseActionCard(opp.slots, tpl).canUse;
  });

  // 색상별 사전 확률 추정 (공개된 리더 아키타입 및 공개 영역 색상 비율 반영)
  const oppIsActive = state.activePlayerIndex === oppIdx;
  const colorPrior: Record<CardColor, number> = oppIsActive
    ? { RED: 0.54, GREEN: 0.28, BLUE: 0.18 }
    : { RED: 0.36, GREEN: 0.26, BLUE: 0.38 };

  if (opp.hp <= 7 && !oppIsActive) {
    colorPrior.BLUE += 0.16;
    colorPrior.RED -= 0.10;
  }

  const leaderName = `${opp.slots.leader?.characterName || ''} ${opp.slots.leader?.nameKr || ''}`;
  if (
    leaderName.includes('카멜리아') ||
    leaderName.includes('앙코') ||
    leaderName.includes('치샤') ||
    leaderName.includes('금희')
  ) {
    colorPrior.RED += 0.10;
    colorPrior.BLUE -= 0.05;
    colorPrior.GREEN -= 0.05;
  } else if (leaderName.includes('파수인') || leaderName.includes('방랑자')) {
    colorPrior.GREEN += 0.08;
    colorPrior.RED -= 0.04;
    colorPrior.BLUE -= 0.04;
  } else if (leaderName.includes('양양') || leaderName.includes('산화')) {
    colorPrior.BLUE += 0.08;
    colorPrior.RED -= 0.04;
    colorPrior.GREEN -= 0.04;
  }

  const visibleZoneCards = [...opp.dropZone, ...opp.concertoZone];
  if (visibleZoneCards.length >= 3) {
    const colorCounts: Record<CardColor, number> = { RED: 0, GREEN: 0, BLUE: 0 };
    for (const vc of visibleZoneCards) {
      if (vc.kind === 'ACTION' && (vc.color === 'RED' || vc.color === 'GREEN' || vc.color === 'BLUE')) {
        colorCounts[vc.color]++;
      }
    }
    const visTotal = colorCounts.RED + colorCounts.GREEN + colorCounts.BLUE;
    if (visTotal > 0) {
      colorPrior.RED = colorPrior.RED * 0.78 + (colorCounts.RED / visTotal) * 0.22;
      colorPrior.GREEN = colorPrior.GREEN * 0.78 + (colorCounts.GREEN / visTotal) * 0.22;
      colorPrior.BLUE = colorPrior.BLUE * 0.78 + (colorCounts.BLUE / visTotal) * 0.22;
    }
  }

  colorPrior.RED = Math.max(0.12, colorPrior.RED);
  colorPrior.GREEN = Math.max(0.12, colorPrior.GREEN);
  colorPrior.BLUE = Math.max(0.12, colorPrior.BLUE);
  const priorSum = colorPrior.RED + colorPrior.GREEN + colorPrior.BLUE;
  colorPrior.RED /= priorSum;
  colorPrior.GREEN /= priorSum;
  colorPrior.BLUE /= priorSum;

  const isEncoreLeader = leaderName.includes('앙코');
  const calcOppEffSpeed = (c: ActionCard): number => {
    let spd = c.speed ?? 6;
    const bc = baseCode(c.code);
    if (slotHasCode(opp.slots.leader, 'BP01-027') && c.color === 'RED') spd += 1;
    if (
      c.color === 'BLUE' &&
      (slotHasCode(opp.slots.leader, 'BP01-023') || slotHasCode(opp.slots.leader, 'BP01-022'))
    ) {
      spd += 2;
    }
    if (bc === 'BP01-059' && isEncoreLeader) spd = Math.max(spd, 10);
    if (bc === 'TP01-001' && opp.hasDominance) spd = Math.max(spd, 14);
    if (bc === 'TP01-003' && opp.hasDominance && isEncoreLeader) spd = Math.max(spd, 18);
    const plugin = getCardEffect(bc);
    if (plugin?.calcBattleSpeed) {
      const customSpd = plugin.calcBattleSpeed({
        state,
        player: opp,
        opponent: state.players[other(oppIdx)],
        card: c,
        baseSpeed: spd,
      });
      if (typeof customSpd === 'number') spd = customSpd;
    }
    return spd;
  };

  const GREEN_STAPLES = new Set(['SD02-010', 'BP01-057', 'BP01-058', 'SD01-015', 'SD01-021', 'SD02-021']);
  const BLUE_STAPLES = new Set(['BP01-076', 'BP01-069', 'SD02-008', 'BP01-045', 'BP01-064']);

  const pickTopByColor = (color: CardColor, limit: number): ActionCard[] => {
    const list = legalPool.filter((c) => c.color === color && !isIntroSkillCard(c));
    if (list.length === 0) return [];

    if (color === 'RED') {
      const bySpeed = [...list].sort((a, b) => {
        const diff = calcOppEffSpeed(b) - calcOppEffSpeed(a);
        return diff !== 0 ? diff : b.damage - a.damage;
      });
      const byBurst = [...list].sort((a, b) => {
        const scoreA = a.damage * 2.4 + calcOppEffSpeed(a) * 0.4 + (a.pursuitCount ?? 0) * 1.2;
        const scoreB = b.damage * 2.4 + calcOppEffSpeed(b) * 0.4 + (b.pursuitCount ?? 0) * 1.2;
        return scoreB - scoreA;
      });
      const out: ActionCard[] = [{ ...bySpeed[0], id: `virt-opp-${bySpeed[0].code}-0` }];
      if (limit > 1) {
        const distinctBurst = byBurst.find((c) => baseCode(c.code) !== baseCode(bySpeed[0].code)) || byBurst[1];
        if (distinctBurst) {
          out.push({ ...distinctBurst, id: `virt-opp-${distinctBurst.code}-1` });
        }
      }
      return out;
    }

    if (color === 'GREEN') {
      list.sort((a, b) => {
        const bcA = baseCode(a.code);
        const bcB = baseCode(b.code);
        const scoreA =
          calcOppEffSpeed(a) * 0.9 + (a.pursuitCount ?? 0) * 1.4 + (GREEN_STAPLES.has(bcA) ? 6 : 0);
        const scoreB =
          calcOppEffSpeed(b) * 0.9 + (b.pursuitCount ?? 0) * 1.4 + (GREEN_STAPLES.has(bcB) ? 6 : 0);
        return scoreB - scoreA;
      });
      return list.slice(0, limit).map((c, idx) => ({ ...c, id: `virt-opp-${c.code}-${idx}` }));
    }

    // BLUE
    list.sort((a, b) => {
      const bcA = baseCode(a.code);
      const bcB = baseCode(b.code);
      const scoreA =
        a.damage * 2.5 + (a.pursuitCount ?? 0) * 1.8 + (BLUE_STAPLES.has(bcA) ? 5 : 0);
      const scoreB =
        b.damage * 2.5 + (b.pursuitCount ?? 0) * 1.8 + (BLUE_STAPLES.has(bcB) ? 5 : 0);
      return scoreB - scoreA;
    });
    return list.slice(0, limit).map((c, idx) => ({ ...c, id: `virt-opp-${c.code}-${idx}` }));
  };

  const responses: Array<{ card: ActionCard | null; weight: number }> = [];
  const revealedAllCount = opp.hand.filter((c) => Boolean(c.isRevealed)).length;
  const unknownHandCount = Math.max(0, opp.hand.length - revealedAllCount);

  // 스캔 등으로 공개된 상대 손패가 있으면 실제 공개 비율만큼 확정 가중치 부여
  if (revealedPlayable.length > 0) {
    const revShare = unknownHandCount === 0 ? 1.0 : Math.min(0.85, revealedPlayable.length / opp.hand.length + 0.25);
    const eachW = revShare / revealedPlayable.length;
    for (const rev of revealedPlayable) {
      responses.push({ card: { ...rev }, weight: eachW });
    }
  }

  // 비공개 손패가 남아 있을 때만 미지의 응수 분포를 혼합
  // 상위 4개 슬라이스(runMasterActionPhase)에 Red-fast, Red-burst, Green-top, Blue-top이 모두 포함되도록 순서 배치
  if (unknownHandCount > 0 || responses.length === 0) {
    const unkShare = responses.length > 0 ? Math.max(0.15, unknownHandCount / opp.hand.length) : 1.0;
    const reds = pickTopByColor('RED', 2);
    const greens = pickTopByColor('GREEN', 2);
    const blues = pickTopByColor('BLUE', 2);

    if (reds[0]) {
      responses.push({ card: reds[0], weight: unkShare * colorPrior.RED * (reds.length > 1 ? 0.55 : 1.0) });
    }
    if (reds[1]) {
      responses.push({ card: reds[1], weight: unkShare * colorPrior.RED * 0.45 });
    }
    if (greens[0]) {
      responses.push({ card: greens[0], weight: unkShare * colorPrior.GREEN * (greens.length > 1 ? 0.65 : 1.0) });
    }
    if (blues[0]) {
      responses.push({ card: blues[0], weight: unkShare * colorPrior.BLUE * (blues.length > 1 ? 0.65 : 1.0) });
    }
    if (greens[1]) {
      responses.push({ card: greens[1], weight: unkShare * colorPrior.GREEN * 0.35 });
    }
    if (blues[1]) {
      responses.push({ card: blues[1], weight: unkShare * colorPrior.BLUE * 0.35 });
    }
  }

  if (responses.length === 0) {
    return [{ card: null, weight: 1 }];
  }

  const totalW = responses.reduce((s, r) => s + r.weight, 0) || 1;
  return responses.map((r) => ({ card: r.card, weight: r.weight / totalW }));
}

/** 시뮬레이션 내부에서 빠른 그리디 연격 롤아웃 수행 */
function simulateFastComboRollout(
  state: GameState,
  comboCaller: (s: GameState, idx: 0 | 1) => GameState
): GameState {
  let cur = flushSimulatedChoices(state);
  let guard = 0;
  while (cur.phase === 'COMBO_STEP' && guard < 10) {
    guard++;
    const cIdx: 0 | 1 =
      cur.players[0].comboUnlimited || cur.players[0].comboCount > 0 ? 0 : 1;
    const next = flushSimulatedChoices(comboCaller(cur, cIdx));
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * [MASTER 대결 카드 수읽기]
 * 내 손패의 각 가용 카드에 대해 상대의 대표 응수 시나리오들을 실제 엔진(setClashCard -> resolveClash -> 연격 -> 배틀 종료)으로
 * 시뮬레이션하여 사후 보드 기대값(Expectimax)과 최악 치명타 방어율을 함께 계산한다.
 */
export function selectMasterClashCard(
  state: GameState,
  aiIdx: 0 | 1,
  smartComboStepFn: (s: GameState, idx: 0 | 1) => GameState,
  fallbackSmartClashFn: (s: GameState, idx: 0 | 1) => string | null
): string | null {
  const me = state.players[aiIdx];
  const oppIdx = other(aiIdx);
  const usable = me.hand.filter(
    (c) =>
      me.concertoZone.length >= getEffectiveCardCost(me, c) &&
      canPlayerUseActionCard(me.slots, c, me.actionArea).canUse
  );
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0].id;

  // 상대가 이미 카드를 세트했더라도 비공개 정보이므로 추론 분포로만 시뮬레이션 (공정한 수읽기)
  const oppResponses = inferOpponentClashResponses(state, oppIdx);
  const nonIntroExists = usable.some((c) => !isIntroSkillCard(c));
  const rawCandidates = nonIntroExists ? usable.filter((c) => !isIntroSkillCard(c)) : usable;
  let candidates = rawCandidates;
  if (rawCandidates.length > 6) {
    const seen = new Set<string>();
    candidates = rawCandidates.filter((c) => {
      const bc = baseCode(c.code);
      if (seen.has(bc)) return false;
      seen.add(bc);
      return true;
    });
  }

  return withFxMuted(() =>
    withSandboxRng(state.turn * 97 + aiIdx * 31 + me.hand.length, () => {
      let bestCardId = candidates[0].id;
      let bestExpectedScore = -Infinity;

      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const myCard = candidates[cIdx];
        let expected = 0;
        let worstOutcome = Infinity;
        let bestOutcome = -Infinity;

        for (let rIdx = 0; rIdx < oppResponses.length; rIdx++) {
          const { card: oppVirtualCard, weight } = oppResponses[rIdx];
          const sim = cloneGameState(state);
          sim.players[0].isAi = true;
          sim.players[1].isAi = true;
          sim.players[0].name = 'SMART_AI';
          sim.players[1].name = 'SMART_AI';

          // 상대 가상 응수 카드를 손패 슬롯에 임시 배치 (기존 세트 상태 초기화 후 정식 대결 시뮬레이션)
          sim.players[aiIdx].clashCard = null;
          sim.players[aiIdx].clashCardReady = false;
          sim.players[oppIdx].clashCard = null;
          sim.players[oppIdx].clashCardReady = false;

          let oppCardId: string | null = null;
          if (oppVirtualCard) {
            const existing = sim.players[oppIdx].hand.find((h) => h.id === oppVirtualCard.id);
            if (existing) {
              oppCardId = existing.id;
            } else if (sim.players[oppIdx].hand.length > 0) {
              sim.players[oppIdx].hand[0] = { ...oppVirtualCard };
              oppCardId = oppVirtualCard.id;
            } else {
              sim.players[oppIdx].hand.push({ ...oppVirtualCard });
              oppCardId = oppVirtualCard.id;
            }
          }

          const turnIdx = sim.activePlayerIndex;
          const defIdx = other(turnIdx);
          const turnCardId = turnIdx === aiIdx ? myCard.id : oppCardId;
          const defCardId = defIdx === aiIdx ? myCard.id : oppCardId;

          let after = setClashCard(sim, turnIdx, turnCardId).newState;
          after = flushSimulatedChoices(after);
          after = setClashCard(after, defIdx, defCardId).newState;
          after = flushSimulatedChoices(after);
          after = resolveClash(after);
          after = flushSimulatedChoices(after);

          if (after.phase === 'CLASH_REVEAL') {
            after = proceedAfterClashReveal(after);
            after = flushSimulatedChoices(after);
          }
          if (after.phase === 'COMBO_STEP') {
            after = simulateFastComboRollout(after, smartComboStepFn);
          }

          const val = evaluateBoardState(after, aiIdx);
          expected += weight * val;
          if (val < worstOutcome) worstOutcome = val;
          if (val > bestOutcome) bestOutcome = val;
        }

        // 치명타 패배(-10000) 회피 성향(Risk-Aversion) + 확정 킬각 생성 보너스 반영
        const blendedScore =
          expected +
          (worstOutcome <= -9000 ? -2500.0 : Math.min(0, worstOutcome) * 0.10) +
          (bestOutcome >= 9000 ? 35.0 : 0);
        if (blendedScore > bestExpectedScore) {
          bestExpectedScore = blendedScore;
          bestCardId = myCard.id;
        }
      }

      return bestCardId || fallbackSmartClashFn(state, aiIdx);
    })
  );
}

function findIntroSwapSlot(p: PlayerState, card: ActionCard): 'leftSupport' | 'rightSupport' | undefined {
  if (!isIntroSkillCard(card)) return undefined;
  const targetName = getIntroSkillTargetChar(card);
  const matched = (['leftSupport', 'rightSupport'] as const).find((k) =>
    doesCharMatchIntroTarget(p.slots[k], targetName)
  );
  if (matched && p.slots[matched]) return matched;
  return p.slots.leftSupport ? 'leftSupport' : p.slots.rightSupport ? 'rightSupport' : undefined;
}

function comboExplorePriority(p: PlayerState, c: ActionCard): number {
  const effCost = getEffectiveCardCost(p, c);
  if (isIntroSkillCard(c)) return 100 - effCost * 5;
  if (effCost === 0 && c.damage === 0) return 90;
  const dpc = c.damage / Math.max(0.5, effCost);
  return dpc * 10 + c.damage * 2 - effCost;
}

/**
 * [MASTER 연격 시퀀스 완전 탐색기]
 * 현재 손패의 가용 적색 카드들에 대해 깊이 우선 탐색(최대 64 노드, 깊이 6)으로 실제 executeComboAttack + finishComboStep을
 * 실행해 확정 킬각(Lethal) 순서 또는 배틀 종료 스텝(TP01-002 회수, 치샤 Lv.2 번 데미지 등) 포함 최고 보드 가치 순서를 찾는다.
 */
export function runMasterComboStep(
  state: GameState,
  aiIdx: 0 | 1,
  fallbackSmartComboFn: (s: GameState, idx: 0 | 1) => GameState
): GameState {
  const me = state.players[aiIdx];
  if (state.phase !== 'COMBO_STEP' || (!me.comboUnlimited && me.comboCount <= 0)) {
    return finishComboStep(state, aiIdx);
  }

  const playableReds = me.hand
    .filter(
      (c) =>
        c.color === 'RED' &&
        me.concertoZone.length >= getEffectiveCardCost(me, c) &&
        canPlayerUseActionCard(me.slots, c, me.actionArea).canUse
    )
    .sort((a, b) => comboExplorePriority(me, b) - comboExplorePriority(me, a));
  if (playableReds.length === 0) {
    return finishComboStep(state, aiIdx);
  }

  // 시뮬레이션 탐색으로 첫 번째 최적 액션(카드 ID 또는 연격 종료 STOP) 결정
  const bestFirstCardId = withFxMuted(() =>
    withSandboxRng(state.turn * 131 + (me.actionArea?.length || 0) * 17, () => {
      const baseSim = cloneGameState(state);
      baseSim.players[0].isAi = true;
      baseSim.players[1].isAi = true;

      // 기준점: 지금 즉시 연격을 멈추고 배틀 페이즈를 종료했을 때의 보드 점수
      // (상대 저체력(<=8)에서는 칩 데미지를 포기하지 않도록 stop bias 0 적용)
      const stoppedState = flushSimulatedChoices(finishComboStep(cloneGameState(baseSim), aiIdx));
      const stopBias = baseSim.players[other(aiIdx)].hp <= 8 ? 0 : 0.15;
      let bestScore = evaluateBoardState(stoppedState, aiIdx) + stopBias;
      let bestActionCardId: string | null = null;
      let nodesVisited = 0;
      const MAX_NODES = 64;

      const dfs = (cur: GameState, firstCardId: string, depth: number) => {
        if (nodesVisited >= MAX_NODES) return;
        nodesVisited++;

        const opp = cur.players[other(aiIdx)];
        if (cur.phase === 'GAME_OVER' || opp.hp <= 0) {
          const winScore = 10000 - depth * 2;
          if (winScore > bestScore) {
            bestScore = winScore;
            bestActionCardId = firstCardId;
          }
          return;
        }

        // 현재 지점에서 연격을 종료했을 때의 결과 평가 (배틀 종료 스텝 효과 포함!)
        const finished =
          cur.phase === 'COMBO_STEP'
            ? flushSimulatedChoices(finishComboStep(cloneGameState(cur), aiIdx))
            : cur;
        const scoreHere = evaluateBoardState(finished, aiIdx);
        if (scoreHere > bestScore) {
          bestScore = scoreHere;
          bestActionCardId = firstCardId;
        }

        if (cur.phase !== 'COMBO_STEP' || depth >= 6) return;
        const p = cur.players[aiIdx];
        if (!p.comboUnlimited && p.comboCount <= 0) return;

        // 중복 코드 카드는 한 번만 분기하며, 변주/0코스트 버프·고효율 딜 카드를 우선 탐색
        const seenCodes = new Set<string>();
        const nextReds = p.hand
          .filter((c) => {
            if (c.color !== 'RED') return false;
            const bc = baseCode(c.code);
            if (seenCodes.has(bc)) return false;
            if (p.concertoZone.length < getEffectiveCardCost(p, c)) return false;
            if (!canPlayerUseActionCard(p.slots, c, p.actionArea).canUse) return false;
            seenCodes.add(bc);
            return true;
          })
          .sort((a, b) => comboExplorePriority(p, b) - comboExplorePriority(p, a));

        for (const rc of nextReds) {
          if (nodesVisited >= MAX_NODES) break;
          const branch = cloneGameState(cur);
          const swapSlot = findIntroSwapSlot(branch.players[aiIdx], rc);
          const res = executeComboAttack(branch, aiIdx, rc.id, undefined, undefined, swapSlot);
          if (!res.success) continue;
          const afterCombo = flushSimulatedChoices(res.newState);
          dfs(afterCombo, firstCardId, depth + 1);
        }
      };

      const rootSeenCodes = new Set<string>();
      for (const rootCard of playableReds) {
        const bc = baseCode(rootCard.code);
        if (rootSeenCodes.has(bc)) continue;
        rootSeenCodes.add(bc);

        const branch = cloneGameState(baseSim);
        const swapSlot = findIntroSwapSlot(branch.players[aiIdx], rootCard);
        const res = executeComboAttack(branch, aiIdx, rootCard.id, undefined, undefined, swapSlot);
        if (!res.success) continue;
        const afterFirst = flushSimulatedChoices(res.newState);
        dfs(afterFirst, rootCard.id, 1);
      }

      return bestActionCardId;
    })
  );

  if (!bestFirstCardId) {
    return finishComboStep(state, aiIdx);
  }

  // 변주 교체 슬롯 및 버리기 타겟 정밀 지정을 위해 SMART의 단일 실행기와 결합하되,
  // 탐색이 찾아낸 최적 카드가 최우선 실행되도록 위임
  const chosenCard = me.hand.find((c) => c.id === bestFirstCardId);
  if (!chosenCard) return fallbackSmartComboFn(state, aiIdx);

  const chosenSwapSlot = findIntroSwapSlot(me, chosenCard);

  if (isIntroSkillCard(chosenCard) || ['BP01-065', 'BP01-067'].includes(baseCode(chosenCard.code))) {
    // 변주/버리기 특수 파라미터가 필요한 카드는 기존 SMART 헬퍼가 동일 카드를 고르면 그대로 쓰고 아니면 직접 실행
    const narrowedState: GameState = {
      ...state,
      players: state.players.map((pl, i) =>
        i === aiIdx
          ? {
              ...pl,
              hand: [chosenCard, ...pl.hand.filter((h) => h.id !== chosenCard.id && h.color !== 'RED')],
            }
          : pl
      ) as [PlayerState, PlayerState],
    };
    const smartTry = fallbackSmartComboFn(narrowedState, aiIdx);
    if (smartTry.players[aiIdx].actionArea?.some((ac) => ac.id === chosenCard.id)) {
      // 실제 전체 손패 기준으로 동일 파라미터 재현을 위해 직접 실행
      const res = executeComboAttack(state, aiIdx, chosenCard.id, undefined, undefined, chosenSwapSlot);
      if (res.success) return res.newState;
    }
  }

  const exec = executeComboAttack(state, aiIdx, chosenCard.id, undefined, undefined, chosenSwapSlot);
  return exec.success ? exec.newState : fallbackSmartComboFn(state, aiIdx);
}

/**
 * [MASTER 액션 페이즈 다중 플랜 탐색]
 * 1) 기본 SMART 플랜
 * 2) 파수인 Lv.1(BP01-008) 등 교체 드로우 선행 플랜
 * 3) 패 보존(No-Charge) 전투 플랜
 * 4) 불리한 박치기 회피(Strategic Pass) 플랜
 * 을 가상 실행해 대결 카드까지 포함한 기대 보드 점수가 가장 높은 플랜을 채택한다.
 */
export function runMasterActionPhase(
  state: GameState,
  aiIdx: 0 | 1,
  smartActionFn: (s: GameState, idx: 0 | 1) => GameState,
  smartComboFn: (s: GameState, idx: 0 | 1) => GameState,
  smartClashFn: (s: GameState, idx: 0 | 1) => string | null
): GameState {
  const candidates: Array<{ label: string; build: (s: GameState) => GameState }> = [
    {
      label: 'SMART_DEFAULT',
      build: (s) => smartActionFn(s, aiIdx),
    },
  ];

  const me = state.players[aiIdx];
  const opp = state.players[other(aiIdx)];

  // 플랜 B: 서포터 리더 교체 선행 플랜 (파수인 Lv.1 우선 + 좌/우 서포터 중복 제거)
  if (!me.actionFlags.switchedLeader) {
    const addedSwitchSlots = new Set<'leftSupport' | 'rightSupport'>();
    const skSlot = (['leftSupport', 'rightSupport'] as const).find((k) =>
      slotHasCode(me.slots[k], 'BP01-008')
    );
    if (skSlot) {
      addedSwitchSlots.add(skSlot);
      candidates.push({
        label: 'SWITCH_SHOREKEEPER_FIRST',
        build: (s) => {
          const sw = switchLeader(s, aiIdx, skSlot);
          if (!sw.success) return smartActionFn(s, aiIdx);
          return smartActionFn(sw.newState, aiIdx);
        },
      });
    }
    if (me.slots.leftSupport && !addedSwitchSlots.has('leftSupport')) {
      candidates.push({
        label: 'SWITCH_LEFT_THEN_SMART',
        build: (s) => {
          const sw = switchLeader(s, aiIdx, 'leftSupport');
          if (!sw.success) return smartActionFn(s, aiIdx);
          return smartActionFn(sw.newState, aiIdx);
        },
      });
    }
    if (me.slots.rightSupport && !addedSwitchSlots.has('rightSupport')) {
      candidates.push({
        label: 'SWITCH_RIGHT_THEN_SMART',
        build: (s) => {
          const sw = switchLeader(s, aiIdx, 'rightSupport');
          if (!sw.success) return smartActionFn(s, aiIdx);
          return smartActionFn(sw.newState, aiIdx);
        },
      });
    }
  }

  // 플랜 B2: 협주가 2장 이상이고 손패가 4장 이하일 때, 협주 충전을 건너뛰고 SMART 진행해 전투/연격 패 보존
  if (!me.actionFlags.chargedConcerto && me.concertoZone.length >= 2 && me.hand.length <= 4) {
    candidates.push({
      label: 'SMART_WITH_CONSERVE',
      build: (s) => {
        const prevCharged = s.players[aiIdx].actionFlags.chargedConcerto;
        const noChargeState: GameState = {
          ...s,
          players: s.players.map((pl, idx) =>
            idx === aiIdx ? { ...pl, actionFlags: { ...pl.actionFlags, chargedConcerto: true } } : pl
          ) as [PlayerState, PlayerState],
        };
        const res = smartActionFn(noChargeState, aiIdx);
        return {
          ...res,
          players: res.players.map((pl, idx) =>
            idx === aiIdx ? { ...pl, actionFlags: { ...pl.actionFlags, chargedConcerto: prevCharged } } : pl
          ) as [PlayerState, PlayerState],
        };
      },
    });
  }

  // 플랜 C: 이미 협주가 1장 이상 있고 패가 4장 이하일 때, 협주 충전을 생략해 전투 패 매수를 보존하는 플랜
  if (!me.actionFlags.chargedConcerto && me.concertoZone.length >= 1 && me.hand.length <= 4 && me.hand.length >= 2) {
    candidates.push({
      label: 'CONSERVE_HAND_NO_CHARGE',
      build: (s) => {
        let cur = cloneGameState(s);
        const p = cur.players[aiIdx];
        // 자기 보충형 Lv.1 진화가 가능하면 그것만 실행
        if (!p.actionFlags.upgraded) {
          for (const k of SLOT_KEYS) {
            const ch = p.slots[k];
            if (!ch || ch.level >= 1) continue;
            const up = findEvolutionCard(p.characterDeck, ch);
            if (!up) continue;
            const uc = baseCode(up.code);
            if (
              ['BP01-023', 'BP01-017', 'BP01-020'].includes(uc) ||
              (uc === 'BP01-003' && p.dropZone.some(isNormalAttackCard))
            ) {
              const discard = pickWeakestHandCard(p);
              if (discard) {
                const uRes = upgradeCharacter(cur, aiIdx, k, up.id, [discard.id]);
                if (uRes.success) cur = uRes.newState;
                break;
              }
            }
          }
        }
        return decideClash(cur, true);
      },
    });
  }

  // 플랜 D: 협주가 부족할 때 가장 약한 카드 1장만 충전하고 바로 배틀 개시
  if (!me.actionFlags.chargedConcerto && me.concertoZone.length === 0 && me.hand.length >= 2) {
    candidates.push({
      label: 'FAST_CHARGE_CLASH',
      build: (s) => {
        const p = s.players[aiIdx];
        const pick = pickWeakestHandCard(p);
        if (!pick) return decideClash(s, true);
        const chRes = chargeConcerto(s, aiIdx, pick.id);
        return decideClash(chRes.success ? chRes.newState : s, true);
      },
    });
  }

  if (candidates.length === 1 && opp.hp <= 8) {
    return smartActionFn(state, aiIdx);
  }

  // 각 후보 플랜을 가상 시뮬레이션하여 대결 결과 기대값이 가장 높은 플랜의 인덱스 선택
  const bestIdx = withFxMuted(() =>
    withSandboxRng(state.turn * 193 + aiIdx * 53, () => {
      const oppResponses = inferOpponentClashResponses(state, other(aiIdx)).slice(0, 4);
      let bestPlanIdx = 0;
      let bestPlanVal = -Infinity;

      for (let i = 0; i < candidates.length; i++) {
        const simBase = cloneGameState(state);
        simBase.players[0].isAi = true;
        simBase.players[1].isAi = true;
        let afterAction = flushSimulatedChoices(candidates[i].build(simBase));

        if (afterAction.phase !== 'CLASH_SET') {
          // 배틀 패스 플랜 평가
          const passVal = evaluateBoardState(afterAction, aiIdx);
          if (passVal > bestPlanVal) {
            bestPlanVal = passVal;
            bestPlanIdx = i;
          }
          continue;
        }

        const myClashId = selectMasterClashCard(afterAction, aiIdx, smartComboFn, smartClashFn);
        if (!myClashId) {
          const val = evaluateBoardState(afterAction, aiIdx) - 2.0;
          if (val > bestPlanVal) {
            bestPlanVal = val;
            bestPlanIdx = i;
          }
          continue;
        }

        let planEv = 0;
        let totalW = 0;
        for (const { card: oppCard, weight } of oppResponses) {
          const clashSim = cloneGameState(afterAction);
          const oppIdx = other(aiIdx);
          let oppCardId: string | null = null;
          if (oppCard) {
            if (clashSim.players[oppIdx].hand.length > 0) {
              clashSim.players[oppIdx].hand[0] = { ...oppCard };
            } else {
              clashSim.players[oppIdx].hand.push({ ...oppCard });
            }
            oppCardId = oppCard.id;
          }
          const turnIdx = clashSim.activePlayerIndex;
          const defIdx = other(turnIdx);
          const turnCardId = turnIdx === aiIdx ? myClashId : oppCardId;
          const defCardId = defIdx === aiIdx ? myClashId : oppCardId;

          let r = setClashCard(clashSim, turnIdx, turnCardId).newState;
          r = flushSimulatedChoices(r);
          r = setClashCard(r, defIdx, defCardId).newState;
          r = flushSimulatedChoices(r);
          r = resolveClash(r);
          r = flushSimulatedChoices(r);
          if (r.phase === 'CLASH_REVEAL') {
            r = flushSimulatedChoices(proceedAfterClashReveal(r));
          }
          if (r.phase === 'COMBO_STEP') {
            r = simulateFastComboRollout(r, smartComboFn);
          }
          planEv += weight * evaluateBoardState(r, aiIdx);
          totalW += weight;
        }
        const finalVal = totalW > 0 ? planEv / totalW : evaluateBoardState(afterAction, aiIdx);
        if (finalVal > bestPlanVal) {
          bestPlanVal = finalVal;
          bestPlanIdx = i;
        }
      }

      return bestPlanIdx;
    })
  );

  // 선택된 최적 플랜을 실제 상태에 1회 정식 실행 (FX 및 RNG 정상 반영)
  let chosenResult = candidates[bestIdx].build(state);

  // 전략적 패스 안전장치: 손패가 0장이 되었거나, 고체력·비우세·1장 이하 상태에서 패스가 압도적으로 유리할 때만 패스
  if (chosenResult.phase === 'CLASH_SET') {
    const remainingHand = chosenResult.players[aiIdx].hand.length;
    if (remainingHand === 0) {
      chosenResult = decideClash(state, false);
    } else if (me.hp >= 15 && opp.hp >= 14 && remainingHand <= 1 && !me.hasDominance) {
      const passAlt = withFxMuted(() => withSandboxRng(71, () => decideClash(cloneGameState(state), false)));
      const passScore = evaluateBoardState(passAlt, aiIdx);
      const clashScore = evaluateBoardState(chosenResult, aiIdx);
      if (passScore > clashScore + 4.0) {
        chosenResult = decideClash(state, false);
      }
    }
  }

  return chosenResult;
}
