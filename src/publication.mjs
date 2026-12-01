// 公开发布与后续补传的隔离。
// 发布时冻结一份结果快照；此后到达的旧资料只能触发“待更正”，
// 不能回写已公开的团体成绩，也不能让原码核验结果悄悄变样。
import { conflict } from './errors.mjs';
import { courseAt, changesOf } from './segments.mjs';

export function issuedCodes(store, ref) {
  return store
    .rows('release_codes')
    .filter((row) => row.ref === ref && (row.kind === 'issued' || row.kind === 'reissued'))
    .sort((a, b) => {
      const delta = a._ms_published_at - b._ms_published_at;
      if (delta !== 0) return delta;
      // 同一时刻重签优先，代表最新版本。
      return (a.kind === 'reissued' ? 1 : 0) - (b.kind === 'reissued' ? 1 : 0);
    });
}

export function latestCode(store, ref) {
  return issuedCodes(store, ref).at(-1) ?? null;
}

export function snapshotOf(store, codeId) {
  const row = store.get('result_snapshots', `SN-${codeId}`);
  if (!row) return null;
  return { ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload };
}

export async function saveSnapshot(store, code, payload, actor) {
  const row = {
    id: `SN-${code.id}`,
    ref: code.ref,
    kind: code.kind,
    code: code.id,
    payload: JSON.stringify(payload),
    created_at: code.published_at
  };
  const existing = store.get('result_snapshots', row.id);
  if (existing) return snapshotOf(store, code.id);
  await store.put('result_snapshots', row, { source: 'results-desk', actor });
  return { ...row, payload };
}

// 旧资料补传：按收到时间晚于发布时刻识别，只看与该对象有关联的记录。
export function lateRecords(store, ref, publishedAt) {
  const at = Date.parse(publishedAt);
  const late = [];
  const teamMembers = store.rows('team_members').filter((row) => row.team === ref).map((row) => row.rider);
  const riders = new Set(store.get('riders', ref) ? [ref] : teamMembers);
  const chips = new Set(store.rows('leases').filter((row) => riders.has(row.rider)).map((row) => row.chip));

  const after = (value) => typeof value === 'string' && Date.parse(value) > at;
  for (const row of store.rows('reads')) {
    if (chips.has(row.chip) && after(row.received_at)) {
      late.push({ table: 'reads', id: row.id, at: row.received_at });
    }
  }
  for (const row of store.rows('course_changes')) {
    if (riders.has(row.rider) && after(row.received_at)) {
      late.push({ table: 'course_changes', id: row.id, at: row.received_at });
    }
  }
  for (const row of store.rows('attestations')) {
    if (row.rider && riders.has(row.rider) && after(row.created_at)) {
      late.push({ table: 'attestations', id: row.id, at: row.created_at });
    }
  }
  for (const row of store.rows('witness_reviews')) {
    if (after(row.decided_at)) late.push({ table: 'witness_reviews', id: row.id, at: row.decided_at });
  }
  for (const row of store.rows('batch_updates')) {
    if (after(row.decided_at)) late.push({ table: 'batch_updates', id: row.id, at: row.decided_at });
  }
  return late.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// 发布时可见的声明线路：只采纳发布前已收到的转线。
export function courseAtPublication(store, riderId, publishedAt) {
  const rider = store.get('riders', riderId);
  if (!rider) return null;
  const known = changesOf(store, riderId).filter((change) => Date.parse(change.received_at) <= Date.parse(publishedAt));
  return courseAt(rider, known, Date.parse(publishedAt));
}

// 已发布结果的现场展示：已有快照优先；没有快照的旧码按发布时可见资料补建一份只读版本。
// 后续补传的资料只标注待更正，不替换现场版本。
export function publishedView(store, clock, ref, { render = null } = {}) {
  const code = latestCode(store, ref);
  if (!code) return { published: false, code: null, snapshot: null, late: [], open_corrections: [], requires_correction: false };
  const snapshot = snapshotOf(store, code.id) ?? (render ? render(code) : null);
  const late = lateRecords(store, ref, code.published_at);
  const openCorrections = store
    .rows('corrections')
    .filter((row) => row.ref === ref && row.status === 'open')
    .map((row) => row.id);
  return {
    published: true,
    code: { id: code.id, kind: code.kind, published_at: code.published_at },
    snapshot,
    late,
    open_corrections: openCorrections,
    requires_correction: late.length > 0 || openCorrections.length > 0
  };
}

export function assertPublishable(view) {
  if (view.requires_correction) {
    throw conflict('PUBLISHED_RESULT_UNDER_REVIEW', '已公开结果有待更正的补传资料，须裁判裁定后才能重签', {
      code: view.code?.id,
      late: view.late
    });
  }
}
