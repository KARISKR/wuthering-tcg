import { LogItem, PlayerState, CustomDeckConfig } from '../types/tcg';
import { GameAction } from '../engine/events';

export interface ReplayV2 {
  format: 2;
  engineVersion: string; // CURRENT_GAME_VERSION. 엔진 규칙이 바뀌면 옛 v2는 재생 불일치 가능 -> 화면에 경고
  start: {
    p0PresetKey: 'STARTER_ROVER' | 'STARTER_CHIXIA';
    p1PresetKey: 'STARTER_ROVER' | 'STARTER_CHIXIA';
    gameMode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER';
    p0Deck: CustomDeckConfig | null;
    p1Deck: CustomDeckConfig | null;
    p0Name?: string;
    p1Name?: string;
    seed: number;
  };
  actions: GameAction[];
  finalFingerprint: string; // 종료 상태 지문
}

export interface BattleReplaySummary {
  id: string;
  timestamp: number;
  gameMode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER';
  totalTurns: number;
  winner: 0 | 1;
  p0Leader: {
    nameKr: string;
    artUrl: string;
    level: number;
    element: string;
  };
  p1Leader: {
    nameKr: string;
    artUrl: string;
    level: number;
    element: string;
  };
  p0Hp: number;
  p1Hp: number;
  p0Name: string;
  p1Name: string;
  totalLogCount: number;
  v2?: ReplayV2;
}

export interface BattleReplayData extends BattleReplaySummary {
  logs: LogItem[];
  v2?: ReplayV2;
  // 각 플레이어 시작/최종 덱 정보 요약
  p0DeckSummary?: {
    leaderName: string;
    leftSupportName?: string;
    rightSupportName?: string;
    actionCardCount: number;
  };
  p1DeckSummary?: {
    leaderName: string;
    leftSupportName?: string;
    rightSupportName?: string;
    actionCardCount: number;
  };
}

import { SAMPLE_BATTLE_REPLAYS } from '../data/sampleReplays';

const STORAGE_KEY = 'wuthering_tcg_replays_v1';
const MAX_REPLAYS = 20;

/**
 * 저장된 리플레이 전체 목록 조회 (최신순)
 * 사용자가 직접 저장하거나 대전 종료 후 생성된 리플레이만 반환합니다.
 */
export function getSavedReplays(): BattleReplayData[] {
  try {
    if (typeof localStorage === 'undefined') {
      return [];
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const list: BattleReplayData[] = JSON.parse(raw);
    if (!Array.isArray(list)) {
      return [];
    }
    // 기본 샘플 더미 리플레이 ID는 목록에서 제외
    const sampleIds = new Set(SAMPLE_BATTLE_REPLAYS.map((s) => s.id));
    const userReplays = list.filter((r) => !sampleIds.has(r.id));
    return userReplays.sort((a, b) => b.timestamp - a.timestamp);
  } catch (e) {
    console.error('Failed to parse saved replays:', e);
    return [];
  }
}

/**
 * [WP8 버그 수정] 리플레이 목록 저장. 브라우저 저장 공간이 부족하면 가장 오래된 리플레이부터 빼면서 다시 시도한다.
 * (이전: 공간이 차면 setItem이 실패해서 방금 끝난 경기의 리플레이가 조용히 저장되지 않았다)
 * list는 최신순이어야 한다. 실제로 저장된 목록을 돌려준다.
 */
function writeReplayList(list: BattleReplayData[]): BattleReplayData[] {
  let current = list;
  for (;;) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
      if (current.length < list.length) {
        console.warn(`[replayManager] 저장 공간이 부족해 오래된 리플레이 ${list.length - current.length}개를 정리했습니다.`);
      }
      return current;
    } catch (e) {
      if (current.length <= 1) throw e;
      current = current.slice(0, -1);
    }
  }
}

/**
 * 기본 명경기 샘플 리플레이 복원
 */
export function restoreSampleReplays(): BattleReplayData[] {
  try {
    const current = getSavedReplays();
    const merged = [...SAMPLE_BATTLE_REPLAYS, ...current].sort((a, b) => b.timestamp - a.timestamp);
    return writeReplayList(merged);
  } catch (e) {
    console.error('Failed to restore sample replays:', e);
    return [...SAMPLE_BATTLE_REPLAYS];
  }
}

/**
 * 현재 경기 데이터로부터 BattleReplayData 객체 생성 (저장은 별도)
 */
export function createBattleReplayData(
  winner: 0 | 1,
  players: [PlayerState, PlayerState],
  logs: LogItem[],
  totalTurns: number,
  gameMode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER',
  v2?: ReplayV2
): BattleReplayData {
  const p0Leader = players[0].slots.leader;
  const p1Leader = players[1].slots.leader;

  // 깔끔하고 직관적인 단축 리플레이 ID 생성 (예: RP-261022-X0LOU)
  const d = new Date();
  const dateStr = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const randTag = Math.random().toString(36).substring(2, 7).toUpperCase();
  const replayId = `RP-${dateStr}-${randTag}`;

  return {
    id: replayId,
    timestamp: Date.now(),
    gameMode,
    totalTurns,
    winner,
    p0Leader: {
      nameKr: p0Leader.nameKr || p0Leader.characterName,
      artUrl: p0Leader.artUrl || p0Leader.underlyingCards?.[0]?.artUrl || '/cards/card_images/BP01-001_방랑자(남)_1985.webp',
      level: p0Leader.level ?? 0,
      element: p0Leader.element,
    },
    p1Leader: {
      nameKr: p1Leader.nameKr || p1Leader.characterName,
      artUrl: p1Leader.artUrl || p1Leader.underlyingCards?.[0]?.artUrl || '/cards/card_images/BP01-001_방랑자(남)_1985.webp',
      level: p1Leader.level ?? 0,
      element: p1Leader.element,
    },
    p0Hp: players[0].hp,
    p1Hp: players[1].hp,
    p0Name: players[0].name,
    p1Name: players[1].name,
    totalLogCount: logs.length,
    logs: [...logs],
    v2,
    p0DeckSummary: {
      leaderName: p0Leader.nameKr,
      leftSupportName: players[0].slots.leftSupport?.nameKr,
      rightSupportName: players[0].slots.rightSupport?.nameKr,
      actionCardCount: players[0].actionDeck.length + players[0].hand.length + players[0].dropZone.length,
    },
    p1DeckSummary: {
      leaderName: p1Leader.nameKr,
      leftSupportName: players[1].slots.leftSupport?.nameKr,
      rightSupportName: players[1].slots.rightSupport?.nameKr,
      actionCardCount: players[1].actionDeck.length + players[1].hand.length + players[1].dropZone.length,
    },
  };
}

/**
 * 생성된 BattleReplayData 객체를 로컬스토리지에 저장
 */
export function saveReplayObject(replay: BattleReplayData): BattleReplayData {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = getSavedReplays();
      // 중복 방지 (동일 id) 및 최대 개수 제한(20개)
      const updated = [replay, ...existing.filter((r) => r.id !== replay.id)].slice(0, MAX_REPLAYS);
      writeReplayList(updated);
    }
  } catch (e) {
    console.error('Failed to save battle replay:', e);
  }
  return replay;
}

/**
 * 게임 종료 시 리플레이 자동/수동 저장
 */
export function saveBattleReplay(
  winner: 0 | 1,
  players: [PlayerState, PlayerState],
  logs: LogItem[],
  totalTurns: number,
  gameMode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER'
): BattleReplayData {
  const replay = createBattleReplayData(winner, players, logs, totalTurns, gameMode);
  return saveReplayObject(replay);
}

/**
 * 특정 리플레이 단건 삭제
 */
export function deleteBattleReplay(replayId: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const existing = getSavedReplays();
    const updated = existing.filter((r) => r.id !== replayId);
    writeReplayList(updated);
    return true;
  } catch (e) {
    console.error('Failed to delete battle replay:', e);
    return false;
  }
}

/**
 * 전체 리플레이 초기화
 */
export function clearAllBattleReplays(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch (e) {
    console.error('Failed to clear battle replays:', e);
    return false;
  }
}

/**
 * 리플레이 JSON 내보내기/다운로드
 */
export function exportReplayToJson(replay: BattleReplayData) {
  const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(replay, null, 2));
  const downloadAnchor = document.createElement('a');
  downloadAnchor.setAttribute('href', dataStr);
  const safeTitle = `${replay.p0Leader.nameKr}_vs_${replay.p1Leader.nameKr}_${replay.totalTurns}T`.replace(/[^\w\uAC00-\uD7A3_-]/g, '_');
  downloadAnchor.setAttribute('download', `wuthering_replay_${safeTitle}_${Date.now()}.json`);
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
}

/**
 * 외부 JSON 문자열을 파싱하여 리플레이 목록에 추가
 */
export function importReplayFromJson(jsonString: string): { success: boolean; replay?: BattleReplayData; error?: string } {
  try {
    const data = JSON.parse(jsonString);
    if (!data || typeof data !== 'object') {
      return { success: false, error: '올바른 JSON 데이터 형식이 아닙니다.' };
    }
    if (!Array.isArray(data.logs) || data.totalTurns === undefined || !data.p0Leader || !data.p1Leader) {
      return { success: false, error: '명조 TCG 리플레이 규격에 필수적인 데이터(로그, 리더 정보 등)가 누락되었습니다.' };
    }

    // 새로운 고유 ID 부여
    const importedReplay: BattleReplayData = {
      ...data,
      id: `imported-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      timestamp: data.timestamp || Date.now(),
    };

    const existing = getSavedReplays();
    const updated = [importedReplay, ...existing.filter((r) => r.id !== importedReplay.id)].slice(0, MAX_REPLAYS);
    writeReplayList(updated);

    return { success: true, replay: importedReplay };
  } catch (err: any) {
    return { success: false, error: err?.message || 'JSON 파싱 중 오류가 발생했습니다.' };
  }
}

/**
 * 리플레이 데이터를 공유용 깔끔한 리플레이 코드(ID)로 반환
 */
export function encodeReplayToShareCode(replay: BattleReplayData): string {
  return replay.id;
}

/**
 * 리플레이 코드(ID) 또는 파일/JSON 데이터로부터 리플레이 검색 및 불러오기
 */
export function importReplayFromCodeOrJson(input: string): { success: boolean; replay?: BattleReplayData; error?: string } {
  try {
    const clean = input.trim();
    if (!clean) {
      return { success: false, error: '리플레이 코드 또는 JSON 데이터를 입력해주세요.' };
    }

    // 1. 저장된 리플레이 ID로 검색 (예: RP-261022-X0LOU 또는 replay-...)
    const existing = getSavedReplays();
    const foundById = existing.find(
      (r) => r.id.toLowerCase() === clean.toLowerCase() || r.id.toLowerCase().includes(clean.toLowerCase())
    );
    if (foundById) {
      return { success: true, replay: foundById };
    }

    // 2. 단축/레거시 Base64 공유 코드 (WTRP-...) 파싱 지원
    if (clean.startsWith('WTRP-')) {
      const rawBase64 = clean.replace(/^WTRP-/, '');
      const decodedJson = decodeURIComponent(
        Array.from(atob(rawBase64))
          .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
          .join('')
      );
      return importReplayFromJson(decodedJson);
    }

    // 3. 일반 JSON 데이터인 경우
    if (clean.startsWith('{') && clean.endsWith('}')) {
      return importReplayFromJson(clean);
    }

    return {
      success: false,
      error: `입력하신 코드 [${clean}]에 해당하는 리플레이를 현재 브라우저 저장소에서 찾을 수 없습니다. 다른 기기의 리플레이인 경우 [파일 불러오기]를 이용해주세요.`,
    };
  } catch (e: any) {
    return { success: false, error: '유효한 리플레이 코드 또는 JSON 데이터가 아닙니다.' };
  }
}

/**
 * File 객체로부터 리플레이 파일 불러오기
 */
export async function importReplayFromFile(file: File): Promise<{ success: boolean; replay?: BattleReplayData; error?: string }> {
  try {
    const text = await file.text();
    return importReplayFromCodeOrJson(text);
  } catch {
    return { success: false, error: '파일을 읽는 도중 오류가 발생했습니다.' };
  }
}

/**
 * 서버에 저장된 공개 멀티배틀 리플레이 목록(요약본) 조회
 */
export async function fetchPublicReplayIndex(): Promise<BattleReplaySummary[]> {
  try {
    const res = await fetch(`/api/community?type=replays&summary=1&t=${Date.now()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const json: any = await res.json();
    return Array.isArray(json?.replays) ? json.replays : [];
  } catch (err) {
    console.warn('[Public Replay Index Fetch Error]:', err);
    return [];
  }
}

/**
 * 특정 공개 멀티배틀 리플레이 상세 데이터 조회 (재생 클릭 시 호출)
 */
export async function fetchPublicReplayDetail(replayId: string): Promise<BattleReplayData | null> {
  try {
    const res = await fetch(`/api/community?type=replays&id=${encodeURIComponent(replayId)}&t=${Date.now()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    if (json && Array.isArray(json.logs)) {
      return json as BattleReplayData;
    }
    return null;
  } catch (err) {
    console.warn('[Public Replay Detail Fetch Error]:', err);
    return null;
  }
}

/**
 * 공개 리플레이 등록 자격 판정:
 * - 온라인 멀티플레이(MULTIPLAYER) 또는 싱글 AI 대전(AI)
 * - 6턴 이상 진행
 * - 어느 한쪽의 HP가 0 이하로 결착(항복/중도 이탈 제외)
 * - 로그 8건 이상
 */
export function isEligiblePublicReplay(
  replay: Pick<BattleReplayData, 'gameMode' | 'totalTurns' | 'p0Hp' | 'p1Hp' | 'logs'>
): boolean {
  const isAllowedMode = replay.gameMode === 'MULTIPLAYER' || replay.gameMode === 'AI';
  const isKoFinish = replay.p0Hp <= 0 || replay.p1Hp <= 0;
  return isAllowedMode && replay.totalTurns >= 6 && isKoFinish && replay.logs.length >= 8;
}

/**
 * 대전 종료 시(멀티배틀 방장 또는 싱글 AI 대전) 서버에 공개 리플레이 자동 업로드
 * 덱 유출을 방지하기 위해 덱 원본 목록을 제거하고 순수 경기 스냅샷/로그만 전송
 */
export async function uploadPublicMultiplayerReplay(replay: BattleReplayData): Promise<boolean> {
  try {
    if (!isEligiblePublicReplay(replay)) {
      return false;
    }

    const payload = {
      id: replay.id,
      timestamp: replay.timestamp,
      gameMode: replay.gameMode === 'AI' ? 'AI' : 'MULTIPLAYER',
      totalTurns: replay.totalTurns,
      winner: replay.winner,
      p0Leader: replay.p0Leader,
      p1Leader: replay.p1Leader,
      p0Hp: replay.p0Hp,
      p1Hp: replay.p1Hp,
      p0Name: replay.p0Name,
      p1Name: replay.p1Name,
      logs: replay.logs,
      ...(replay.v2 ? { v2: replay.v2 } : {}),
    };

    const res = await fetch('/api/community?type=replays', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch (err) {
    console.warn('[Public Replay Upload Error]:', err);
    return false;
  }
}

export const uploadPublicReplay = uploadPublicMultiplayerReplay;

