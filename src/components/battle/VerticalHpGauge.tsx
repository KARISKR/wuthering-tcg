import React from 'react';

export interface VerticalHpGaugeProps {
  label: string;
  hpBefore: number;
  hpAfter: number;
  maxHp?: number;
  accent?: 'orange' | 'cyan';
  showDelta?: boolean;
}

export const VerticalHpGauge: React.FC<VerticalHpGaugeProps> = ({
  label,
  hpBefore,
  hpAfter,
  maxHp = 20,
  accent = 'orange',
  showDelta = false,
}) => {
  const safeBefore = Math.max(0, hpBefore);
  const safeAfter = Math.max(0, hpAfter);
  const maxScale = Math.max(maxHp, safeBefore, safeAfter, 20);

  const delta = hpAfter - hpBefore;
  const activeHp = showDelta ? hpAfter : hpBefore;
  const clampedActive = Math.max(0, activeHp);

  const beforePct = Math.min(100, (safeBefore / maxScale) * 100);
  const afterPct = Math.min(100, (safeAfter / maxScale) * 100);
  const activePct = Math.min(100, (clampedActive / maxScale) * 100);

  const isDamage = showDelta && delta < 0;
  const isHeal = showDelta && delta > 0;
  const isCritical = clampedActive <= 5;

  const fillGradient = isCritical
    ? 'bg-gradient-to-t from-red-700 via-rose-500 to-orange-400 shadow-[0_0_14px_rgba(244,63,94,0.75)]'
    : accent === 'orange'
    ? 'bg-gradient-to-t from-[#ea580c] via-amber-500 to-[#fbbf24] shadow-[0_0_12px_rgba(249,115,22,0.55)]'
    : 'bg-gradient-to-t from-[#0284c7] via-sky-400 to-[#22d3ee] shadow-[0_0_12px_rgba(34,211,238,0.55)]';

  const cornerBorderColor = accent === 'orange' ? 'border-[#f97316]' : 'border-[#22d3ee]';

  // Tick marks every 25% (5 HP on a 20 HP scale)
  const tickMarks = [25, 50, 75];

  return (
    <div
      aria-label={`${label} HP ${activeHp}`}
      className="relative flex flex-col items-center justify-between w-11 sm:w-13 h-72 sm:h-80 md:h-88 py-2 px-1.5 bg-[#090d16]/95 border border-white/15 rounded-md shadow-[0_10px_30px_rgba(0,0,0,0.85)] select-none shrink-0"
    >
      {/* Micro tactical corner brackets */}
      <span className={`pointer-events-none absolute top-0 left-0 w-2 h-2 border-t-2 border-l-2 ${cornerBorderColor}`} />
      <span className={`pointer-events-none absolute top-0 right-0 w-2 h-2 border-t-2 border-r-2 ${cornerBorderColor}`} />
      <span className={`pointer-events-none absolute bottom-0 left-0 w-2 h-2 border-b-2 border-l-2 ${cornerBorderColor}`} />
      <span className={`pointer-events-none absolute bottom-0 right-0 w-2 h-2 border-b-2 border-r-2 ${cornerBorderColor}`} />

      {/* Top: HP label + Delta badge */}
      <div className="flex flex-col items-center gap-1 w-full z-10">
        <span className="text-[10px] font-mono font-black tracking-widest text-slate-400 uppercase leading-none">
          HP
        </span>
        <div className="h-4 flex items-center justify-center">
          {showDelta && delta !== 0 ? (
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-black leading-none border ${
                delta < 0
                  ? 'bg-rose-950/95 text-rose-300 border-rose-500/80 shadow-[0_0_10px_rgba(244,63,94,0.6)]'
                  : 'bg-emerald-950/95 text-emerald-300 border-emerald-400/80 shadow-[0_0_10px_rgba(52,211,153,0.6)]'
              }`}
            >
              {delta > 0 ? `+${delta}` : delta}
            </span>
          ) : (
            <span className="text-[9px] font-mono font-bold text-slate-500 truncate max-w-[38px]" title={label}>
              {label}
            </span>
          )}
        </div>
      </div>

      {/* Center: Vertical gauge bar */}
      <div className="relative flex-1 w-3.5 sm:w-4 my-1.5 bg-slate-950/95 border border-white/10 rounded-xs overflow-hidden">
        {/* Background subtle grid */}
        <div className="absolute inset-0 bg-[linear-gradient(to_top,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[length:100%_10%]" />

        {/* Remaining / Base HP Fill */}
        <div
          className={`absolute inset-x-0 bottom-0 transition-all duration-500 ease-out ${fillGradient}`}
          style={{
            height: `${isHeal ? beforePct : activePct}%`,
          }}
        />

        {/* Lost HP Ghost Segment (Damage) */}
        {isDamage && beforePct > afterPct && (
          <div
            className="absolute inset-x-0 bg-rose-500/85 shadow-[0_0_12px_rgba(244,63,94,0.8)] transition-all duration-500 ease-out animate-pulse"
            style={{
              bottom: `${afterPct}%`,
              height: `${beforePct - afterPct}%`,
            }}
          />
        )}

        {/* Gained HP Segment (Heal) */}
        {isHeal && afterPct > beforePct && (
          <div
            className="absolute inset-x-0 bg-emerald-400/90 shadow-[0_0_12px_rgba(52,211,153,0.8)] transition-all duration-500 ease-out"
            style={{
              bottom: `${beforePct}%`,
              height: `${afterPct - beforePct}%`,
            }}
          />
        )}

        {/* 25% interval tick marks */}
        {tickMarks.map((pct) => (
          <div
            key={pct}
            className="pointer-events-none absolute inset-x-0 border-t border-white/25 z-10"
            style={{ bottom: `${pct}%` }}
          />
        ))}
      </div>

      {/* Bottom: Current HP + compact transition caption */}
      <div className="flex flex-col items-center w-full z-10">
        {showDelta && hpBefore !== hpAfter && (
          <span className="text-[9px] font-mono font-bold text-slate-400 leading-none mb-0.5 whitespace-nowrap">
            {hpBefore}→{hpAfter}
          </span>
        )}
        <span
          className={`text-sm sm:text-base font-mono font-black leading-none tabular-nums ${
            isDamage && isCritical
              ? 'text-rose-400'
              : isHeal
              ? 'text-emerald-300'
              : accent === 'orange'
              ? 'text-amber-200'
              : 'text-cyan-200'
          }`}
        >
          {activeHp}
        </span>
      </div>
    </div>
  );
};
