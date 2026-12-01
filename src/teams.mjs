// 团体完赛：章程要求计入的成员全部完成章程指定线路后才发布；
// 转线成员只有在队伍章程相容时才仍可计入同一结果。
import { conflict, notFound, unprocessable } from './errors.mjs';
import { courseOf, proveRider } from './segments.mjs';
import { parseTime } from './time.mjs';
import { latestCode, publishedView, saveSnapshot, courseAtPublication } from './publication.mjs';

// team_rule 是线路能否用于团体的开关。long_only 表示该线路可做团体线，
// individual 表示只做个人成绩；其具体兼容性仍由队伍章程（team_members）表达。
export function teamCompatible(course) {
  return course.team_rule !== 'individual';
}

export function teamMembers(store, teamId) {
  return store
    .rows('team_members')
    .filter((row) => row.team === teamId)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function teamCourse(store, teamId) {
  const members = teamMembers(store, teamId);
  if (members.length === 0) return null;
  const first = store.get('riders', members[0].rider);
  return first?.course ?? null;
}

export function evaluateTeam(store, clock, teamId) {
  const members = teamMembers(store, teamId);
  if (members.length === 0) throw notFound('UNKNOWN_TEAM', `未登记的队伍：${teamId}`);

  // 队伍章程指定线路：以 required 成员的首个声明线路为准（资料里同队一致）。
  const declaredCourses = new Set(members.map((member) => store.get('riders', member.rider)?.course).filter(Boolean));
  const charterCourse = declaredCourses.size === 1 ? [...declaredCourses][0] : null;

  const results = members.map((member) => {
    const rider = store.get('riders', member.rider);
    if (!rider) {
      return { rider: member.rider, required: member.required, status: 'unknown_rider', counts: false, reason: '骑手未登记' };
    }
    const proof = proveRider(store, clock, member.rider);
    const course = courseOf(store, proof.effective_course);
    const compatible = teamCompatible(course);
    const onCharterCourse = charterCourse === null || proof.effective_course === charterCourse;
    const counts = member.required && compatible && onCharterCourse && proof.completed;
    let status = 'counted';
    let reason = null;
    if (!member.required) {
      status = 'not_required';
    } else if (!compatible) {
      status = 'course_not_team_compatible';
      reason = `线路 ${course.id} 的章程规则 ${course.team_rule} 不能计入团体`;
    } else if (!onCharterCourse) {
      status = 'course_changed_incompatible';
      reason = `有效线路 ${proof.effective_course} 与队伍章程线路 ${charterCourse} 不相同`;
    } else if (!proof.completed) {
      status = proof.status;
      reason = proof.pending_evidence.length > 0 ? '仍有区间待补证' : '尚未完成章程指定线路';
    }
    return {
      rider: member.rider,
      required: member.required,
      status,
      counts,
      reason,
      declared_course: proof.declared_course,
      effective_course: proof.effective_course,
      proof_status: proof.status,
      pending_evidence: proof.pending_evidence,
      missing: proof.missing
    };
  });

  const required = results.filter((row) => row.required);
  const published = required.length > 0 && required.every((row) => row.counts === true);
  const reasons = [];
  if (charterCourse === null) reasons.push('队伍成员的声明线路不一致，无法确定章程线路');
  for (const row of required) {
    if (!row.counts) reasons.push(`${row.rider}：${row.reason ?? row.status}`);
  }

  const release = store
    .rows('release_codes')
    .filter((row) => row.ref === teamId && row.kind === 'issued')
    .sort((a, b) => a._ms_published_at - b._ms_published_at)
    .at(-1);

  return {
    team: teamId,
    charter_course: charterCourse,
    members: results,
    required_count: required.length,
    counted_count: required.filter((row) => row.counts).length,
    published,
    publishable: published,
    status: published ? 'complete' : reasons.length > 0 ? 'incomplete' : 'pending',
    reasons,
    release: release ? { id: release.id, published_at: release.published_at } : null
  };
}

// 发布团体完赛必须同时满足：全员计入、已经裁定未决事项、未被更正冻结。
export async function publishTeam(store, clock, teamId, { actor = null, at = new Date().toISOString() } = {}) {
  const existing = latestCode(store, teamId);
  if (existing) {
    // 已发布的结果不重算、不覆盖；后续资料只能走更正流程。
    const view = publishedView(store, clock, teamId, {
      render: (code) => teamSnapshot(store, evaluateTeam(store, clock, code.ref), code.published_at)
    });
    return { duplicate: true, release: { id: existing.id, ref: teamId, at: existing.published_at }, view };
  }
  const evaluation = evaluateTeam(store, clock, teamId);
  if (!evaluation.published) {
    throw conflict('TEAM_NOT_COMPLETE', `队伍 ${teamId} 尚未满足发布条件`, { reasons: evaluation.reasons });
  }
  const row = {
    id: `X-${teamId}-${parseTime(at)}`,
    ref: teamId,
    kind: 'issued',
    published_at: at
  };
  await store.put('release_codes', row, { source: 'finish-desk', actor });
  const snapshot = await saveSnapshot(store, row, teamSnapshot(store, evaluation, at), actor);
  return { duplicate: false, release: row, evaluation, snapshot };
}

// 发布时刻的可见结果：成员线路以发布前已收到的转线为准。
export function teamSnapshot(store, evaluation, publishedAt) {
  return {
    team: evaluation.team,
    published_at: publishedAt,
    charter_course: evaluation.charter_course,
    members: evaluation.members.map((member) => ({
      rider: member.rider,
      required: member.required,
      course: courseAtPublication(store, member.rider, publishedAt) ?? member.effective_course,
      status: member.counts ? 'finished' : member.status
    }))
  };
}

// 个人完赛码：分段证明已完成才可发出；团体成绩已公开时不得被悄悄改写。
export function personalRelease(store, clock, riderId) {
  const proof = proveRider(store, clock, riderId);
  const codes = store
    .rows('release_codes')
    .filter((row) => row.ref === riderId)
    .sort((a, b) => a._ms_published_at - b._ms_published_at);
  return {
    rider: riderId,
    completed: proof.completed,
    status: proof.status,
    pending_evidence: proof.pending_evidence,
    codes: codes.map((row) => ({ id: row.id, kind: row.kind, published_at: row.published_at })),
    issued: codes.filter((row) => row.kind === 'issued').map((row) => row.id)
  };
}

export function requireTeamCourse(store, teamId) {
  const course = teamCourse(store, teamId);
  if (!course) throw unprocessable('NO_TEAM_COURSE', `队伍 ${teamId} 没有可用的章程线路`);
  return courseOf(store, course);
}
