// 分段证明：线路要求的点必须按实际顺序、在关门前经过，且归属于本人。
// 转线以办理站办理时刻为界：办理前真实经过的点保留，办理后按新线路继续。
import { notFound } from './errors.mjs';
import { cutoffRelation, toIso } from './time.mjs';
import { attributeRead, mergeSameStation } from './attribution.mjs';

export function courseOf(store, id) {
  const course = store.get('courses', id);
  if (!course) throw notFound('UNKNOWN_COURSE', `未登记的线路：${id}`);
  return {
    id: course.id,
    checkpoints: course.checkpoint_order.split(',').map((name) => name.trim()).filter(Boolean),
    team_rule: course.team_rule
  };
}

export function changesOf(store, rider) {
  return store
    .rows('course_changes')
    .filter((row) => row.rider === rider)
    .sort((a, b) => a._ms_effective_at - b._ms_effective_at);
}

export function courseAt(riderRow, changes, atMs) {
  let course = riderRow.course;
  for (const change of changes) {
    if (atMs >= change._ms_effective_at) course = change.new_course;
  }
  return course;
}

// 每次办理把时间轴切一段。until 是硬边界：此后按新线路，旧线路不再采纳。
export function coursePhases(riderRow, changes) {
  const phases = [];
  let cursor = -Infinity;
  let course = riderRow.course;
  for (const change of changes) {
    phases.push({ course, from: cursor, until: change._ms_effective_at, change, superseded: true });
    cursor = change._ms_effective_at;
    course = change.new_course;
  }
  // 最后一次办理后的线路是有效线路，之前真实经过的点仍可计入。
  phases.push({ course, from: cursor, until: Infinity, change: changes.at(-1) ?? null, superseded: false });
  return phases;
}

// 收集骑手名下可作为证明的事件。扫码未归属的只列为待补证；
// 人工旁证须经裁判接收才进入成绩。
export function evidenceEvents(store, clock, riderId) {
  const events = [];
  const attestationsByRead = new Map();
  for (const row of store.rows('attestations')) {
    if (!row.read) continue;
    const list = attestationsByRead.get(row.read) ?? [];
    list.push(row);
    attestationsByRead.set(row.read, list);
  }

  for (const read of store.rows('reads')) {
    const attribution = attributeRead(store, clock, read);
    if (!attribution.interval) continue;
    const attests = (attestationsByRead.get(read.id) ?? [])
      .sort((a, b) => (a._ms_created_at ?? 0) - (b._ms_created_at ?? 0));
    const accepted = attests.filter((row) => row.decision === 'accepted');
    const rejected = attests.filter((row) => row.decision === 'rejected');
    const pending = attests.filter((row) => row.decision === null);

    let owner = null;
    let status;
    if (accepted.length > 0) {
      owner = accepted.at(-1).rider ?? attribution.rider;
      status = 'attested';
    } else if (attribution.status === 'attributed' || attribution.status === 'attributed_with_notes') {
      owner = attribution.rider;
      status = attribution.status;
    } else {
      status = attribution.status;
    }

    if (owner !== riderId) {
      if (owner === null && attribution.candidates.includes(riderId)) {
        events.push({
          kind: 'read',
          read: read.id,
          rider: riderId,
          station: attribution.station,
          interval: attribution.interval,
          source: 'decoder',
          status: 'needs_evidence',
          attribution,
          pending_attestations: pending.map((row) => row.id)
        });
      }
      continue;
    }

    if (pending.length > 0 || attribution.status === 'needs_evidence') {
      events.push({
        kind: 'read',
        read: read.id,
        rider: riderId,
        station: attribution.station,
        interval: attribution.interval,
        source: 'decoder',
        status: 'needs_evidence',
        attribution,
        pending_attestations: pending.map((row) => row.id),
        rejected_attestations: rejected.map((row) => row.id)
      });
      continue;
    }

    events.push({
      kind: 'read',
      read: read.id,
      rider: riderId,
      station: attribution.station,
      interval: attribution.interval,
      source: 'decoder',
      status,
      attribution,
      rejected_attestations: rejected.map((row) => row.id)
    });
  }

  for (const note of store.rows('witness_notes')) {
    if (note.rider !== riderId) continue;
    const reviews = store
      .rows('witness_reviews')
      .filter((row) => row.note === note.id)
      .sort((a, b) => (a._ms_decided_at ?? 0) - (b._ms_decided_at ?? 0));
    const lastReview = reviews.at(-1);
    const accepted = lastReview?.decision === 'accepted' || Boolean(note.adjudicator);
    const rejected = lastReview?.decision === 'rejected' && !note.adjudicator;
    const base = {
      kind: 'witness',
      witness: note.id,
      rider: riderId,
      station: note.station,
      interval: { lo: note._ms_note_at, hi: note._ms_note_at, mid: note._ms_note_at, uncertainty_ms: 0 },
      source: 'witness'
    };
    if (!accepted) {
      events.push({ ...base, status: rejected ? 'rejected' : 'pending_review' });
      continue;
    }
    events.push({
      ...base,
      status: 'accepted',
      adjudicator: note.adjudicator ?? lastReview?.adjudicator ?? null
    });
  }

  return events;
}

// 某站点关门的资料基准：该站所有采集器批次中最晚的关门时间。
export function decoderCutoff(store, station) {
  let cutoff = null;
  for (const batch of store.rows('decoder_batches')) {
    if (batch.station !== station || batch._ms_cutoff === null) continue;
    if (cutoff === null || batch._ms_cutoff > cutoff) cutoff = batch._ms_cutoff;
  }
  return cutoff;
}

const CONFIRMED = new Set(['attributed', 'attributed_with_notes', 'attested', 'accepted']);

// 只把已确认的到点用于证明；同站扫码与旁证重叠时合并为一次经过。
function stationGroups(store, events, within) {
  const usable = events
    .filter((event) => CONFIRMED.has(event.status))
    .filter((event) => within(event.interval))
    .map((event) => ({
      ...event,
      reads: event.kind === 'read' ? [event.read] : [],
      witnesses: event.kind === 'witness' ? [event.witness] : []
    }));
  const merged = mergeSameStation(usable);
  const result = new Map();
  for (const [station, groups] of merged) {
    const cutoff = decoderCutoff(store, station);
    result.set(station, groups.map((group) => ({
      ...group,
      cutoff_relation: cutoff === null ? null : cutoffRelation(group.interval, cutoff)
    })));
  }
  return result;
}

// 在所有必经点中找一条按时间先后、都在关门前且已确认的经过链。
// 返回 null 表示没有完整链；部分链用于报出最远进行到哪一点。
function findChain(course, groupsFor) {
  const choices = course.checkpoints.map((checkpoint) => groupsFor(checkpoint)
    .filter((group) => group.cutoff_relation === 'on_time')
    .sort((a, b) => a.interval.lo - b.interval.lo));

  const chains = [];
  const search = (index, previous, picked) => {
    if (index === course.checkpoints.length) {
      chains.push([...picked]);
      return;
    }
    for (const group of choices[index]) {
      if (previous && group.interval.lo < previous.interval.hi) continue;
      picked.push({ checkpoint: course.checkpoints[index], group });
      search(index + 1, group, picked);
      picked.pop();
    }
    // 允许在此点中断，记录已达最长前缀。
    if (picked.length > 0) chains.push([...picked]);
  };
  search(0, null, []);
  if (chains.length === 0) return { chain: null, furthest: 0 };
  chains.sort((a, b) => (b.length - a.length) || (a.at(-1).group.interval.lo - b.at(-1).group.interval.lo));
  const best = chains[0];
  return { chain: best.length === course.checkpoints.length ? best : null, furthest: best.length, partial: best };
}

function pendingFor(events, checkpoint, within) {
  return events
    .filter((event) => event.station === checkpoint && within(event.interval))
    .filter((event) => event.status === 'needs_evidence' || event.status === 'pending_review')
    .map((event) => ({
      read: event.read ?? null,
      witness: event.witness ?? null,
      from: toIso(event.interval.lo),
      to: toIso(event.interval.hi),
      reasons: event.attribution?.notes ?? [],
      candidates: event.attribution?.candidates ?? []
    }));
}

// 评估某线路阶段。superseded 阶段只看办理前；有效线路阶段计入全部真实经过。
export function evaluatePhase(store, phase, events, { allEvents = [] } = {}) {
  const course = courseOf(store, phase.course);
  const within = phase.superseded
    ? (interval) => interval.hi <= phase.until
    : () => true;
  const groups = stationGroups(store, events, within);
  const groupsFor = (checkpoint) => groups.get(checkpoint) ?? [];

  const { chain, furthest, partial } = findChain(course, groupsFor);
  const picked = new Map((chain ?? partial ?? []).map(({ checkpoint, group }) => [checkpoint, group]));

  const checkpoints = course.checkpoints.map((checkpoint) => {
    const cutoff = decoderCutoff(store, checkpoint);
    const group = picked.get(checkpoint);
    const passList = groupsFor(checkpoint).map((item) => ({
      from: toIso(item.interval.lo),
      to: toIso(item.interval.hi),
      cutoff_relation: item.cutoff_relation,
      sources: item.sources,
      reads: item.reads,
      witnesses: item.witnesses
    }));
    const pending = pendingFor(events, checkpoint, within);

    if (group && group.cutoff_relation === 'on_time') {
      // 该点已完成，但同一站还有无法排除的区间时，仍要向裁判报出待补证范围。
      const uncertain = passList.some((item) => item.cutoff_relation === 'uncertain');
      return {
        checkpoint,
        course: course.id,
        status: 'completed',
        cutoff: toIso(cutoff),
        completed_at: toIso(group.interval.lo),
        interval: { from: toIso(group.interval.lo), to: toIso(group.interval.hi) },
        passes: passList,
        pending,
        reason: null,
        note: uncertain || pending.length > 0 ? '同站还有无法确定的区间，请裁判核对原始记录' : null
      };
    }

    if (pending.length > 0 || passList.some((item) => item.cutoff_relation === 'uncertain')) {
      return {
        checkpoint,
        course: course.id,
        status: 'needs_evidence',
        cutoff: toIso(cutoff),
        passes: passList,
        pending,
        reason: passList.some((item) => item.cutoff_relation === 'uncertain')
          ? '误差范围跨过关门时间，无法确定是否赶上'
          : '该点到点归属或顺序尚待补证'
      };
    }

    if (passList.length === 0) {
      return {
        checkpoint,
        course: course.id,
        status: 'missing',
        cutoff: toIso(cutoff),
        passes: [],
        pending: [],
        reason: '没有可归属该点的到点记录'
      };
    }

    const late = passList.every((item) => item.cutoff_relation === 'late');
    if (late) {
      return {
        checkpoint,
        course: course.id,
        status: 'late',
        cutoff: toIso(cutoff),
        passes: passList,
        pending: [],
        reason: '到达晚于关门时间'
      };
    }
    // 有到点且不晚于关门，但无法排出与前面点的先后：顺序待证，不能直接判完成或缺失。
    return {
      checkpoint,
      course: course.id,
      status: 'needs_evidence',
      cutoff: toIso(cutoff),
      passes: passList,
      pending: passList.map((item) => ({
        from: item.from,
        to: item.to,
        reasons: ['与前一必经点的先后在误差范围内无法确定'],
        order_relation: 'uncertain'
      })),
      reason: '到点顺序与线路要求相反或无法确定'
    };
  });

  return {
    course: course.id,
    effective: !phase.superseded,
    from: toIso(phase.from),
    until: toIso(phase.until),
    change: phase.change
      ? {
          id: phase.change.id,
          origin_station: phase.change.origin_station,
          effective_at: phase.change.effective_at,
          received_at: phase.change.received_at
        }
      : null,
    checkpoints,
    segment_complete: checkpoints.length > 0 && checkpoints.every((row) => row.status === 'completed')
  };
}

// 骑手完整的分段证明。有效线路是最后一次办理后的线路；
// 之前阶段的真实经过保留，供裁判核对，但不计入有效线路的后续路段。
export function proveRider(store, clock, riderId) {
  const rider = store.get('riders', riderId);
  if (!rider) throw notFound('UNKNOWN_RIDER', `未登记的骑手：${riderId}`);
  const changes = changesOf(store, riderId);
  const phases = coursePhases(rider, changes);
  const events = evidenceEvents(store, clock, riderId);
  const phaseResults = phases.map((phase) => evaluatePhase(store, phase, events));

  const latest = phaseResults.at(-1);
  const completed = latest.segment_complete;
  // 待补证区间可能落在已经完成的点上，也可能落在旧线路上；两者都要报给裁判。
  const pending = phaseResults.flatMap((phase) => phase.checkpoints
    .filter((row) => row.status === 'needs_evidence' || (row.pending && row.pending.length > 0))
    .map((row) => ({
      course: phase.course,
      checkpoint: row.checkpoint,
      status: row.status,
      reason: row.reason,
      pending: row.pending ?? []
    })));
  const effective = phaseResults.filter((phase) => phase.effective);
  const missing = effective.flatMap((phase) => phase.checkpoints
    .filter((row) => row.status !== 'completed' && row.status !== 'needs_evidence')
    .map((row) => ({ course: phase.course, checkpoint: row.checkpoint, status: row.status, reason: row.reason })));

  return {
    rider: riderId,
    team: rider.team,
    wave: rider.wave,
    declared_course: rider.course,
    effective_course: latest.course,
    changes: changes.map((row) => ({
      id: row.id,
      origin_station: row.origin_station,
      old_course: row.old_course,
      new_course: row.new_course,
      effective_at: row.effective_at,
      received_at: row.received_at
    })),
    phases: phaseResults,
    completed,
    status: completed ? 'complete' : pending.length > 0 ? 'needs_evidence' : 'incomplete',
    pending_evidence: pending,
    missing,
    events: events.map((event) => ({
      kind: event.kind,
      read: event.read ?? null,
      witness: event.witness ?? null,
      chip: event.attribution?.chip ?? null,
      station: event.station,
      source: event.source,
      status: event.status,
      interval: { from: toIso(event.interval.lo), to: toIso(event.interval.hi) }
    }))
  };
}

// 同一芯片同一次经过被两位骑手引用，必须停下等待裁定。
export function detectSharedReads(store, clock) {
  const shared = [];
  for (const read of store.rows('reads')) {
    const attribution = attributeRead(store, clock, read);
    const riders = new Set();
    if (attribution.rider) riders.add(attribution.rider);
    for (const row of store.rows('attestations')) {
      if (row.read === read.id && row.decision === 'accepted' && row.rider) riders.add(row.rider);
    }
    if (riders.size > 1) shared.push({ read: read.id, chip: read.chip, riders: [...riders] });
  }
  return shared;
}
