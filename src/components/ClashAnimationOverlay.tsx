import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { CardColor, ClashResult, PlayerState } from '../types/tcg';
import { CardView } from './CardView';
import { VerticalHpGauge } from './battle/VerticalHpGauge';
import { Flame, Wind, Shield, Swords, Sparkles, XCircle, Zap, Heart, BatteryCharging, ShieldAlert } from 'lucide-react';

import { soundEffects, getWeaponByCharacter, getCharacterKey } from '../utils/soundEffects';
import { AttackFx, loadSheet, peekSheetMeta, tierForDamage } from './attackMotions/SpriteEffect';

interface ClashAnimationOverlayProps {
  clashResult: ClashResult;
  players: [PlayerState, PlayerState];
  onDismiss: () => void;
  /** 화면을 보는 플레이어 인덱스 (멀티플레이 게스트=1). 항상 '나'를 좌측에 배치합니다. */
  myPlayerIndex?: 0 | 1;
  isMultiplayer?: boolean;
}

const COLOR_TEXT_CLASS: Record<CardColor, string> = {
  RED: 'text-red-400',
  GREEN: 'text-emerald-400',
  BLUE: 'text-cyan-400',
};

const LOSER_COLOR_BY_WINNER: Record<CardColor, CardColor> = {
  RED: 'GREEN',
  GREEN: 'BLUE',
  BLUE: 'RED',
};

// 게스트(P1) 시점일 때 좌/우(P0/P1) 데이터를 뒤집어 '나'가 항상 좌측(승/패 배지 포함)에 오도록 변환
function toViewerPerspective(
  clashResult: ClashResult,
  players: [PlayerState, PlayerState],
  myPlayerIndex: 0 | 1
): { clashResult: ClashResult; players: [PlayerState, PlayerState] } {
  if (myPlayerIndex === 0) return { clashResult, players };
  const flipIdx = (i: any) => (i === 0 ? 1 : i === 1 ? 0 : i);
  return {
    players: [players[1], players[0]],
    clashResult: {
      ...clashResult,
      p0Card: clashResult.p1Card,
      p1Card: clashResult.p0Card,
      p0HpBefore: clashResult.p1HpBefore,
      p1HpBefore: clashResult.p0HpBefore,
      p0HpAfter: clashResult.p1HpAfter,
      p1HpAfter: clashResult.p0HpAfter,
      p0BaseSpeed: clashResult.p1BaseSpeed,
      p1BaseSpeed: clashResult.p0BaseSpeed,
      winnerIndex: flipIdx(clashResult.winnerIndex),
      triggeredEffects: clashResult.triggeredEffects?.map((eff) => ({
        ...eff,
        playerIndex: flipIdx(eff.playerIndex),
      })),
    } as ClashResult,
  };
}

export const ClashAnimationOverlay: React.FC<ClashAnimationOverlayProps> = ({
  clashResult: rawClashResult,
  players: rawPlayers,
  onDismiss,
  myPlayerIndex = 0,
  isMultiplayer = false,
}) => {
  // useEffect([clashResult]) 타이머가 매 렌더마다 재시작되지 않도록 참조 안정화
  const clashResult = useMemo(
    () => toViewerPerspective(rawClashResult, rawPlayers, myPlayerIndex).clashResult,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawClashResult, myPlayerIndex]
  );
  const players = useMemo<[PlayerState, PlayerState]>(
    () => (myPlayerIndex === 1 ? [rawPlayers[1], rawPlayers[0]] : rawPlayers),
    [rawPlayers, myPlayerIndex]
  );
  // 5단계 시네마틱 연출 (~2.35s):
  // SET_WAIT (0~450ms 양측 뒷면 대치)
  // -> REVEAL (450~1350ms 3D 카드 플립 오픈 & 카드 정보/스피드 확인)
  // -> COLLIDE (1350~1850ms 양 카드 돌진 격돌)
  // -> SLASH (1850~2500ms 승리 참격 & 대미지 슬램)
  // -> RESULT (최종 판정 배너 & 연격 해금)
  const [stage, setStage] = useState<'SET_WAIT' | 'REVEAL' | 'COLLIDE' | 'SLASH' | 'RESULT'>('SET_WAIT');
  const timersRef = useRef<number[]>([]);
  const hasPlayedSlashRef = useRef<boolean>(false);
  const hasPlayedHealRef = useRef<boolean>(false);

  const p0 = players[0];
  const p1 = players[1];
  const isP0Winner = clashResult.winnerIndex === 0;
  const isP1Winner = clashResult.winnerIndex === 1;
  const isDraw = clashResult.winnerIndex === -1;

  // 회복 효과 집계
  const p0HealEvents = clashResult.triggeredEffects?.filter(
    (eff) => eff.effectType === 'HEAL' && eff.playerIndex === 0
  ) || [];
  const p1HealEvents = clashResult.triggeredEffects?.filter(
    (eff) => eff.effectType === 'HEAL' && eff.playerIndex === 1
  ) || [];

  const extractAmount = (eff: { description: string }) => {
    const match = eff.description.match(/(\d+)/);
    return match ? parseInt(match[1], 10) : 1;
  };

  const p0HealTotal = p0HealEvents.reduce((sum, eff) => sum + extractAmount(eff), 0);
  const p1HealTotal = p1HealEvents.reduce((sum, eff) => sum + extractAmount(eff), 0);

  // 배틀 스텝 효과 피해 집계 (치샤, 금희 등 적색 배틀 시 1pt 피해)
  const p0BattleDmgEvents = clashResult.triggeredEffects?.filter(
    (eff) => eff.effectType === 'DAMAGE' && eff.title.includes('배틀 효과') && eff.playerIndex === 0
  ) || [];
  const p1BattleDmgEvents = clashResult.triggeredEffects?.filter(
    (eff) => eff.effectType === 'DAMAGE' && eff.title.includes('배틀 효과') && eff.playerIndex === 1
  ) || [];

  const p0BattleDmgToP1 = p0BattleDmgEvents.reduce((sum, eff) => sum + extractAmount(eff), 0);
  const p1BattleDmgToP0 = p1BattleDmgEvents.reduce((sum, eff) => sum + extractAmount(eff), 0);

  // 승리자 리더의 무기 타입 판별
  const winnerLeader = clashResult.winnerIndex !== -1 ? players[clashResult.winnerIndex]?.slots.leader : null;
  const winnerWeapon = winnerLeader ? getWeaponByCharacter(winnerLeader.characterName || winnerLeader.nameKr) : undefined;

  // [WP5] 승자 캐릭터별 공격 이펙트 스프라이트 (대미지 1~2 → t1, 3~4 → t2, 5+ → t3)
  const fxKey = winnerLeader ? getCharacterKey(winnerLeader.characterName || winnerLeader.nameKr) : null;
  const fxTier = tierForDamage(clashResult.damageDealt);
  const fxName = fxKey && fxTier > 0 ? `${fxKey}_t${fxTier}` : null;
  const [fxActive, setFxActive] = useState(false); // SLASH 단계에 진입했을 때만 재생 (스킵 시에는 기존 검기)
  const [fxFailed, setFxFailed] = useState(false);

  // 카드가 뒤집히는 동안(약 3.4초) 미리 불러둔다. SLASH 시점에 로드가 끝났으면 타이밍을 스프라이트에 맞춘다.
  useEffect(() => {
    setFxActive(false);
    setFxFailed(false);
    if (fxName) loadSheet(fxName).catch(() => setFxFailed(true));
  }, [fxName, clashResult]);

  const latestRef = useRef({
    fxName,
    clashResult,
    p0,
    p1,
    winnerLeader,
    winnerWeapon,
    p0HealTotal,
    p1HealTotal,
  });
  latestRef.current = {
    fxName,
    clashResult,
    p0,
    p1,
    winnerLeader,
    winnerWeapon,
    p0HealTotal,
    p1HealTotal,
  };

  useEffect(() => {
    // 0ms 시작 시 카드 세트 효과음
    soundEffects.playCardPlace();

    // 1단계: 450ms 후 3D 카드 플립 오픈 (REVEAL - 카드 오픈 전용 사운드)
    const tReveal = window.setTimeout(() => {
      setStage('REVEAL');
      soundEffects.playCardFlip();
    }, 450);

    // 2단계: 1350ms 후 격돌 (COLLIDE - 카드 정면 격돌 사운드)
    const tCollide = window.setTimeout(() => {
      setStage('COLLIDE');
      soundEffects.playClash();
    }, 1350);

    // 4단계 처리: 회복 효과음 & 승리 배너 & 연격권 해금
    const goResult = () => {
      setStage('RESULT');
      const cur = latestRef.current;
      if (!hasPlayedHealRef.current && (cur.p0HealTotal > 0 || cur.p1HealTotal > 0)) {
        hasPlayedHealRef.current = true;
        soundEffects.playHeal(cur.p0HealTotal || cur.p1HealTotal);
      }
    };

    // 3단계: 1850ms 후 승리자의 참격 및 대미지 슬램 (공격 음성/모션 -> 타격 시점에 피격 대미지 크런치 순차 발동)
    const tSlash = window.setTimeout(() => {
      setStage('SLASH');
      hasPlayedSlashRef.current = true;
      const cur = latestRef.current;
      // [WP5] 스프라이트가 준비됐으면 타격음은 스프라이트의 타격 프레임에, 결과 화면은 스프라이트가 끝난 뒤에
      const meta = cur.fxName ? peekSheetMeta(cur.fxName) : undefined;
      const impactMs = meta ? Math.round((meta.impactFrame / meta.fps) * 1000) : 160;
      const slashMs = meta ? Math.max(650, Math.round((meta.frames / meta.fps) * 1000) + 60) : 650;
      if (cur.clashResult.damageDealt > 0) {
        if (meta) setFxActive(true);
        const winnerCard = cur.clashResult.winnerIndex === 0 ? cur.p0.clashCard : cur.p1.clashCard;
        const winnerCost = winnerCard ? winnerCard.cost : 0;
        const winnerLeaderName = cur.winnerLeader?.characterName || cur.winnerLeader?.nameKr;

        // 1. 공격자 기합 보이스 우선 재생 (무기음은 타격 시점에 단일 재생)
        soundEffects.playCharacterAttack(winnerLeaderName, winnerCost);

        // 2. 타격 시점에 피격자 타격 및 무기 고유 타격음, 피격 보이스 순차 재생 (음성 뭉개짐/상쇄 방지)
        const tImpact = window.setTimeout(() => {
          const latest = latestRef.current;
          const loserLeader = latest.clashResult.winnerIndex === 0 ? latest.p1.slots.leader : latest.p0.slots.leader;
          const loserLeaderName = loserLeader?.characterName || loserLeader?.nameKr;
          soundEffects.playDamage(latest.clashResult.damageDealt, latest.winnerWeapon, loserLeaderName);
        }, impactMs);
        timersRef.current.push(tImpact);
      } else {
        soundEffects.playClashDraw();
      }
      const tResult = window.setTimeout(goResult, slashMs);
      timersRef.current.push(tResult);
    }, 1850);

    timersRef.current = [tReveal, tCollide, tSlash];

    return () => {
      timersRef.current.forEach(clearTimeout);
      timersRef.current = [];
    };
  }, [clashResult]);

  // 클릭 또는 스페이스바/Enter 입력 시: 진행 중이면 즉시 결과로 스킵, 결과 상태면 닫기
  const handleFastForwardOrDismiss = useCallback(() => {
    if (isMultiplayer) {
      // 멀티플레이에서는 연출 스킵 비활성화 (결과 상태에서 버튼 클릭으로만 퇴장)
      return;
    }
    if (stage !== 'RESULT') {
      timersRef.current.forEach(clearTimeout);
      timersRef.current = [];
      setStage('RESULT');

      // 스킵 시에도 결정타 효과음이 누락되지 않도록 1회 재생 보장
      if (!hasPlayedSlashRef.current) {
        hasPlayedSlashRef.current = true;
        if (clashResult.damageDealt > 0) {
          const loserLeader = clashResult.winnerIndex === 0 ? p1.slots.leader : p0.slots.leader;
          const loserLeaderName = loserLeader?.characterName || loserLeader?.nameKr;
          soundEffects.playDamage(clashResult.damageDealt, winnerWeapon, loserLeaderName);
        } else {
          soundEffects.playClashDraw();
        }
      }

      // 스킵 시에도 공격 후 회복 효과음 1회 재생
      if (!hasPlayedHealRef.current && (p0HealTotal > 0 || p1HealTotal > 0)) {
        hasPlayedHealRef.current = true;
        soundEffects.playHeal(p0HealTotal || p1HealTotal);
      }
    } else {
      onDismiss();
    }
  }, [stage, clashResult, onDismiss, p0, p1, winnerWeapon, p0HealTotal, p1HealTotal, isMultiplayer]);

  // 키보드 Space/Enter 키 핸들러 (멀티플레이에서는 스킵 방지)
  useEffect(() => {
    if (isMultiplayer) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        handleFastForwardOrDismiss();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleFastForwardOrDismiss, isMultiplayer]);

  return (
    <div
      onClick={handleFastForwardOrDismiss}
      data-clash-overlay-root
      data-stage={stage}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-slate-950/90 backdrop-blur-md animate-in fade-in duration-200 p-4 select-none overflow-y-auto custom-scrollbar cursor-pointer"
    >
      {/* 배경 충돌 비네트 효과 */}
      <div
        className={`absolute inset-0 pointer-events-none transition-opacity duration-300 ${
          stage === 'COLLIDE' || stage === 'SLASH'
            ? 'bg-[radial-gradient(circle_at_center,rgba(245,158,11,0.2)_0%,rgba(0,0,0,0.85)_80%)] opacity-100'
            : 'opacity-40'
        }`}
      />

      {/* 전체 화면 진동 래퍼 (COLLIDE & SLASH 단계 시 발동) */}
      <div
        onClick={(e) => {
          // 내부 인터랙티브 요소(버튼/스크롤) 외 전체 영역 클릭 허용
          if ((e.target as HTMLElement).closest('button')) {
            e.stopPropagation();
          }
        }}
        data-clash-overlay
        className={`mobile-modal-scaled relative w-full max-w-6xl xl:max-w-7xl flex flex-col items-center justify-center my-auto py-2 lg:py-4 ${
          stage === 'COLLIDE' || stage === 'SLASH' ? 'animate-screen-shake' : ''
        }`}
      >
        {/* 상단 타이틀 배너 */}
        <div data-clash-title className="text-center mb-4 sm:mb-5">
          <div className="inline-flex items-center gap-2 px-4 py-1 rounded-sm bg-[#0c101b]/90 border border-amber-400/40 text-amber-300 font-mono font-black text-[11px] uppercase tracking-[0.22em] mb-1.5 shadow-lg">
            <Swords className="w-3.5 h-3.5 text-amber-400" />
            <span>CLASH // JUDGMENT</span>
          </div>

          <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
            {stage === 'SET_WAIT' && '대결 카드 세트'}
            {stage === 'REVEAL' && '카드 오픈 · 상성/속도 비교'}
            {(stage === 'COLLIDE' || stage === 'SLASH') && '판정 격돌'}
            {stage === 'RESULT' && '전투 판정 결과'}
          </h2>
        </div>

        {/* 중앙 카드 대치 구도 */}
        <div data-clash-cards className="relative flex items-center justify-center gap-3 sm:gap-8 md:gap-14 w-full my-2">
          {/* ========================================================= */}
          {/* [좌측] 플레이어 HP 게이지 + 카드 (P0) */}
          {/* ========================================================= */}
          <div className="flex items-center gap-2.5 sm:gap-4">
            <VerticalHpGauge
              label={p0.name}
              hpBefore={clashResult.p0HpBefore ?? p0.hp}
              hpAfter={clashResult.p0HpAfter ?? p0.hp}
              maxHp={p0.maxHp || 20}
              accent="orange"
              showDelta={stage === 'SLASH' || stage === 'RESULT'}
            />

            <div className="flex flex-col items-center relative">
              {/* 플레이어 정보 및 승/패 배지 (수직 중앙 정렬 배치) */}
              <div className="flex flex-col items-center justify-center gap-1.5 mb-3 min-h-[54px] w-full">
                {stage === 'RESULT' ? (
                  isP0Winner ? (
                    <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm text-amber-200 font-mono font-black bg-amber-950/95 px-4 py-1 border border-amber-400/90 shadow-[0_0_20px_rgba(251,191,36,0.4)] tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      <span>WIN · 판정 승리</span>
                    </div>
                  ) : isDraw ? (
                    <div className="flex items-center justify-center text-xs sm:text-sm text-slate-300 font-mono bg-slate-900/90 px-3.5 py-1 border border-slate-600 font-bold tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      DRAW
                    </div>
                  ) : (
                    <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm text-rose-300 font-mono bg-rose-950/90 px-3.5 py-1 border border-rose-500/60 font-bold tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      <XCircle className="w-3.5 h-3.5 text-rose-400" />
                      <span>LOSE</span>
                    </div>
                  )
                ) : (
                  <div className="h-7" aria-hidden="true" />
                )}

                {/* 플레이어 이름 (배지 아래에 중앙 정렬) */}
                <div className="font-black text-sm sm:text-base text-slate-100 tracking-wide truncate max-w-[160px] sm:max-w-[200px] text-center drop-shadow-sm">
                  {p0.name}
                </div>
              </div>

              {/* 카드 래퍼 (세트 대기 / 3D 오픈 / 격돌 / 승·패 애니메이션 적용) */}
              <div
                className={`relative transition-all duration-300 transform rounded-xl ${
                  stage === 'SET_WAIT' ? 'animate-card-tense' : ''
                } ${
                  stage === 'REVEAL' ? 'animate-card-flip' : ''
                } ${
                  stage === 'COLLIDE' ? 'animate-charge-left' : ''
                } ${
                  (stage === 'SLASH' || stage === 'RESULT') && isP0Winner
                    ? 'scale-105 ring-4 ring-amber-400 rounded-xl shadow-[0_0_50px_rgba(251,191,36,0.6)] z-20'
                    : ''
                } ${
                  (stage === 'SLASH' || stage === 'RESULT') && isP1Winner
                    ? 'animate-knockback opacity-75'
                    : ''
                }`}
              >
                {clashResult.p0Card ? (
                  <CardView
                    card={clashResult.p0Card}
                    size="xl"
                    isFacedown={stage === 'SET_WAIT'}
                  />
                ) : (
                  <div className="w-56 h-80 sm:w-64 sm:h-92 md:w-72 md:h-100 rounded-xl border-2 border-dashed border-slate-700 bg-slate-900/40 flex flex-col items-center justify-center gap-2 text-slate-500">
                    <Swords className="w-10 h-10 opacity-40" />
                    <span className="text-sm font-bold">카드 미제출 (패스)</span>
                  </div>
                )}

                {/* P0가 패배했을 때: 상대 승리 참격 궤적 & 대미지 팝업 */}
                {(stage === 'SLASH' || stage === 'RESULT') && isP1Winner && (
                  <>
                    {/* [WP5] 승자 캐릭터 공격 스프라이트 (실패·스킵 시 기존 검기) */}
                    {fxActive ? (
                      <AttackFx
                        scene="clash"
                        characterKey={fxKey}
                        tier={fxTier}
                        attackerOnRight={true}
                        failed={fxFailed}
                        onFail={() => setFxFailed(true)}
                        fallback={
                          <div className="absolute inset-0 pointer-events-none flex items-center justify-center z-30">
                            <div className="w-[360px] h-3.5 bg-gradient-to-r from-transparent via-rose-500 via-white to-transparent shadow-[0_0_35px_rgba(244,63,94,1)] animate-blade-slash-right" />
                          </div>
                        }
                      />
                    ) : (
                      <div className="absolute inset-0 pointer-events-none flex items-center justify-center z-30">
                        <div className="w-[360px] h-3.5 bg-gradient-to-r from-transparent via-rose-500 via-white to-transparent shadow-[0_0_35px_rgba(244,63,94,1)] animate-blade-slash-right" />
                      </div>
                    )}

                    {/* 거대 플로팅 대미지 슬램 */}
                    <div className="absolute -top-11 left-1/2 -translate-x-1/2 pointer-events-none z-40">
                      <div className="text-3xl sm:text-4xl md:text-5xl font-mono font-black italic tracking-tight text-transparent bg-clip-text bg-gradient-to-b from-amber-200 via-rose-500 to-red-700 drop-shadow-[0_0_20px_rgba(239,68,68,0.95)] animate-number-popup whitespace-nowrap">
                        -{clashResult.damageDealt} DMG
                      </div>
                    </div>
                  </>
                )}

                {/* P0(좌측)가 상대(P1) 배틀 효과 피해를 받았을 때 */}
                {p1BattleDmgToP0 > 0 && stage !== 'SET_WAIT' && (
                  <div className="absolute -bottom-3 left-1/2 -translate-x-1/2 pointer-events-none z-40 bg-rose-950/95 text-rose-200 border border-rose-500/80 px-3 py-1 rounded-sm font-mono text-xs font-black shadow-lg whitespace-nowrap">
                    배틀 효과 -{p1BattleDmgToP0} HP
                  </div>
                )}

                {/* P0 공격 후 체력 회복 이펙트 */}
                {p0HealTotal > 0 && stage === 'RESULT' && (
                  <div className="absolute -top-12 left-1/2 -translate-x-1/2 pointer-events-none z-40">
                    <div className="flex items-center gap-1.5 px-3.5 py-1 rounded-sm bg-emerald-950/95 border border-emerald-400 text-emerald-300 font-mono font-black text-xs sm:text-sm shadow-[0_0_20px_rgba(52,211,153,0.65)] whitespace-nowrap">
                      <Heart className="w-3.5 h-3.5 text-emerald-400 fill-emerald-400" />
                      <span>+{p0HealTotal} HP</span>
                    </div>
                  </div>
                )}
              </div>

              {/* 카드 오픈 후 스펙 및 상성 인디케이터 (REVEAL 이후 단계) */}
              {clashResult.p0Card && stage !== 'SET_WAIT' && (
                <div className="mt-3 flex flex-col items-center gap-1.5 animate-in fade-in duration-300">
                  <div className="flex items-center gap-2 px-4 py-1.5 rounded-full bg-slate-900/95 border border-slate-700 text-xs sm:text-sm font-mono font-black shadow-md">
                    <span className={COLOR_TEXT_CLASS[clashResult.p0Card.color]}>
                      {clashResult.p0Card.color}
                    </span>
                    <span className="text-slate-500">•</span>
                    {clashResult.p0Card.speed != null ? (
                      clashResult.p0BaseSpeed != null && clashResult.p0Card.speed !== clashResult.p0BaseSpeed ? (
                        <span className="flex items-center gap-1.5">
                          <span className="text-slate-400">SPD</span>
                          <span className="text-slate-500 line-through">{clashResult.p0BaseSpeed}</span>
                          <span className="text-slate-500">→</span>
                          <span className="text-amber-300">{clashResult.p0Card.speed}</span>
                        </span>
                      ) : (
                        <span className="text-amber-300 font-black">SPD {clashResult.p0Card.speed}</span>
                      )
                    ) : (
                      <span className="text-cyan-300 font-black">DEF</span>
                    )}
                  </div>
                  <span
                    className={`text-xs font-black px-3 py-0.5 rounded-full ${
                      isP0Winner
                        ? 'text-amber-300 bg-amber-950/90 border border-amber-500/60 shadow-sm'
                        : isDraw
                        ? 'text-slate-400 bg-slate-900 border border-slate-700'
                        : 'text-rose-400 bg-rose-950/80 border border-rose-500/40'
                    }`}
                  >
                    {isP0Winner
                      ? clashResult.reason === 'COLOR_ADVANTAGE'
                        ? '상성 우위'
                        : clashResult.reason === 'SPEED_ADVANTAGE'
                        ? '속도 우위'
                        : '승리'
                      : isDraw
                      ? '무승부'
                      : '패배'}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* ========================================================= */}
          {/* [중앙] VS 엠블럼 & 상성 판정 & 격돌 스파크 파티클 */}
          {/* ========================================================= */}
          <div className="flex flex-col items-center justify-center shrink-0 relative z-30">
            {/* 격돌 스파크 파티클 버스트 */}
            {stage === 'COLLIDE' && (
              <div className="absolute w-56 h-56 rounded-full bg-radial from-white via-amber-400 to-transparent opacity-90 animate-hit-spark pointer-events-none" />
            )}

            <div
              className={`w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-slate-900 border-2 flex items-center justify-center shadow-2xl transition-all duration-300 ${
                stage === 'SET_WAIT'
                  ? 'border-slate-600 scale-95 shadow-none'
                  : stage === 'COLLIDE'
                  ? 'scale-125 border-yellow-300 shadow-[0_0_50px_rgba(250,204,21,0.9)]'
                  : 'border-amber-400 shadow-amber-500/30'
              }`}
            >
              <span className="text-xl sm:text-2xl font-black text-amber-400 font-mono tracking-tighter">VS</span>
            </div>

            {/* 상성 가이드 미니 다이어그램 */}
            <div data-clash-cycle className="flex items-center gap-1.5 text-[11px] sm:text-xs font-extrabold px-3 py-1 rounded-lg bg-slate-900/95 border border-slate-700/80 shadow-md mt-3">
              <span className="text-red-400 flex items-center"><Flame className="w-3.5 h-3.5 inline mr-0.5" />RED</span>
              <span className="text-slate-500 font-bold">&gt;</span>
              <span className="text-emerald-400 flex items-center"><Wind className="w-3.5 h-3.5 inline mr-0.5" />GREEN</span>
              <span className="text-slate-500 font-bold">&gt;</span>
              <span className="text-cyan-400 flex items-center"><Shield className="w-3.5 h-3.5 inline mr-0.5" />BLUE</span>
              <span className="text-slate-500 font-bold">&gt;</span>
              <span className="text-red-400">RED</span>
            </div>
          </div>

          {/* ========================================================= */}
          {/* [우측] 상대 카드 + HP 게이지 (P1) */}
          {/* ========================================================= */}
          <div className="flex items-center gap-2.5 sm:gap-4">
            <div className="flex flex-col items-center relative">
              {/* 상대 정보 및 승/패 배지 (수직 중앙 정렬 배치) */}
              <div className="flex flex-col items-center justify-center gap-1.5 mb-3 min-h-[54px] w-full">
                {stage === 'RESULT' ? (
                  isP1Winner ? (
                    <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm text-amber-200 font-mono font-black bg-amber-950/95 px-4 py-1 border border-amber-400/90 shadow-[0_0_20px_rgba(251,191,36,0.4)] tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      <span>WIN · 판정 승리</span>
                    </div>
                  ) : isDraw ? (
                    <div className="flex items-center justify-center text-xs sm:text-sm text-slate-300 font-mono bg-slate-900/90 px-3.5 py-1 border border-slate-600 font-bold tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      DRAW
                    </div>
                  ) : (
                    <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm text-rose-300 font-mono bg-rose-950/90 px-3.5 py-1 border border-rose-500/60 font-bold tracking-wider [clip-path:polygon(6px_0,100%_0,calc(100%-6px)_100%,0_100%)]">
                      <XCircle className="w-3.5 h-3.5 text-rose-400" />
                      <span>LOSE</span>
                    </div>
                  )
                ) : (
                  <div className="h-7" aria-hidden="true" />
                )}

                {/* 상대 이름 (배지 아래에 중앙 정렬) */}
                <div className="font-black text-sm sm:text-base text-slate-100 tracking-wide truncate max-w-[160px] sm:max-w-[200px] text-center drop-shadow-sm">
                  {p1.name}
                </div>
              </div>

              {/* 카드 래퍼 (세트 대기 / 3D 오픈 / 격돌 / 승·패 애니메이션 적용) */}
              <div
                className={`relative transition-all duration-300 transform rounded-xl ${
                  stage === 'SET_WAIT' ? 'animate-card-tense' : ''
                } ${
                  stage === 'REVEAL' ? 'animate-card-flip' : ''
                } ${
                  stage === 'COLLIDE' ? 'animate-charge-right' : ''
                } ${
                  (stage === 'SLASH' || stage === 'RESULT') && isP1Winner
                    ? 'scale-105 ring-4 ring-amber-400 rounded-xl shadow-[0_0_50px_rgba(251,191,36,0.6)] z-20'
                    : ''
                } ${
                  (stage === 'SLASH' || stage === 'RESULT') && isP0Winner
                    ? 'animate-knockback opacity-75'
                    : ''
                }`}
              >
                {clashResult.p1Card ? (
                  <CardView
                    card={clashResult.p1Card}
                    size="xl"
                    isFacedown={stage === 'SET_WAIT'}
                  />
                ) : (
                  <div className="w-56 h-80 sm:w-64 sm:h-92 md:w-72 md:h-100 rounded-xl border-2 border-dashed border-slate-700 bg-slate-900/40 flex flex-col items-center justify-center gap-2 text-slate-500">
                    <Swords className="w-10 h-10 opacity-40" />
                    <span className="text-sm font-bold">카드 미제출 (패스)</span>
                  </div>
                )}

                {/* P1이 패배했을 때: 승자(P0)의 승리 참격 궤적 & 대미지 팝업 */}
                {(stage === 'SLASH' || stage === 'RESULT') && isP0Winner && (
                  <>
                    {/* [WP5] 승자 캐릭터 공격 스프라이트 (실패·스킵 시 기존 검기) */}
                    {fxActive ? (
                      <AttackFx
                        scene="clash"
                        characterKey={fxKey}
                        tier={fxTier}
                        attackerOnRight={false}
                        failed={fxFailed}
                        onFail={() => setFxFailed(true)}
                        fallback={
                          <div className="absolute inset-0 pointer-events-none flex items-center justify-center z-30">
                            <div className="w-[360px] h-3.5 bg-gradient-to-r from-transparent via-cyan-400 via-white to-transparent shadow-[0_0_35px_rgba(34,211,238,1)] animate-blade-slash-left" />
                          </div>
                        }
                      />
                    ) : (
                      <div className="absolute inset-0 pointer-events-none flex items-center justify-center z-30">
                        <div className="w-[360px] h-3.5 bg-gradient-to-r from-transparent via-cyan-400 via-white to-transparent shadow-[0_0_35px_rgba(34,211,238,1)] animate-blade-slash-left" />
                      </div>
                    )}

                    {/* 거대 플로팅 대미지 슬램 */}
                    <div className="absolute -top-11 left-1/2 -translate-x-1/2 pointer-events-none z-40">
                      <div className="text-3xl sm:text-4xl md:text-5xl font-mono font-black italic tracking-tight text-transparent bg-clip-text bg-gradient-to-b from-amber-200 via-rose-500 to-red-700 drop-shadow-[0_0_20px_rgba(239,68,68,0.95)] animate-number-popup whitespace-nowrap">
                        -{clashResult.damageDealt} DMG
                      </div>
                    </div>
                  </>
                )}

                {/* P1이 상대(P0 치샤/금희 등) 배틀 효과 피해를 받았을 때 */}
                {p0BattleDmgToP1 > 0 && stage !== 'SET_WAIT' && (
                  <div className="absolute -bottom-3 left-1/2 -translate-x-1/2 pointer-events-none z-40 bg-rose-950/95 text-rose-200 border border-rose-500/80 px-3 py-1 rounded-sm font-mono text-xs font-black shadow-lg whitespace-nowrap">
                    배틀 효과 -{p0BattleDmgToP1} HP
                  </div>
                )}

                {/* P1 공격 후 체력 회복 이펙트 */}
                {p1HealTotal > 0 && stage === 'RESULT' && (
                  <div className="absolute -top-12 left-1/2 -translate-x-1/2 pointer-events-none z-40">
                    <div className="flex items-center gap-1.5 px-3.5 py-1 rounded-sm bg-emerald-950/95 border border-emerald-400 text-emerald-300 font-mono font-black text-xs sm:text-sm shadow-[0_0_20px_rgba(52,211,153,0.65)] whitespace-nowrap">
                      <Heart className="w-3.5 h-3.5 text-emerald-400 fill-emerald-400" />
                      <span>+{p1HealTotal} HP</span>
                    </div>
                  </div>
                )}
              </div>

              {/* 카드 오픈 후 스펙 및 상성 인디케이터 (REVEAL 이후 단계) */}
              {clashResult.p1Card && stage !== 'SET_WAIT' && (
                <div className="mt-3 flex flex-col items-center gap-1.5 animate-in fade-in duration-300">
                  <div className="flex items-center gap-2 px-4 py-1.5 rounded-full bg-slate-900/95 border border-slate-700 text-xs sm:text-sm font-mono font-black shadow-md">
                    <span className={COLOR_TEXT_CLASS[clashResult.p1Card.color]}>
                      {clashResult.p1Card.color}
                    </span>
                    <span className="text-slate-500">•</span>
                    {clashResult.p1Card.speed != null ? (
                      clashResult.p1BaseSpeed != null && clashResult.p1Card.speed !== clashResult.p1BaseSpeed ? (
                        <span className="flex items-center gap-1.5">
                          <span className="text-slate-400">SPD</span>
                          <span className="text-slate-500 line-through">{clashResult.p1BaseSpeed}</span>
                          <span className="text-slate-500">→</span>
                          <span className="text-amber-300">{clashResult.p1Card.speed}</span>
                        </span>
                      ) : (
                        <span className="text-amber-300 font-black">SPD {clashResult.p1Card.speed}</span>
                      )
                    ) : (
                      <span className="text-cyan-300 font-black">DEF</span>
                    )}
                  </div>
                  <span
                    className={`text-xs font-black px-3 py-0.5 rounded-full ${
                      isP1Winner
                        ? 'text-amber-300 bg-amber-950/90 border border-amber-500/60 shadow-sm'
                        : isDraw
                        ? 'text-slate-400 bg-slate-900 border border-slate-700'
                        : 'text-rose-400 bg-rose-950/80 border border-rose-500/40'
                    }`}
                  >
                    {isP1Winner
                      ? clashResult.reason === 'COLOR_ADVANTAGE'
                        ? '상성 우위'
                        : clashResult.reason === 'SPEED_ADVANTAGE'
                        ? '속도 우위'
                        : '승리'
                      : isDraw
                      ? '무승부'
                      : '패배'}
                  </span>
                </div>
              )}
            </div>

            <VerticalHpGauge
              label={p1.name}
              hpBefore={clashResult.p1HpBefore ?? p1.hp}
              hpAfter={clashResult.p1HpAfter ?? p1.hp}
              maxHp={p1.maxHp || 20}
              accent="cyan"
              showDelta={stage === 'SLASH' || stage === 'RESULT'}
            />
          </div>
        </div>

        {/* ========================================================= */}
        {/* 결과 배너 설명 (RESULT 스테이지) */}
        {/* ========================================================= */}
        <div data-clash-result className="mt-4 w-full max-w-3xl lg:max-w-4xl text-center">
          {stage === 'RESULT' ? (
            <div className="relative bg-[#0c101b]/95 border border-[#f97316]/70 rounded-xl p-5 sm:p-6 shadow-[0_0_80px_rgba(0,0,0,0.95)] animate-victory-banner overflow-hidden">
              {/* 네 모서리 명조 택티컬 오렌지/시안 'ㄱ'자 코너 브라켓 장식 */}
              <span className="pointer-events-none absolute top-0 left-0 w-3 h-3 border-t-2 border-l-2 border-[#f97316]" />
              <span className="pointer-events-none absolute top-0 right-0 w-3 h-3 border-t-2 border-r-2 border-[#f97316]" />
              <span className="pointer-events-none absolute bottom-0 left-0 w-3 h-3 border-b-2 border-l-2 border-[#22d3ee]" />
              <span className="pointer-events-none absolute bottom-0 right-0 w-3 h-3 border-b-2 border-r-2 border-[#22d3ee]" />

              {/* 간결한 스코어보드 스타일 판정 헤드라인 */}
              {(() => {
                const winnerName =
                  clashResult.winnerIndex === 0
                    ? p0.name
                    : clashResult.winnerIndex === 1
                    ? p1.name
                    : null;
                const winCard = clashResult.winnerIndex === 0 ? clashResult.p0Card : clashResult.p1Card;
                const loseCard = clashResult.winnerIndex === 0 ? clashResult.p1Card : clashResult.p0Card;
                const winColor = clashResult.winnerColor ?? winCard?.color;
                const loseColor = loseCard?.color ?? (winColor ? LOSER_COLOR_BY_WINNER[winColor] : undefined);
                const winSpd = winCard?.speed;
                const loseSpd = loseCard?.speed;

                return (
                  <div className="flex flex-wrap items-center justify-center gap-2.5 text-lg sm:text-2xl font-black text-white mb-2 tracking-tight">
                    {winnerName && (
                      <span className="px-2.5 py-0.5 rounded-sm bg-amber-500/15 border border-amber-400/50 text-amber-300 text-xs sm:text-sm font-mono">
                        {winnerName}
                      </span>
                    )}

                    {clashResult.reason === 'COLOR_ADVANTAGE' && winColor && loseColor ? (
                      <div className="flex items-center gap-2">
                        <span className="text-slate-100">상성 승리</span>
                        <span className="text-slate-600">·</span>
                        <span className={`font-mono ${COLOR_TEXT_CLASS[winColor]}`}>{winColor}</span>
                        <span className="text-slate-400 font-mono">&gt;</span>
                        <span className={`font-mono ${COLOR_TEXT_CLASS[loseColor]}`}>{loseColor}</span>
                      </div>
                    ) : clashResult.reason === 'SPEED_ADVANTAGE' ? (
                      <div className="flex items-center gap-2">
                        <span>판정 승리 [속도]</span>
                        <span className="font-mono text-amber-300">
                          {winSpd ?? '-'} <span className="text-slate-500 text-base">vs</span> {loseSpd ?? '-'}
                        </span>
                      </div>
                    ) : clashResult.reason === 'TURN_PLAYER_TIE' ? (
                      <div className="flex items-center gap-2">
                        <span>판정 승리 [속도]</span>
                        <span className="font-mono text-amber-300">
                          {winSpd ?? '-'} = {loseSpd ?? '-'}
                        </span>
                        <span className="text-xs sm:text-sm text-cyan-300 font-mono">(선공 우선)</span>
                      </div>
                    ) : clashResult.reason === 'SOLO_CARD' ? (
                      <span>판정 승리 · 상대 패스</span>
                    ) : (
                      <span className="text-slate-200">{clashResult.logText}</span>
                    )}
                  </div>
                );
              })()}

              {/* 피해량, 회복량 및 연격권 뱃지 */}
              <div data-clash-badges className="flex flex-wrap items-center justify-center gap-2.5 text-xs sm:text-sm font-mono font-black my-3">
                {clashResult.damageDealt > 0 && (
                  <span className="text-rose-200 bg-rose-950/90 px-3.5 py-1.5 rounded-md border border-rose-500/60 flex items-center gap-1.5">
                    <span>피해</span>
                    <strong className="text-rose-400 text-sm sm:text-base">-{clashResult.damageDealt} HP</strong>
                  </span>
                )}

                {p0BattleDmgToP1 > 0 && (
                  <span className="text-amber-200 bg-rose-950/90 px-3.5 py-1.5 rounded-md border border-amber-500/60 flex items-center gap-1.5">
                    <span>{p0.name} 배틀 피해</span>
                    <strong className="text-amber-300 text-sm sm:text-base">-{p0BattleDmgToP1} HP</strong>
                  </span>
                )}

                {p1BattleDmgToP0 > 0 && (
                  <span className="text-amber-200 bg-rose-950/90 px-3.5 py-1.5 rounded-md border border-amber-500/60 flex items-center gap-1.5">
                    <span>{p1.name} 배틀 피해</span>
                    <strong className="text-amber-300 text-sm sm:text-base">-{p1BattleDmgToP0} HP</strong>
                  </span>
                )}

                {p0HealTotal > 0 && (
                  <span className="text-emerald-200 bg-emerald-950/90 px-3.5 py-1.5 rounded-md border border-emerald-500/60 flex items-center gap-1.5">
                    <span>{p0.name} 회복</span>
                    <strong className="text-emerald-400 text-sm sm:text-base">+{p0HealTotal} HP</strong>
                  </span>
                )}

                {p1HealTotal > 0 && (
                  <span className="text-emerald-200 bg-emerald-950/90 px-3.5 py-1.5 rounded-md border border-emerald-500/60 flex items-center gap-1.5">
                    <span>{p1.name} 회복</span>
                    <strong className="text-emerald-400 text-sm sm:text-base">+{p1HealTotal} HP</strong>
                  </span>
                )}

                {clashResult.comboBlockedReason ? (
                  <span className="text-rose-200 bg-rose-950/90 px-3.5 py-1.5 rounded-md border border-rose-500/80 flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>연격 봉쇄 · {clashResult.comboBlockedReason}</span>
                  </span>
                ) : clashResult.comboUnlimited || clashResult.comboGranted >= 50 ? (
                  <span className="text-amber-200 bg-amber-950/90 px-3.5 py-1.5 rounded-md border border-amber-400/80 flex items-center gap-1.5">
                    <Flame className="w-4 h-4 text-orange-400" />
                    <span>연격 무제한</span>
                  </span>
                ) : clashResult.comboGranted > 0 ? (
                  <span className="text-amber-200 bg-amber-950/90 px-3.5 py-1.5 rounded-md border border-amber-400/80 flex items-center gap-1.5">
                    <Flame className="w-4 h-4 text-orange-400" />
                    <span>추격 +{clashResult.comboGranted}회</span>
                  </span>
                ) : null}
              </div>

              {/* 발동된 카드 효과 및 발생한 사건 상세 목록 (중복 내장 효과 필터링) */}
              {(() => {
                const displayEffects = (clashResult.triggeredEffects || []).filter(
                  (eff) => !eff.id.endsWith('-red-combo') && !eff.id.endsWith('-dmg-boost')
                );
                if (displayEffects.length === 0) return null;
                return (
                  <div className="my-3.5 pt-3.5 border-t border-white/10 text-left">
                    <div className="text-xs font-mono font-black text-[#f97316] uppercase tracking-wider mb-2.5 flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-[#f97316]" />
                        <span>발동 효과 ({displayEffects.length}건)</span>
                      </div>
                    </div>
                    <div className="flex flex-col gap-2 max-h-56 overflow-y-auto custom-scrollbar pr-1">
                      {displayEffects.map((eff) => {
                        const typeBadge =
                          eff.effectType === 'COMBO'
                            ? { label: '추격', bg: 'bg-orange-950/90 text-orange-300 border-orange-500/50' }
                            : eff.effectType === 'CANCEL'
                            ? { label: '봉쇄', bg: 'bg-rose-950/90 text-rose-300 border-rose-500/50' }
                            : eff.effectType === 'DRAW'
                            ? { label: '보충/회수', bg: 'bg-cyan-950/90 text-cyan-300 border-cyan-500/50' }
                            : eff.effectType === 'CHARGE'
                            ? { label: '협주 충전', bg: 'bg-emerald-950/90 text-emerald-300 border-emerald-500/50' }
                            : eff.effectType === 'DAMAGE'
                            ? { label: '피해', bg: 'bg-rose-950/90 text-rose-300 border-rose-500/50' }
                            : eff.effectType === 'HEAL'
                            ? { label: '회복', bg: 'bg-emerald-950/90 text-emerald-300 border-emerald-500/50' }
                            : { label: '효과', bg: 'bg-amber-950/90 text-amber-300 border-amber-500/50' };

                        return (
                          <div
                            key={eff.id}
                            className="flex items-center gap-3 px-3 py-2 rounded-lg bg-[#111520]/85 border border-white/10 text-xs sm:text-sm"
                          >
                            {eff.sourceCardArt ? (
                              <img
                                src={eff.sourceCardArt}
                                alt={eff.sourceCardName}
                                className="w-9 h-12 rounded object-contain bg-slate-950 border border-white/15 shrink-0"
                              />
                            ) : (
                              <div className="w-9 h-12 rounded bg-slate-950 border border-white/15 flex items-center justify-center shrink-0">
                                {eff.effectType === 'HEAL' && <Heart className="w-4 h-4 text-emerald-400" />}
                                {eff.effectType === 'CHARGE' && <BatteryCharging className="w-4 h-4 text-cyan-400" />}
                                {eff.effectType === 'DRAW' && <Sparkles className="w-4 h-4 text-amber-400" />}
                                {eff.effectType === 'CANCEL' && <ShieldAlert className="w-4 h-4 text-rose-400" />}
                                {eff.effectType === 'COMBO' && <Flame className="w-4 h-4 text-orange-400" />}
                                {eff.effectType === 'DAMAGE' && <Swords className="w-4 h-4 text-rose-400" />}
                              </div>
                            )}
                            <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
                              <span className={`text-[10px] font-bold px-2 py-0.5 rounded border font-mono shrink-0 ${typeBadge.bg}`}>
                                {typeBadge.label}
                              </span>
                              <span className="font-black text-white shrink-0">
                                {eff.sourceCardName}
                              </span>
                              <span className="text-xs font-mono font-bold text-amber-300 shrink-0">
                                [{eff.title}]
                              </span>
                              <span className="text-xs text-slate-300 truncate">
                                — {eff.description}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              {/* 다음 단계 버튼 (마우스 클릭 또는 Space/Enter 지원) */}
              {(() => {
                const isMatchEnding = p0.hp <= 0 || p1.hp <= 0;
                return (
                  <button
                    onClick={onDismiss}
                    data-clash-next
                    className={`mt-4 px-10 py-3 rounded-xl font-black text-sm sm:text-base shadow-2xl transition-all duration-200 transform hover:scale-[1.03] active:scale-95 cursor-pointer flex items-center justify-center gap-3 mx-auto [clip-path:polygon(6px_0,100%_0,100%_calc(100%-6px),calc(100%-6px)_100%,0_100%,0_6px)] ${
                      isMatchEnding
                        ? 'bg-gradient-to-r from-red-600 via-rose-500 to-amber-500 text-white shadow-red-500/50 border border-red-400'
                        : 'bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-500 hover:from-amber-400 hover:to-yellow-300 text-slate-950 shadow-amber-500/40'
                    }`}
                  >
                    <span>{isMatchEnding ? '치명타 적중 — 결착 진행 (피니시)' : '다음 단계로 진행'}</span>
                    <span className={`text-xs font-black px-2.5 py-1 rounded-md ${
                      isMatchEnding ? 'bg-black/60 text-amber-300' : 'text-slate-900 bg-amber-300/80'
                    }`}>
                      스페이스바 / 클릭
                    </span>
                  </button>
                );
              })()}
            </div>
          ) : (
            <div className="text-sm font-mono font-bold text-amber-300/90 tracking-wide">
              {stage === 'SET_WAIT' && '양측 카드 세트 확인 중...'}
              {stage === 'REVEAL' && '카드 오픈 · 상성 및 속도 비교 중...'}
              {stage === 'COLLIDE' && '정면 격돌!'}
              {stage === 'SLASH' && '판정 타격 적용 중...'}
            </div>
          )}
        </div>

        {/* 하단 스킵 안내 툴팁 (멀티플레이에서는 스킵 불가) */}
        {!isMultiplayer && stage !== 'RESULT' && (
          <div data-clash-skip className="mt-4 flex items-center gap-1.5 text-xs font-bold text-slate-400 bg-slate-900/80 px-3 py-1 rounded-full border border-slate-800 animate-pulse">
            <Zap className="w-3.5 h-3.5 text-amber-400" />
            <span>클릭 또는 스페이스바를 누르면 즉시 결과로 스킵합니다</span>
          </div>
        )}
      </div>
    </div>
  );
};
