import type { OfficialCardData } from '../officialCards';

/**
 * [2027-01-30 출시 대비] 부스터 팩 제2탄 (BP02) 및 후속 확장팩 카드 데이터 슬롯.
 *
 * 신규 카드 공개/출시 시 아래 배열에 `OfficialCardData` 항목만 추가하면:
 * 1) `OFFICIAL_CARDS`, `ALL_CHARACTERS`, `ACTION_CARD_TEMPLATES`에 자동 병합
 * 2) 카드 도감(`CardCatalogModal`)과 덱 빌더(`DeckBuilder`)에 `BP02` 필터 탭 자동 활성화
 * 3) 덱 공유 코드(`encodeDeckCode` / `decodeDeckCode`) 직렬화 즉시 지원
 * 4) 고유 효과는 `src/engine/packs/bp02Effects.ts`에 선언형 핸들러로 등록
 */
export const BP02_EXPANSION_CARDS: OfficialCardData[] = [];
