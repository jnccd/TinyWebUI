/**
 * What the open chat is holding now, read off the stored/streamed usage of the
 * newest round. The context window is total prompt plus generated tokens --
 * the same number llama.cpp's gauge shows -- and the two speeds fold every
 * round of the chat by the work behind them, not by averaging rates.
 */
import { inputTokens, outputTokens, timingTally, type RawUsage, type TimingTally } from '../../../shared/usage.ts';
import type { Model } from '../model/turn_model.ts';

export interface ContextUsage {
  window: number | null;
  used: number;
  remaining: number;
  percent: number | null;
  last: RawUsage | null;
  timing: TimingTally;
  lastTiming: TimingTally;
}

export function contextUsage(model: Model, window: number | null): ContextUsage {
  const raws = model.items.flatMap((item) => item.kind === 'turn' ? item.usage : []);
  const last = raws.at(-1) ?? null;
  const used = last ? (inputTokens(last) ?? 0) + (outputTokens(last) ?? 0) : 0;
  const max = typeof window === 'number' && window > 0 ? window : null;
  return {
    window: max,
    used,
    remaining: max ? Math.max(0, max - used) : 0,
    percent: max ? Math.round((used / max) * 100) : null,
    last,
    timing: timingTally(raws),
    lastTiming: last ? timingTally([last]) : timingTally([])
  };
}

/** "12.31K", "150K", "837": the gauge's compact numbers. */
export function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 2)}K`;
  return String(Math.max(0, Math.round(n)));
}

export const wholeTokens = (n: number) => Math.max(0, Math.round(n)).toLocaleString('en-US');

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`;
}

export const tokensPerSecond = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 1 });
