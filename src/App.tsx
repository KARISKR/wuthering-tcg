import React, { useState, useEffect, Suspense, lazy } from 'react';
import { Lobby } from './components/Lobby';
import type { CustomDeckConfig } from './components/DeckBuilder';
import type { BattleReplayData } from './utils/replayManager';
import { bgmManager } from './utils/bgmManager';
import { MAINTENANCE_CONFIG } from './config/maintenanceConfig';
import { MaintenanceScreen } from './components/MaintenanceScreen';
import type { MultiplayerRole, MultiplayerSessionData } from './types/multiplayer';
import type { GameState } from './types/tcg';
import type { AiLevel } from './engine/aiPlayer';
import { buildGauntletOpponent } from './utils/careerManager';
import { MULTIPLAYER_SESSION_STORAGE_KEY } from './types/multiplayer';
import { Wifi, RotateCcw, X } from 'lucide-react';
import { MobileOrientationGuard } from './components/MobileOrientationGuard';


function getSavedMultiplayerSession(): MultiplayerSessionData | null {
  try {
    const raw = localStorage.getItem(MULTIPLAYER_SESSION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as MultiplayerSessionData;
  } catch {
    return null;
  }
}

function clearSavedMultiplayerSession(): void {
  try {
    localStorage.removeItem(MULTIPLAYER_SESSION_STORAGE_KEY);
  } catch {}
}

const GameBoard = lazy(() => import('./components/GameBoard').then((m) => ({ default: m.GameBoard })));
const DeckBuilder = lazy(() => import('./components/DeckBuilder').then((m) => ({ default: m.DeckBuilder })));
const BattleReplayStage = lazy(() => import('./components/BattleReplayStage').then((m) => ({ default: m.BattleReplayStage })));
const BattleReplayV2Stage = lazy(() => import('./components/battle/BattleReplayV2Stage').then((m) => ({ default: m.BattleReplayV2Stage })));
const ScriptedTutorialBattle = lazy(() => import('./components/ScriptedTutorialBattle').then((m) => ({ default: m.ScriptedTutorialBattle })));
const CommunityBoard = lazy(() => import('./components/CommunityBoard').then((m) => ({ default: m.CommunityBoard })));
const SandboxSetup = lazy(() => import('./components/SandboxSetup').then((m) => ({ default: m.SandboxSetup })));

export function App() {
  const [currentView, setCurrentView] = useState<'LOBBY' | 'BATTLE' | 'DECK_BUILDER' | 'REPLAY_STAGE' | 'BOARD' | 'SANDBOX'>('LOBBY');
  const [previousView, setPreviousView] = useState<'LOBBY' | 'BATTLE'>('LOBBY');
  const [battleMode, setBattleMode] = useState<'AI' | 'SOLO_DUAL' | 'MULTIPLAYER'>('AI');
  const [multiplayerRole, setMultiplayerRole] = useState<MultiplayerRole | null>(null);
  const [savedSessionToResume, setSavedSessionToResume] = useState<MultiplayerSessionData | null>(null);
  // 새로고침·재개로 다시 여는 대전. GameBoard가 새 게임 대신 이 상태로 시작한다 (없으면 새 게임 상태가 저장분을 덮어썼다)
  const [resumeSession, setResumeSession] = useState<MultiplayerSessionData | null>(null);
  // 카드 테스트 모드에서 「시작」한 장면 (GameBoard가 이 상태로 시작)
  const [sandboxState, setSandboxState] = useState<GameState | null>(null);
  const [isTutorialBattle, setIsTutorialBattle] = useState(false);
  const [customDeck, setCustomDeck] = useState<CustomDeckConfig | null>(null);
  const [opponentDeck, setOpponentDeck] = useState<CustomDeckConfig | null>(null);
  const [aiLevel, setAiLevel] = useState<AiLevel>('SMART');
  const [gauntletRound, setGauntletRound] = useState<number | null>(null);
  const [gauntletBossTitle, setGauntletBossTitle] = useState<string | undefined>(undefined);
  const [battleInstanceKey, setBattleInstanceKey] = useState<number>(0);
  const [activeReplay, setActiveReplay] = useState<BattleReplayData | null>(null);
  const [boardInitialPostId, setBoardInitialPostId] = useState<string | null>(null);

  // 멀티플레이 세션 복구 확인 (브라우저 종료 또는 새로고침 후 복구 지원)
  useEffect(() => {
    const session = getSavedMultiplayerSession();
    if (session && Date.now() - session.timestamp < 10 * 60 * 1000 && session.lastGameState) {
      // 관전자는 새로고침 시 대결 복구 토스트 없이 세션 정리
      if (session.role === 'SPECTATOR') {
        clearSavedMultiplayerSession();
        return;
      }

      // 배틀 도중 새로고침된 경우 배틀 화면으로 즉시 자동 복귀
      if (window.location.hash.toLowerCase().includes('battle')) {
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setBattleMode('MULTIPLAYER');
        setMultiplayerRole(session.role);
        setCustomDeck(session.myProfile.customDeck || null);
        setOpponentDeck(session.opponentProfile?.customDeck || null);
        setResumeSession(session);
        setCurrentView('BATTLE');
        import('./services/multiplayerService').then(({ multiplayerService }) => {
          multiplayerService.attemptReconnect().catch((e) => {
            console.warn('Auto-reconnect on reload failed:', e);
          });
        });
      } else {
        setSavedSessionToResume(session);
      }
    }
  }, []);

  // 점검 모드 관리자 우회 상태 (우회는 점검 화면의 관리자 키 입력 → 서버 ADMIN_KEY 확인으로만)
  // (예전: 주소에 붙이는 우회 키가 배포된 JS에 문자열로 들어 있었다)
  const [isMaintenanceBypassed, setIsMaintenanceBypassed] = useState<boolean>(
    () => sessionStorage.getItem('wuthering_maintenance_bypass') === 'true'
  );

  const isMaintenanceActive =
    MAINTENANCE_CONFIG.enabled &&
    !isMaintenanceBypassed &&
    new Date(MAINTENANCE_CONFIG.targetEndTime).getTime() > Date.now();

  // URL 해시 라우팅 지원 (각 화면별 고유 URL 주소 제공)
  useEffect(() => {
    const checkHash = () => {
      const rawHash = window.location.hash.toLowerCase();
      const hash = rawHash.replace('#/', '#');
      if (hash === '#board') {
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setCurrentView('BOARD');
      } else if (hash === '#deck-builder' || hash === '#deckbuilder') {
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setCurrentView('DECK_BUILDER');
      } else if (hash === '#tutorial-battle' || hash === '#tutorial' || hash === '#interactive-tutorial') {
        setIsTutorialBattle(true);
        setCurrentView('BATTLE');
      } else if (hash === '#battle-stage' || hash === '#m-battle-stage' || hash === '#m-battle') {
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setCurrentView('BATTLE');
      } else if (hash === '#sandbox') {
        // 카드 테스트 모드 (관리자 전용, 확인은 SandboxSetup에서)
        setIsTutorialBattle(false);
        setCurrentView('SANDBOX');
      } else if (hash === '#replay-stage') {
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setCurrentView('REPLAY_STAGE');
      } else {
        // 빈 해시, #, #battle, #preset, #card-gallery, #shared-decks 등 모든 로비 화면/모달 라우트
        setIsTutorialBattle(false);
        bgmManager.unlockTrack();
        setCurrentView('LOBBY');
      }
    };

    checkHash();
    window.addEventListener('hashchange', checkHash);
    return () => window.removeEventListener('hashchange', checkHash);
  }, []);

  // 뷰 전환에 따라 대기실 BGM vs 배틀 BGM 자동 전환 (튜토리얼 화면에서만 The Sound of Midday Bells 고정)
  useEffect(() => {
    if (currentView === 'BATTLE' && isTutorialBattle) {
      bgmManager.lockTrackByTitle('The Sound of Midday Bells');
    } else {
      bgmManager.unlockTrack();
      if (currentView === 'BATTLE' || currentView === 'REPLAY_STAGE') {
        bgmManager.setMode('battle');
      } else {
        bgmManager.setMode('lobby');
      }
    }
  }, [currentView, isTutorialBattle]);

  const isMobileClient = () => {
    if (typeof window === 'undefined') return false;
    return (
      window.location.hostname.startsWith('m.') ||
      window.innerWidth < 1024 ||
      window.innerHeight < 560 ||
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
    );
  };

  const getBattleHash = () => (isMobileClient() ? '#m-battle-stage' : '#battle-stage');

  const handleStartGame = (
    mode: 'AI' | 'SOLO_DUAL' | 'MULTIPLAYER' | 'GAUNTLET',
    myDeck?: CustomDeckConfig,
    oppDeck?: CustomDeckConfig,
    chosenAiLevel?: AiLevel
  ) => {
    setIsTutorialBattle(false);
    window.location.hash = getBattleHash();
    setCustomDeck(myDeck ?? null);

    if (mode === 'GAUNTLET') {
      const round1 = buildGauntletOpponent(1);
      setOpponentDeck(oppDeck ?? round1.deck);
      setAiLevel(round1.aiLevel);
      setGauntletRound(1);
      setGauntletBossTitle(round1.bossTitle);
      setBattleMode('AI');
    } else {
      setOpponentDeck(oppDeck ?? null);
      setAiLevel(chosenAiLevel ?? 'SMART');
      setGauntletRound(null);
      setGauntletBossTitle(undefined);
      setBattleMode(mode);
    }

    setBattleInstanceKey((k) => k + 1);
    setMultiplayerRole(null);
    setResumeSession(null);
    setSandboxState(null);
    setCurrentView('BATTLE');
  };

  const handleNextGauntletRound = (didWin: boolean) => {
    const nextRoundNum = didWin && gauntletRound ? gauntletRound + 1 : 1;
    const spec = buildGauntletOpponent(nextRoundNum);
    setOpponentDeck(spec.deck);
    setAiLevel(spec.aiLevel);
    setGauntletRound(nextRoundNum);
    setGauntletBossTitle(spec.bossTitle);
    setBattleInstanceKey((k) => k + 1);
  };

  const handleStartMultiplayerMatch = (
    role: MultiplayerRole,
    myDeck?: CustomDeckConfig | null,
    oppDeck?: CustomDeckConfig | null
  ) => {
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    window.location.hash = getBattleHash();
    setCustomDeck(myDeck ?? null);
    setOpponentDeck(oppDeck ?? null);
    setMultiplayerRole(role);
    setBattleMode('MULTIPLAYER');
    setResumeSession(null);
    setSandboxState(null);
    setCurrentView('BATTLE');
  };

  const handleResumeSession = async () => {
    if (!savedSessionToResume) return;
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    window.location.hash = getBattleHash();
    setBattleMode('MULTIPLAYER');
    setMultiplayerRole(savedSessionToResume.role);
    setCustomDeck(savedSessionToResume.myProfile.customDeck || null);
    setOpponentDeck(savedSessionToResume.opponentProfile?.customDeck || null);
    setResumeSession(savedSessionToResume);
    setSavedSessionToResume(null);
    setCurrentView('BATTLE');
    try {
      const { multiplayerService } = await import('./services/multiplayerService');
      await multiplayerService.attemptReconnect();
    } catch (e) {
      console.warn('Reconnect failed:', e);
    }
  };

  const handleDismissResume = () => {
    clearSavedMultiplayerSession();
    import('./services/multiplayerService').then(({ multiplayerService }) => {
      multiplayerService.clearSession();
    });
    setSavedSessionToResume(null);
  };

  const handleStartBattleWithCustomDeck = (deck: CustomDeckConfig) => {
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    window.location.hash = getBattleHash();
    setCustomDeck(deck);
    setOpponentDeck(null);
    setBattleMode('AI');
    setCurrentView('BATTLE');
  };

  const handlePlayBattleReplay = (replay: BattleReplayData) => {
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    window.location.hash = '#replay-stage';
    setPreviousView(currentView === 'BATTLE' ? 'BATTLE' : 'LOBBY');
    setActiveReplay(replay);
    setCurrentView('REPLAY_STAGE');
  };

  const handleExitReplay = () => {
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    if (window.location.hash.toLowerCase().includes('replay')) {
      history.pushState('', document.title, window.location.pathname + window.location.search);
    }
    setCurrentView(previousView);
  };

  const handleOpenDeckBuilder = () => {
    window.location.hash = '#deck-builder';
    setCurrentView('DECK_BUILDER');
  };

  const handleExitDeckBuilder = () => {
    if (window.location.hash.toLowerCase().includes('deck')) {
      history.pushState('', document.title, window.location.pathname + window.location.search);
    }
    setCurrentView('LOBBY');
  };

  const handleOpenBoard = () => {
    window.location.hash = '#board';
    setCurrentView('BOARD');
  };

  const handleBackToLobbyFromBoard = () => {
    if (window.location.hash.toLowerCase().includes('board')) {
      history.pushState('', document.title, window.location.pathname + window.location.search);
    }
    setCurrentView('LOBBY');
  };

  
  const handleStartTutorial = () => {
    window.location.hash = '#tutorial-battle';
    setCustomDeck(null);
    setOpponentDeck(null);
    setBattleMode('AI');
    setIsTutorialBattle(true);
    setCurrentView('BATTLE');
  };

  const handleExitBattle = () => {
    setIsTutorialBattle(false);
    bgmManager.unlockTrack();
    if (battleMode === 'MULTIPLAYER') {
      import('./services/multiplayerService').then(({ multiplayerService }) => {
        multiplayerService.leaveRoom();
      });
    }
    setMultiplayerRole(null);
    setResumeSession(null);
    setSandboxState(null);
    setGauntletRound(null);
    setGauntletBossTitle(undefined);
    if (window.location.hash.toLowerCase().includes('battle')) {
      history.pushState('', document.title, window.location.pathname + window.location.search);
    }
    setCurrentView('LOBBY');
  };

  if (isMaintenanceActive) {
    return (
      <MaintenanceScreen
        onBypass={() => {
          sessionStorage.setItem('wuthering_maintenance_bypass', 'true');
          setIsMaintenanceBypassed(true);
        }}
      />
    );
  }

  return (
    <div className="w-full min-h-screen bg-[#070a13]">
      {/* 전투·튜토리얼 전투·리플레이는 가로 모드 전용 (터치 기기 세로 차단) */}
      {(currentView === 'BATTLE' || currentView === 'REPLAY_STAGE') && <MobileOrientationGuard />}
      {/* 이전 멀티플레이 세션 재접속 알림 토스트 배너 */}
      {savedSessionToResume && currentView === 'LOBBY' && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[100] max-w-md w-full px-4 animate-in fade-in slide-in-from-top-4 duration-300">
          <div className="bg-[#0e1424]/95 border-2 border-amber-400 p-4 rounded-2xl shadow-[0_0_30px_rgba(245,158,11,0.35)] backdrop-blur-xl flex items-center justify-between gap-3 text-white">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0">
                <Wifi className="w-5 h-5 animate-pulse" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-black text-amber-300 flex items-center gap-1.5">
                  <span>진행 중인 대전 세션 감지</span>
                  <span className="font-mono text-[10px] px-1.5 py-0.2 bg-amber-400/20 border border-amber-400/40 rounded">
                    #{savedSessionToResume.roomCode}
                  </span>
                </div>
                <div className="text-[11px] text-slate-300 truncate mt-0.5">
                  이전 1:1 대결을 이어하시겠습니까?
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={handleResumeSession}
                className="px-3 py-1.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs rounded-xl transition cursor-pointer flex items-center gap-1 shadow"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>재접속</span>
              </button>
              <button
                onClick={handleDismissResume}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
                title="포기하고 닫기"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {currentView === 'LOBBY' && (
        <Lobby
          onStartGame={handleStartGame}
          onStartMultiplayerMatch={handleStartMultiplayerMatch}
          onStartTutorial={handleStartTutorial}
          onOpenDeckBuilder={handleOpenDeckBuilder}
          onOpenBoard={handleOpenBoard}
          onStartBattleWithCustomDeck={handleStartBattleWithCustomDeck}
          onPlayBattleReplay={handlePlayBattleReplay}
        />
      )}

      <Suspense
        fallback={
          <div className="w-full min-h-screen bg-[#070a13] flex flex-col items-center justify-center text-amber-400 gap-3">
            <div className="w-10 h-10 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
            <span className="text-xs font-bold tracking-widest text-slate-400 font-mono">LOADING SIMULATOR...</span>
          </div>
        }
      >
        {currentView === 'DECK_BUILDER' && (
          <DeckBuilder
            onBackToLobby={handleExitDeckBuilder}
            onStartBattleWithDeck={handleStartBattleWithCustomDeck}
          />
        )}

        {currentView === 'BATTLE' && isTutorialBattle && (
          <ScriptedTutorialBattle
            onExitToLobby={handleExitBattle}
            onStartRealBattle={() => handleStartGame('AI')}
          />
        )}

        {currentView === 'BATTLE' && !isTutorialBattle && (
          <GameBoard
            key={`battle-${battleInstanceKey}`}
            onExitToLobby={handleExitBattle}
            initialMode={battleMode}
            aiLevel={aiLevel}
            opponentCustomName={gauntletBossTitle}
            gauntletRound={gauntletRound}
            onNextGauntletRound={gauntletRound ? handleNextGauntletRound : undefined}
            multiplayerRole={multiplayerRole}
            initialSavedSession={battleMode === 'MULTIPLAYER' ? resumeSession : null}
            initialState={battleMode === 'SOLO_DUAL' ? sandboxState : null}
            isTutorialMode={false}
            customDeck={customDeck}
            opponentDeck={opponentDeck}
            onPlayBattleReplay={handlePlayBattleReplay}
          />
        )}

        {currentView === 'REPLAY_STAGE' && activeReplay && (
          activeReplay.v2 ? (
            <BattleReplayV2Stage
              replay={activeReplay}
              onExit={handleExitReplay}
            />
          ) : (
            <BattleReplayStage
              replay={activeReplay}
              onExit={handleExitReplay}
            />
          )
        )}

        {currentView === 'SANDBOX' && (
          <SandboxSetup
            onExit={() => {
              history.pushState('', document.title, window.location.pathname + window.location.search);
              setCurrentView('LOBBY');
            }}
            onStart={(state) => {
              setIsTutorialBattle(false);
              setCustomDeck(null);
              setOpponentDeck(null);
              setMultiplayerRole(null);
              setResumeSession(null);
              setSandboxState(state);
              setBattleMode('SOLO_DUAL');
              window.location.hash = getBattleHash();
              setCurrentView('BATTLE');
            }}
          />
        )}

        {currentView === 'BOARD' && (
          <CommunityBoard
            onBackToLobby={handleBackToLobbyFromBoard}
            onStartBattleWithCustomDeck={handleStartBattleWithCustomDeck}
          />
        )}
      </Suspense>

    </div>
  );
}

export default App;
