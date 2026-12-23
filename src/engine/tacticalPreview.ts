import type { ActionCard, CharacterCard, GameState, PlayerState } from '../types/tcg';
import {
  canPlayerUseActionCard,
  doesCharMatchIntroTarget,
  getAllCardsInSlot,
  getConcertoSonataBonusDamage,
  getEffectiveCardCost,
  getIntroSkillTargetChar,
  isComboDiscardBonusCard,
  isIntroSkillCard,
  isLeaderSkillCard,
  isNormalAttackCard,
  slotHasCharacterSkill,
} from './modules/cardRules';
import { getCardEffect } from './effects/cardEffectRegistry';
import { ensureBuiltInPackEffectsRegistered } from './packs/bp02Effects';

export interface TacticalCardPreview {
  effectiveCost: number;
  costDelta: number;
  effectiveSpeed: number | null;
  speedDelta: number;
  clashDamage: number;
  clashDamageDelta: number;
  comboDamage: number;
  comboDamageDelta: number;
  canUseNow: boolean;
  blockReason?: string;
  synergyTags: string[];
}

function baseCode(code?: string): string {
  return (code || '').split('_')[0];
}

function slotHas(slot: CharacterCard | null | undefined, prefix: string): boolean {
  return getAllCardsInSlot(slot).some((c) => baseCode(c.code) === prefix);
}

function fieldHas(p: PlayerState, prefix: string): boolean {
  return (
    slotHas(p.slots.leader, prefix) ||
    slotHas(p.slots.leftSupport, prefix) ||
    slotHas(p.slots.rightSupport, prefix)
  );
}

/**
 * 현재 보드·리더·우세·협주 화음·상대 취약 패시브를 모두 반영해
 * 손패 카드의 "실제 지불 코스트 / 실제 판정 속도 / 실제 대결·연격 예상 데미지 / 활성 시너지 태그"를 계산한다.
 * 전투 UI(실시간 전술 HUD)와 수읽기 AI가 동일 규칙으로 공유한다.
 */
export function computeCardTacticalPreview(
  state: GameState,
  playerIndex: 0 | 1,
  card: ActionCard
): TacticalCardPreview {
  ensureBuiltInPackEffectsRegistered();

  const p = state.players[playerIndex];
  const opp = state.players[playerIndex === 0 ? 1 : 0];
  const code = baseCode(card.code);
  const tags: string[] = [];

  // 1) 유효 코스트 계산
  const clashCost = getEffectiveCardCost(p, card);
  const isJinhsiComboDiscount =
    state.phase === 'COMBO_STEP' &&
    card.color === 'RED' &&
    (p.slots.leader.characterName === '금희' || p.slots.leader.nameKr.includes('금희')) &&
    p.slots.leader.level >= 1;
  const effectiveCost = isJinhsiComboDiscount ? Math.max(0, clashCost - 1) : clashCost;
  if (effectiveCost < card.cost) tags.push(`코스트 -${card.cost - effectiveCost}`);
  else if (effectiveCost > card.cost) tags.push(`코스트 +${effectiveCost - card.cost}`);

  // 2) 실효 판정 스피드 계산
  let effectiveSpeed: number | null = card.speed !== undefined ? card.speed : null;
  if (effectiveSpeed !== null) {
    if (slotHas(p.slots.leader, 'BP01-027') && card.color === 'RED') {
      effectiveSpeed += 1;
      tags.push('치샤 리더 SPD+1');
    }
    if (card.color === 'BLUE' && (slotHas(p.slots.leader, 'BP01-023') || slotHas(p.slots.leader, 'BP01-022'))) {
      effectiveSpeed += 2;
      tags.push('양양 리더 SPD+2');
    }
    if (code === 'BP01-059' && p.hasDominance && slotHasCharacterSkill(p.slots.leader, '앙코')) {
      effectiveSpeed = 10;
      tags.push('우세 SPD 10');
    }
    if (code === 'TP01-001' && p.hasDominance && slotHasCharacterSkill(p.slots.leader, '파수인')) {
      effectiveSpeed = 14;
      tags.push('우세 SPD 14');
    }
    const plugin = getCardEffect(code);
    if (plugin?.calcBattleSpeed) {
      const customSpd = plugin.calcBattleSpeed({
        state,
        player: p,
        opponent: opp,
        card,
        baseSpeed: effectiveSpeed,
      });
      if (typeof customSpd === 'number') effectiveSpeed = customSpd;
    }
  }

  // 3) 대결 승리 / 연격 시 예상 데미지 계산
  const calcDmg = (isCombo: boolean): number => {
    let dmg = card.damage;
    let effectiveLeader = p.slots.leader;
    if (isCombo && isIntroSkillCard(card)) {
      const targetName = getIntroSkillTargetChar(card);
      const supKey = (['leftSupport', 'rightSupport'] as const).find((k) =>
        doesCharMatchIntroTarget(p.slots[k], targetName)
      );
      if (supKey && p.slots[supKey]) effectiveLeader = p.slots[supKey]!;
    }
    const leaderCards = getAllCardsInSlot(effectiveLeader);

    if (!isCombo) {
      if (card.color === 'RED' && leaderCards.some((lc) => ['BP01-027', 'BP01-030'].includes(baseCode(lc.code)))) {
        dmg += 1;
      }
      if (card.color === 'RED' && leaderCards.some((lc) => baseCode(lc.code) === 'BP01-029')) {
        dmg += 2;
      }
    } else {
      if (card.color === 'RED' && leaderCards.some((lc) => baseCode(lc.code) === 'SD02-005')) {
        dmg += 1;
      }
      if (code === 'SD01-009' || code === 'SD02-009') {
        const tName = getIntroSkillTargetChar(card);
        const matches =
          doesCharMatchIntroTarget(p.slots.leader, tName) ||
          doesCharMatchIntroTarget(p.slots.leftSupport, tName) ||
          doesCharMatchIntroTarget(p.slots.rightSupport, tName);
        if (matches) dmg += 2;
      }
    }

    if (fieldHas(p, 'SD01-005') && card.characterExclusive?.includes('치샤') && isLeaderSkillCard(card)) {
      dmg += 3;
    }
    if (leaderCards.some((lc) => baseCode(lc.code) === 'BP01-001') && card.characterExclusive?.includes('카멜리아') && card.color === 'RED') {
      dmg += 1;
    }
    if (fieldHas(p, 'BP01-011') && card.characterExclusive?.includes('앙코') && card.color === 'RED') {
      dmg += 1;
    }
    if (
      leaderCards.some((lc) => baseCode(lc.code) === 'BP01-015') &&
      card.characterExclusive?.includes('앙코') &&
      isNormalAttackCard(card) &&
      !p.actionFlags?.firstNormalAttackBonusUsed
    ) {
      dmg += 2;
    }

    const aa = p.actionArea || [];
    if (isCombo && code === 'SD02-011' && aa.length + 1 >= 3) dmg += 3;
    if (isCombo && code === 'BP01-050' && [...aa, card].filter(isNormalAttackCard).length >= 2) dmg += 1;
    if (code === 'BP01-055' && p.hp > opp.hp) dmg += 1;
    if (code === 'BP01-074') dmg += aa.length;
    if (isCombo && isComboDiscardBonusCard(card) && p.hand.length >= 2) dmg += 1;

    const sonata = getConcertoSonataBonusDamage(p, card);
    dmg += sonata;

    if (dmg > 0 && slotHas(opp.slots.leader, 'BP01-001')) {
      dmg += 1;
    }
    return dmg;
  };

  const sonataBonus = getConcertoSonataBonusDamage(p, card);
  if (sonataBonus > 0) tags.push(`화음 에코 +${sonataBonus}`);
  if (slotHas(opp.slots.leader, 'BP01-001') && card.damage > 0) tags.push('상대 카멜리아 취약 +1');

  const pluginHint = getCardEffect(code)?.aiHint?.tacticalTag;
  if (pluginHint && (p.hasDominance || !pluginHint.includes('우세'))) {
    tags.push(pluginHint);
  }

  const clashDamage = calcDmg(false);
  const comboDamage = calcDmg(true);
  const usage = canPlayerUseActionCard(p.slots, card, p.actionArea);
  const enoughCost = p.concertoZone.length >= effectiveCost;

  return {
    effectiveCost,
    costDelta: effectiveCost - card.cost,
    effectiveSpeed,
    speedDelta: effectiveSpeed !== null && card.speed !== undefined ? effectiveSpeed - card.speed : 0,
    clashDamage,
    clashDamageDelta: clashDamage - card.damage,
    comboDamage,
    comboDamageDelta: comboDamage - card.damage,
    canUseNow: usage.canUse && enoughCost,
    blockReason: !usage.canUse ? usage.reason : !enoughCost ? '협주 코스트 부족' : undefined,
    synergyTags: tags,
  };
}
