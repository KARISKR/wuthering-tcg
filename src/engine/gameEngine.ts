/**
 * Wuthering Waves TCG — V4 Modular Engine Public Facade
 *
 * 구버전 6,912줄 단일 파일(gameEngine.ts)을 아래 6개 도메인 모듈 + 확장팩 플러그인 레지스트리로 분리했습니다:
 * - `./modules/cardRules`         : 캐릭터 스택·카드 속성·유효 코스트·화음 에코 시너지·진화 카드 탐색
 * - `./modules/stateUtils`        : 불변 상태 복제·존(패/덱/트래시/협주) 조작·선택/드로우 큐·로그·승패 판정
 * - `./modules/damageAndPassives` : 데미지/회복 파이프라인·파수인 패시브·보스 에코 타격·캐릭터 진화 스킬
 * - `./modules/clashAndJudgment`  : 대결 카드 세트·배틀 스텝 스킬·속도/상성 판정·TP01/확장팩 판정 효과
 * - `./modules/comboAndBattleEnd` : 연격(COMBO_STEP) 실행·변주 교체·배틀 종료 스텝 처리
 * - `./modules/turnLifecycle`     : 초기 상태·멀리건·스타트/드로우/액션/엔드 페이즈·선택 해결
 * - `./effects/cardEffectRegistry`: 신규 확장팩(2027-01-30 BP02 등) 선언형 카드 효과 플러그인 레지스트리
 * - `./tacticalPreview`           : 전투 HUD 및 수읽기 AI 공용 실시간 스탯(코스트/속도/데미지/시너지) 계산기
 */
export type { CustomDeckConfig } from '../types/tcg';

export * from './modules/cardRules';
export * from './modules/stateUtils';
export * from './modules/damageAndPassives';
export * from './modules/clashAndJudgment';
export * from './modules/comboAndBattleEnd';
export * from './modules/turnLifecycle';
export * from './modules/anomalyTokens';
export * from './effects/cardEffectRegistry';
export * from './tacticalPreview';
