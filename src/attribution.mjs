// 过点归属。原始 reads 只说明“某采集器在某钟面时刻读到某枚芯片”，
// 这里把钟面换算为带校正和误差的区间，再按芯片借用与交割时点归到骑手。
import { correctedInterval, overlaps, toIso } from './time.mjs';

export const CLOCK_TOLERANCE_MS = 0;

// 芯片在某一时点可能由谁持有。考虑借用与换芯片交割。
// 尚未确认归还的借用视为持续有效，避免旧芯片被静默转给下一人。
export function holdersAt(store, chip, atMs) {
  const holders = new Set();
  const leases = store.rows('leases').filter((row) => row.chip === chip && row._ms_from !== null);
  for (const lease of leases) {
    const end = lease._ms_returned_at ?? Infinity;
    if (atMs >= lease._ms_from && atMs <= end) holders.add(lease.rider);
  }
  for (const swap of store.rows('swaps')) {
    if (swap.old_chip === chip && atMs >= swap._ms_effective_at) holders.delete(swap.rider);
    if (swap.new_chip === chip && atMs >= swap._ms_effective_at) holders.add(swap.rider);
  }
  return holders;
}

export class ClockModel {
  constructor(store, { toleranceMs = CLOCK_TOLERANCE_MS } = {}) {
    this.store = store;
    this.toleranceMs = toleranceMs;
    this.batchCache = new Map();
  }

  // 裁判台可多次更新校正值；取最新一条，原始批次保持不变。
  batchState(batchId) {
    if (this.batchCache.has(batchId)) return this.batchCache.get(batchId);
    const batch = this.store.get('decoder_batches', batchId);
    if (!batch) {
      this.batchCache.set(batchId, null);
      return null;
    }
    const updates = this.store
      .rows('batch_updates')
      .filter((row) => row.decoder === batchId)
      .sort((a, b) => (a._ms_decided_at ?? 0) - (b._ms_decided_at ?? 0));
    const latest = updates.at(-1);
    const state = {
      batch,
      correction_ms: latest ? latest.correction_ms : batch.correction_ms,
      uncertainty_ms: latest ? latest.uncertainty_ms : batch.uncertainty_ms,
      updated_by: latest?.adjudicator ?? null,
      update_id: latest?.id ?? null,
      updates
    };
    this.batchCache.set(batchId, state);
    return state;
  }

  invalidate() {
    this.batchCache.clear();
  }

  intervalOf(read) {
    const state = this.batchState(read.decoder);
    if (!state) return null;
    const interval = correctedInterval(
      read.local_at,
      state.correction_ms,
      state.uncertainty_ms + this.toleranceMs
    );
    return {
      ...interval,
      read: read.id,
      chip: read.chip,
      decoder: read.decoder,
      station: state.batch.station,
      local_at: read.local_at,
      corrected_at: toIso(interval.mid),
      batch_correction_ms: state.correction_ms,
      batch_uncertainty_ms: state.uncertainty_ms,
      received_at: read.received_at,
      cutoff: state.batch.cutoff,
      clock_update: state.update_id
    };
  }
}

// 归属判定：
//   attributed —— 区间内持有人唯一，可直接计入；
//   needs_evidence —— 区间跨过交割、归还或转借，须补证；
//   unassigned —— 没有任何借用或交割能对上。
// 注意：跨过“本人换芯片”时旧芯片的区间不再允许直接归属，这是补证清单的来源。
export function attributeRead(store, clock, read, { holdForSwap = true } = {}) {
  const interval = clock.intervalOf(read);
  if (!interval) {
    return { read: read.id, chip: read.chip, status: 'unknown_decoder', interval: null, candidates: [], notes: [] };
  }
  const chip = read.chip;

  // 归属只会在借用起止和交割时点改变；在区间内这些点两侧取样。
  const boundaries = new Set();
  for (const lease of store.rows('leases')) {
    if (lease.chip !== chip) continue;
    if (lease._ms_from > interval.lo && lease._ms_from < interval.hi) boundaries.add(lease._ms_from);
    if (lease._ms_returned_at !== null && lease._ms_returned_at > interval.lo && lease._ms_returned_at < interval.hi) {
      boundaries.add(lease._ms_returned_at);
    }
  }
  const crossedSwaps = [];
  for (const swap of store.rows('swaps')) {
    if (swap.old_chip !== chip && swap.new_chip !== chip) continue;
    if (swap._ms_effective_at >= interval.lo && swap._ms_effective_at <= interval.hi) {
      boundaries.add(swap._ms_effective_at);
      crossedSwaps.push(swap);
    }
  }

  const samples = new Set([interval.lo, interval.hi, interval.mid]);
  for (const boundary of boundaries) {
    samples.add(Math.max(interval.lo, boundary));
    samples.add(Math.min(interval.hi, boundary + 1));
    if (boundary - 1 >= interval.lo) samples.add(boundary - 1);
  }

  const owners = new Set();
  for (const at of samples) {
    for (const holder of holdersAt(store, chip, at)) owners.add(holder);
  }
  const candidates = [...owners].sort();
  const notes = [];

  // 归属是否真的在区间内改变：两侧持有者集合不同才算模糊。
  const changed = [...boundaries].some((boundary) => {
    const before = holdersAt(store, chip, Math.max(interval.lo, boundary - 1));
    const after = holdersAt(store, chip, Math.min(interval.hi, boundary));
    return [...before].sort().join() !== [...after].sort().join();
  });
  if (crossedSwaps.length > 0) {
    notes.push(`观测区间跨过交割时点：${crossedSwaps.map((swap) => `${swap.id}@${swap.effective_at}`).join('、')}`);
  }

  let status;
  let rider = null;
  if (candidates.length === 0) {
    status = 'unassigned';
  } else if (crossedSwaps.length > 0 && holdForSwap) {
    // 跨过交割的区间一律待补证，即使持有人是同一人：这正是旧芯片与新芯片的边界。
    status = 'needs_evidence';
    notes.push('区间跨过交割时点，须由交割方或裁判补证归属');
  } else if (candidates.length === 1 && !changed) {
    [rider] = candidates;
    status = 'attributed';
  } else {
    status = 'needs_evidence';
    notes.push(candidates.length > 1
      ? `区间跨过归属变化，候选骑手：${candidates.join('、')}`
      : '区间跨过归还或转借时点，归属在区间内发生变化，须补证');
  }

  return {
    read: read.id,
    chip,
    station: interval.station,
    interval,
    status,
    candidates,
    rider,
    notes,
    crossed_swaps: crossedSwaps.map((swap) => swap.id)
  };
}

// 同一站点的到点合并：扫码与人工旁证若覆盖同一次经过，只算一段。
export function mergeSameStation(events) {
  const byStation = new Map();
  for (const event of events) {
    const list = byStation.get(event.station) ?? [];
    list.push(event);
    byStation.set(event.station, list);
  }
  const result = new Map();
  for (const [station, list] of byStation) {
    const sorted = [...list].sort((a, b) => a.interval.lo - b.interval.lo);
    const merged = [];
    for (const event of sorted) {
      const last = merged.at(-1);
      if (last && overlaps(last.interval, event.interval)) {
        last.sources.push(event.source);
        last.reads.push(...(event.reads ?? []));
        last.witnesses.push(...(event.witnesses ?? []));
        last.interval = {
          ...last.interval,
          lo: Math.min(last.interval.lo, event.interval.lo),
          hi: Math.max(last.interval.hi, event.interval.hi)
        };
      } else {
        merged.push({
          station,
          interval: { ...event.interval },
          sources: [event.source],
          reads: [...(event.reads ?? [])],
          witnesses: [...(event.witnesses ?? [])]
        });
      }
    }
    result.set(station, merged);
  }
  return result;
}
