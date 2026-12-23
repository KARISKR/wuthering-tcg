import {
  ActionCard,
  CharacterCard,
  PlayerState,
} from '../../types/tcg';
import { OFFICIAL_CARDS } from '../../data/officialCards';
import { getCardEffect } from '../effects/cardEffectRegistry';

// 동일 캐릭터 여부 판별 헬퍼 (방랑자(남)과 방랑자(여)는 절대 서로 다른 캐릭터!)
export function isSameCharacter(charA: CharacterCard | undefined, charB: CharacterCard | undefined): boolean {
  if (!charA || !charB) return false;

  const isAFemale = charA.nameKr.includes('방랑자(여)') || charA.characterName.includes('방랑자(여)');
  const isAMale = charA.nameKr.includes('방랑자(남)') || charA.characterName.includes('방랑자(남)');
  const isBFemale = charB.nameKr.includes('방랑자(여)') || charB.characterName.includes('방랑자(여)');
  const isBMale = charB.nameKr.includes('방랑자(남)') || charB.characterName.includes('방랑자(남)');

  if (isAFemale || isBFemale || isAMale || isBMale) {
    if (isAFemale && isBFemale) return true;
    if (isAMale && isBMale) return true;
    return false;
  }

  return charA.characterName === charB.characterName || charA.nameKr === charB.nameKr;
}

/**
 * 캐릭터 슬롯에 중첩되어 있는 모든 카드 반환
 * (공식 룰 504.4.1: 캐릭터 카드 아래에 겹쳐 놓은 카드의 스킬은 계속 유효)
 */
export function getAllCardsInSlot(slot: CharacterCard | null | undefined): CharacterCard[] {
  if (!slot) return [];
  return [...(slot.underlyingCards || []), slot];
}

export interface ActiveCharacterCardInfo {
  card: CharacterCard;
  isLeader: boolean;
  slotKey: 'leader' | 'leftSupport' | 'rightSupport';
}

/**
 * 플레이어 필드에 활성화되어 있는 모든 캐릭터 카드와 포지션 정보 반환
 */
export function getActiveCharacterCards(player: PlayerState): ActiveCharacterCardInfo[] {
  const result: ActiveCharacterCardInfo[] = [];
  const slots: ('leader' | 'leftSupport' | 'rightSupport')[] = ['leader', 'leftSupport', 'rightSupport'];
  for (const slotKey of slots) {
    const slot = player.slots[slotKey];
    if (!slot) continue;
    const isLeader = slotKey === 'leader';
    const cards = getAllCardsInSlot(slot);
    for (const card of cards) {
      result.push({ card, isLeader, slotKey });
    }
  }
  return result;
}

/**
 * 특정 조건의 캐릭터 카드 스킬이 현재 활성 상태인지 검사
 */
export function hasActiveCharacterSkill(
  player: PlayerState,
  predicate: (info: ActiveCharacterCardInfo) => boolean
): boolean {
  return getActiveCharacterCards(player).some(predicate);
}

/**
 * 캐릭터 슬롯이 특정 캐릭터의 특정 레벨 이상 스킬을 보유(상속)하고 있는지 검사
 */
export function slotHasCharacterSkill(
  slot: CharacterCard | null | undefined,
  characterName: string,
  minLevel?: number
): boolean {
  if (!slot) return false;
  const cards = getAllCardsInSlot(slot);
  return cards.some((c) => {
    const match = c.characterName === characterName || c.nameKr.includes(characterName);
    if (!match) return false;
    if (minLevel === undefined) return true;
    return c.level >= minLevel;
  });
}

/**
 * 플레이어의 전체 필드 슬롯(리더, 서포트) 중 특정 캐릭터/레벨 스킬을 보유한 슬롯이 있는지 검사
 */
export function playerHasCharacterSkill(
  player: PlayerState,
  characterName: string,
  minLevel?: number,
  leaderOnly: boolean = false
): boolean {
  if (slotHasCharacterSkill(player.slots.leader, characterName, minLevel)) {
    return true;
  }
  if (!leaderOnly) {
    if (slotHasCharacterSkill(player.slots.leftSupport, characterName, minLevel)) return true;
    if (slotHasCharacterSkill(player.slots.rightSupport, characterName, minLevel)) return true;
  }
  return false;
}

// 캐릭터 일치 여부 판별 헬퍼 (방랑자(여) vs 방랑자(남) 정확한 분리 검증 포함)
export function isCharacterMatching(char: CharacterCard | null | undefined, exclusive: string | undefined): boolean {
  if (!char || !exclusive) return false;
  const exclusiveClean = exclusive.trim();
  if (exclusiveClean === '일반' || exclusiveClean === '-') return true;

  const charName = char.characterName || char.nameKr || '';

  if (exclusiveClean.includes('방랑자(여)')) {
    return charName.includes('방랑자(여)');
  }
  if (exclusiveClean.includes('방랑자(남)')) {
    return charName.includes('방랑자(남)');
  }

  return exclusiveClean.includes(charName) || charName.includes(exclusiveClean);
}

// 카드가 【리더 스킬】(리더 전용 발동 조건)을 요구하는지 판별
export function isLeaderSkillCard(card: ActionCard): boolean {
  const desc = card.description || '';
  const feat = (card as any).feature || '';
  return (
    desc.includes('【리더 스킬】') ||
    desc.includes('【리더스킬】') ||
    desc.includes('리더 스킬(자신의 리더가') ||
    desc.includes('자신의 리더가 이 카드의 전용 캐릭터일 경우에만 사용 가능') ||
    feat.includes('리더 스킬')
  );
}

export interface CharacterSlotsLike {
  leader: CharacterCard;
  leftSupport?: CharacterCard | null;
  rightSupport?: CharacterCard | null;
}

// <에코> 카드 판별 통합 헬퍼
export function isEchoCard(card: any): boolean {
  if (!card || card.kind !== 'ACTION') return false;
  const feat = card.feature || '';
  const desc = card.description || '';
  const baseCode = (card.code || '').split('_')[0];
  return (
    feat.includes('에코') ||
    desc.includes('동시에 1장의 <에코>만') ||
    (baseCode >= 'BP01-034' && baseCode <= 'BP01-043')
  );
}

// 공식 규칙에 따른 액션 카드 사용 가능 여부 판별
// 1. 일반 공용 카드: 누구나 사용 가능
// 2. 【리더 스킬】 카드: 해당 캐릭터가 '현재 리더(중앙)' 자리에 있어야만 발동 가능
// 3. 비(非) 리더 스킬 전용 카드: 해당 캐릭터가 '전장 3인 파티(리더 또는 좌/우 서포터)'에 존재하면 자유롭게 사용 가능!
// 4. <에코> 카드: 자신의 액션 에리어에는 동시에 1장의 <에코>만 존재할 수 있음
export function canPlayerUseActionCard(
  slots: CharacterSlotsLike,
  card: ActionCard,
  actionArea?: ActionCard[]
): { canUse: boolean; reason?: string } {
  if (actionArea && isEchoCard(card) && actionArea.some(isEchoCard)) {
    return {
      canUse: false,
      reason: '자신의 액션 에리어에는 동시에 1장의 <에코>만 존재할 수 있습니다.',
    };
  }

  if (!card.characterExclusive || card.characterExclusive === '일반' || card.characterExclusive === '-') {
    return { canUse: true };
  }

  const exclusive = card.characterExclusive;

  // 1. 【리더 스킬】이 붙어있는 카드: 현재 리더가 해당 캐릭터여야만 발동 가능
  if (isLeaderSkillCard(card)) {
    if (isCharacterMatching(slots.leader, exclusive)) {
      return { canUse: true };
    }
    return {
      canUse: false,
      reason: `【리더 스킬】은 [${exclusive}] 캐릭터가 현재 리더일 때만 사용할 수 있습니다.`,
    };
  }

  // 2. 【리더 스킬】이 없는 일반 전용 카드: 전장(리더 또는 서포터)에 해당 캐릭터가 존재하면 발동 가능
  const inLeader = isCharacterMatching(slots.leader, exclusive);
  const inLeftSupport = isCharacterMatching(slots.leftSupport, exclusive);
  const inRightSupport = isCharacterMatching(slots.rightSupport, exclusive);

  if (inLeader || inLeftSupport || inRightSupport) {
    return { canUse: true };
  }

  return {
    canUse: false,
    reason: `이 카드는 파티(리더 또는 서포터)에 [${exclusive}] 캐릭터가 있어야 사용할 수 있습니다.`,
  };
}

// 전용 카드 사용 가능 여부 판별 헬퍼 (하위 호환 지원)
export function canLeaderUseCard(
  leaderOrSlots: CharacterCard | CharacterSlotsLike | undefined,
  card: ActionCard
): boolean {
  if (!leaderOrSlots) {
    return !card.characterExclusive || card.characterExclusive === '일반' || card.characterExclusive === '-';
  }

  if ('leader' in leaderOrSlots) {
    return canPlayerUseActionCard(leaderOrSlots, card).canUse;
  }

  const char = leaderOrSlots as CharacterCard;
  if (!card.characterExclusive || card.characterExclusive === '일반' || card.characterExclusive === '-') {
    return true;
  }

  // 단일 캐릭터만 전달된 경우:
  if (isLeaderSkillCard(card)) {
    return isCharacterMatching(char, card.characterExclusive);
  }
  return isCharacterMatching(char, card.characterExclusive);
}

// <일반 공격>/<기본 공격> 카드 판별 통합 헬퍼 (카멜리아, 앙코, 치샤 등 공식 룰 매칭)
export function isNormalAttackCard(card: any): boolean {
  if (!card || card.kind !== 'ACTION') return false;
  const name = card.nameKr || '';
  const feat = card.feature || '';
  const desc = card.description || '';
  const code = (card.code || '').split('_')[0];

  return (
    name.includes('일반 공격') ||
    name.includes('기본 공격') ||
    name.includes('일반공격') ||
    feat.includes('일반 공격') ||
    feat.includes('기본 공격') ||
    desc.includes('<일반 공격>') ||
    code === 'BP01-044' || // 육성·일반 공격
    code === 'SD01-007' || // 펑펑·일반 공격
    code === 'SD01-012' || // 날카로운 바람·일반 공격
    code === 'SD01-017' || // 소리의 변화·일반 공격
    code === 'SD02-007' || // 달빛의 서리·일반 공격
    code === 'SD02-012' || // 차가운 빛·일반 공격
    code === 'SD02-017' || // 소리의 변화·일반 공격
    code === 'BP01-052' || // 근원의 추구·일반 공격
    code === 'BP01-059' || // 그늘이와 구름이 출격·일반 공격
    code === 'BP01-060'    // 양치기 소녀의 길·강공격 (<기본 공격,강공격,용융>)
  );
}

// <체공> (Aerial) 카드 판별 통합 헬퍼 (공식 카드 특성 매칭)
/** 소리의 변화·강공격 (BP01-065/067): 【콤보】 패 1장을 버릴 수 있고, 버리면 데미지 +1 */
export function isComboDiscardBonusCard(card: { code?: string } | null | undefined): boolean {
  const code = (card?.code || '').split('_')[0];
  return code === 'BP01-065' || code === 'BP01-067';
}

export function isAerialCard(card: any): boolean {
  if (!card) return false;
  const feat = card.feature || '';
  const desc = card.description || '';
  const name = card.nameKr || '';
  const code = (card.code || '').split('_')[0];
  return (
    feat.includes('체공') ||
    desc.includes('체공') ||
    desc.includes('<체공>') ||
    name.includes('체공') ||
    code === 'SD01-015' || // 점프 (이동,체공)
    code === 'SD01-021' || // 로프 (탐색 모듈,체공)
    code === 'SD02-021' || // 로프 (탐색 모듈,체공)
    code === 'BP01-069'    // 날개의 뜻·회피 (회피,체공)
  );
}

// 액션 카드 유효 코스트 계산 헬퍼 (BP01-062 우세 코스트 감면 및 SD01-016 북풍의 소용돌이 적색 코스트 페널티 반영)
export function getEffectiveCardCost(player: PlayerState, card: ActionCard): number {
  let effectiveCost = card.cost;
  const baseCode = (card.code || '').split('_')[0];
  if (baseCode === 'BP01-062' && player.hasDominance) {
    effectiveCost = Math.max(0, effectiveCost - 1);
  }
  if (card.color === 'RED' && player.tempCostPenaltyRed && player.tempCostPenaltyRed > 0) {
    effectiveCost += player.tempCostPenaltyRed;
  }
  const plugin = getCardEffect(card.code);
  if (plugin?.calcCostDelta) {
    effectiveCost = Math.max(0, effectiveCost + plugin.calcCostDelta({ player, card, baseCost: effectiveCost }));
  }
  return effectiveCost;
}

// 협주 에리어 코스트 지불 헬퍼 (자동 소모 시 에코 카드 보존 우선)

// 0코스트 프리즘/후슈슈 에코 5종 【협주】 시너지 데미지 보너스 계산
const SONATA_ECHO_CONFIG = [
  { prismCode: 'BP01-034', sonataTag: '솟구치는 용암', partnerCode: 'BP01-035', elementTag: '용융' },
  { prismCode: 'BP01-036', sonataTag: '야밤의 서리', partnerCode: 'BP01-037', elementTag: '응결' },
  { prismCode: 'BP01-038', sonataTag: '스쳐가는 바람', partnerCode: 'BP01-039', elementTag: '기류' },
  { prismCode: 'BP01-040', sonataTag: '빛을 삼키는 해', partnerCode: 'BP01-041', elementTag: '인멸' },
  { prismCode: 'BP01-042', sonataTag: '빛나는 별', partnerCode: 'BP01-043', elementTag: '회절' },
] as const;

export function hasCardElementTag(card: ActionCard | null | undefined, elementTag: string): boolean {
  if (!card) return false;
  const feat = card.feature || (card as any).rawOfficial?.feature || '';
  return feat.includes(elementTag);
}

export function getConcertoSonataBonusDamage(player: PlayerState, card: ActionCard): number {
  let bonus = 0;
  const prevUsedCards = (player.actionArea || []).filter((c) => c.id !== card.id);

  for (const cfg of SONATA_ECHO_CONFIG) {
    if (!hasCardElementTag(card, cfg.elementTag)) continue;
    // 이번 턴에 자신이 처음 사용한 해당 속성 카드인지 확인
    const alreadyUsedElement = prevUsedCards.some((c) => hasCardElementTag(c, cfg.elementTag));
    if (alreadyUsedElement) continue;

    // 협주 에리어에 해당 프리즘 에코가 있고, 동일 화음의 다른 카드명 에코가 최소 2종류 이상 존재하는지 확인
    const matchingSonataCards = player.concertoZone.filter((c) => {
      const baseCode = (c.code || '').split('_')[0];
      const feat = c.feature || '';
      return baseCode === cfg.prismCode || baseCode === cfg.partnerCode || feat.includes(cfg.sonataTag);
    });
    const distinctCodes = new Set(matchingSonataCards.map((c) => (c.code || '').split('_')[0]));
    const prismCount = matchingSonataCards.filter((c) => (c.code || '').split('_')[0] === cfg.prismCode).length;

    if (prismCount > 0 && distinctCodes.size >= 2) {
      bonus += prismCount;
    }
  }
  const plugin = getCardEffect(card.code);
  if (plugin?.calcBonusDamage) {
    bonus += plugin.calcBonusDamage({ player, card, isComboStep: false, actionArea: player.actionArea || [] });
  }
  return bonus;
}


// 캐릭터 진화 카드 탐색 헬퍼 (다음 레벨 Lv+1)
export function findEvolutionCard(characterDeck: CharacterCard[], slotChar: CharacterCard): CharacterCard | undefined {
  return characterDeck.find((c) => {
    if (slotChar.nameKr.includes('방랑자(여)')) return c.nameKr.includes('방랑자(여)') && c.level === slotChar.level + 1;
    if (slotChar.nameKr.includes('방랑자(남)')) return c.nameKr.includes('방랑자(남)') && c.level === slotChar.level + 1;
    const name = slotChar.characterName || slotChar.nameKr;
    return (c.nameKr.includes(name) || (c.characterName && c.characterName.includes(name))) && c.level === slotChar.level + 1;
  });
}

// 특정 캐릭터의 최고 진화(Lv.2) 카드 탐색 헬퍼
export function findLv2Card(characterDeck: CharacterCard[], slotChar: CharacterCard): CharacterCard | undefined {
  return characterDeck.find((c) => {
    if (slotChar.nameKr.includes('방랑자(여)')) return c.nameKr.includes('방랑자(여)') && c.level === 2;
    if (slotChar.nameKr.includes('방랑자(남)')) return c.nameKr.includes('방랑자(남)') && c.level === 2;
    const name = slotChar.characterName || slotChar.nameKr;
    return (c.nameKr.includes(name) || (c.characterName && c.characterName.includes(name))) && c.level === 2;
  });
}

// 특정 캐릭터의 모든 Lv.2 카드 목록 탐색 헬퍼 (그늘이의 대폭주 등 카드 효과 레벨업 선택용, BP01-011 포함)
export function findAllLv2Cards(characterDeck: CharacterCard[], slotChar: CharacterCard): CharacterCard[] {
  return characterDeck.filter((c) => isSameCharacter(c, slotChar) && c.level === 2);
}

// 공식 룰 603.1.2.2: 선택한 캐릭터와 레벨이 동일하거나 1단계 높은, 동명의 캐릭터 카드 전체 탐색
export function findAllUpgradableCards(characterDeck: CharacterCard[], slotChar: CharacterCard): CharacterCard[] {
  return characterDeck.filter(
    (c) =>
      isSameCharacter(c, slotChar) &&
      (c.level === slotChar.level + 1 || c.level === slotChar.level) &&
      c.code !== 'BP01-011'
  );
}

// <변주 스킬> 카드 여부 및 대상 캐릭터 판별 헬퍼
const INTRO_SKILL_TARGET_MAP: Record<string, string> = {
  'SD01-009': '치샤',       // 도약의 불빛
  'SD01-014': '양양',       // 숨결
  'SD01-019': '방랑자(여)', // 진동 소리 (방랑자 여)
  'SD02-009': '금희',       // 반룡의 빛
  'SD02-014': '산화',       // 차가운 눈꽃
  'SD02-019': '방랑자(남)', // 진동 소리 (방랑자 남)
  'BP01-046': '카멜리아',   // 팔천의 춘추
  'BP01-054': '파수인',     // 계발
  'BP01-063': '앙코',       // 양들의 도움
};

export function isIntroSkillCard(card: { code?: string; nameKr?: string; feature?: string } | null | undefined): boolean {
  if (!card) return false;
  const baseCode = (card.code || '').split('_')[0];
  if (INTRO_SKILL_TARGET_MAP[baseCode]) return true;
  if (card.feature && card.feature.includes('변주 스킬')) return true;
  if (card.nameKr && card.nameKr.includes('변주 스킬')) return true;
  return false;
}

export function getIntroSkillTargetChar(card: { code?: string; characterExclusive?: string; characterName?: string } | null | undefined): string | null {
  if (!card) return null;
  const baseCode = (card.code || '').split('_')[0];
  if (INTRO_SKILL_TARGET_MAP[baseCode]) return INTRO_SKILL_TARGET_MAP[baseCode];
  return card.characterExclusive || card.characterName || null;
}

export function doesCharMatchIntroTarget(char: CharacterCard | null | undefined, targetName: string | null): boolean {
  if (!char || !targetName) return false;
  if (targetName === '방랑자(여)') {
    return char.nameKr.includes('방랑자(여)') || char.characterName.includes('방랑자(여)');
  }
  if (targetName === '방랑자(남)') {
    return char.nameKr.includes('방랑자(남)') || char.characterName.includes('방랑자(남)');
  }
  return char.characterName === targetName || char.nameKr.includes(targetName);
}


// ==========================================
// 1. 초기 상태 생성
// ==========================================

