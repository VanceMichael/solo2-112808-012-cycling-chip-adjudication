// 两类办事入口互不替代：
//   发放站：一枚芯片现在在哪位骑行者或哪个回收点；
//   裁判席：一位骑行者哪些区间还须证明，以及原始记录与待补证区间。
import { notFound } from './errors.mjs';
import { ChipLedger } from './chips.mjs';
import { proveRider } from './segments.mjs';
import { toIso } from './time.mjs';

// 没有显式给定时点，按资料中已到达的最新时刻判断，避免演练数据的未来时点被当成“尚未发生”。
export function dataNow(store) {
  let latest = null;
  for (const table of ['reads', 'swaps', 'course_changes', 'release_codes', 'leases']) {
    for (const row of store.rows(table)) {
      for (const value of [row.received_at, row.published_at, row.from, row.effective_at]) {
        const ms = typeof value === 'string' ? Date.parse(value) : NaN;
        if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
      }
    }
  }
  return latest ?? Date.now();
}

const ledgerCache = new WeakMap();
function ledgerOf(store) {
  if (!ledgerCache.has(store)) ledgerCache.set(store, new ChipLedger(store));
  return ledgerCache.get(store);
}

export function chipDesk(store, clock, chip, { now = null } = {}) {
  const asOf = now ?? new Date(dataNow(store)).toISOString();
  const asOfMs = Date.parse(asOf);
  const ledger = ledgerOf(store);
  const location = ledger.locateChip(chip, asOfMs);
  const returns = store.rows('returns').filter((row) => row.chip === chip);
  const swaps = ledger.swapsOf(chip);
  return {
    chip,
    as_of: asOf,
    location: {
      status: location.status,
      holder: location.holder,
      station: location.station ?? returns.at(-1)?.station ?? null,
      returned_at: location.returned_at ?? returns.at(-1)?.at ?? null,
      requires_return_confirmation: location.requires_return_confirmation
    },
    leases: location.leases,
    swaps: swaps.map((row) => ({
      id: row.id,
      station: row.station,
      rider: row.rider,
      old_chip: row.old_chip,
      new_chip: row.new_chip,
      effective_at: row.effective_at
    })),
    can_release: location.status === 'at_station'
  };
}

export function riderDossier(store, clock, riderId) {
  const proof = proveRider(store, clock, riderId);
  const pending = proof.pending_evidence;
  const evidence = store
    .rows('witness_notes')
    .filter((row) => row.rider === riderId)
    .map((row) => ({
      note: row.id,
      station: row.station,
      note_at: row.note_at,
      adjudicator: row.adjudicator,
      reviews: store.rows('witness_reviews').filter((review) => review.note === row.id)
    }));
  const attestations = store
    .rows('attestations')
    .filter((row) => row.rider === riderId || (row.read && proof.events.some((event) => event.read === row.read)))
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      read: row.read,
      rider: row.rider,
      station: row.station,
      note: row.note,
      decision: row.decision,
      adjudicator: row.adjudicator
    }));

  return {
    rider: riderId,
    wave: proof.wave,
    declared_course: proof.declared_course,
    effective_course: proof.effective_course,
    status: proof.status,
    completed: proof.completed,
    courses: proof.phases.map((phase) => ({
      course: phase.course,
      from: phase.from,
      until: phase.until,
      checkpoints: phase.checkpoints.map((row) => ({
        checkpoint: row.checkpoint,
        status: row.status,
        cutoff: row.cutoff,
        completed_at: row.completed_at ?? null,
        reason: row.reason,
        passes: row.passes,
        pending: row.pending ?? []
      }))
    })),
    pending_evidence: pending,
    missing: proof.missing,
    changes: proof.changes,
    evidence,
    attestations
  };
}

// 裁判查看原始记录与待补证区间：只给核对材料，不代替裁定。
export function rawIntervalReport(store, clock, riderId) {
  const proof = proveRider(store, clock, riderId);
  const reads = [];
  for (const event of proof.events) {
    if (event.kind !== 'read') continue;
    const read = store.get('reads', event.read);
    const batch = clock.batchState(read?.decoder);
    reads.push({
      read: event.read,
      chip: event.chip,
      station: event.station,
      local_at: read?.local_at,
      received_at: read?.received_at,
      corrected: event.interval,
      correction_ms: batch?.correction_ms ?? null,
      uncertainty_ms: batch?.uncertainty_ms ?? null,
      updated_by: batch?.updated_by ?? null,
      status: event.status
    });
  }
  return {
    rider: riderId,
    status: proof.status,
    raw_reads: reads,
    pending_intervals: proof.pending_evidence,
    note: '误差范围令先后或是否关门无法确定时，须由裁判核对原始记录并补证，服务不自动判定'
  };
}

export { toIso };
