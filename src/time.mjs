// 采集器时钟、校时误差与时间区间的公共运算。
// 所有对外时间均为带时区的 ISO 字符串，内部统一换算为毫秒。
import { DomainError } from './errors.mjs';

export function parseTime(value, label = '时间') {
  if (typeof value !== 'string') throw new DomainError(422, 'INVALID_TIME', `${label}必须是 ISO 时间字符串`);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new DomainError(422, 'INVALID_TIME', `${label}无法解析：${value}`);
  return ms;
}

export function maybeParseTime(value, label = '时间') {
  return value === null || value === undefined ? null : parseTime(value, label);
}

export function toIso(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

// 原始观测只代表采集器本地钟面。校正值加到钟面上，误差向两侧展开。
export function correctedInterval(localAt, correctionMs, uncertaintyMs) {
  const local = parseTime(localAt, 'local_at');
  const actual = local + Number(correctionMs ?? 0);
  const width = Math.abs(Number(uncertaintyMs ?? 0));
  return {
    lo: actual - width,
    hi: actual + width,
    mid: actual,
    correction_ms: Number(correctionMs ?? 0),
    uncertainty_ms: width
  };
}

export function exactInterval(value) {
  const ms = parseTime(value);
  return { lo: ms, hi: ms, mid: ms, correction_ms: 0, uncertainty_ms: 0 };
}

export function cloneInterval(interval) {
  return { ...interval };
}

export function intervalJson(interval) {
  if (!interval) return null;
  return {
    from: toIso(interval.lo),
    to: toIso(interval.hi),
    mid: toIso(interval.mid),
    uncertainty_ms: interval.uncertainty_ms ?? Math.max(0, (interval.hi - interval.lo) / 2)
  };
}

export function overlaps(a, b) {
  return a.lo <= b.hi && b.lo <= a.hi;
}

// 用于“是否赶在关门前”：hi 不晚于截止点即确定赶上；lo 晚于截止点即确定没赶上。
export function cutoffRelation(interval, cutoffMs) {
  if (interval.hi <= cutoffMs) return 'on_time';
  if (interval.lo > cutoffMs) return 'late';
  return 'uncertain';
}

// 两次经过的先后。区间相交时不能断言实际顺序。
export function orderRelation(a, b) {
  if (a.hi <= b.lo) return 'before';
  if (a.lo >= b.hi) return 'after';
  return 'uncertain';
}

export function earliestOf(intervals) {
  return intervals.reduce((best, item) => (!best || item.lo < best.lo ? item : best), null);
}

export function latestOf(intervals) {
  return intervals.reduce((best, item) => (!best || item.hi > best.hi ? item : best), null);
}

export function maxTime(values) {
  let best = null;
  for (const value of values) {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (Number.isFinite(ms) && (best === null || ms > best)) best = ms;
  }
  return best;
}

export function humanDuration(ms) {
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  const seconds = Math.floor(abs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return `${sign}${hours}h${String(minutes % 60).padStart(2, '0')}m${String(seconds % 60).padStart(2, '0')}s`;
}
