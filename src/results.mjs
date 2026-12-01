// 更正与发码。已发出的完赛码不撤回、不静默改写，只追加更正记录；
// 裁判可重签，骑行者本人可申诉，团体已公开的成绩在裁定前保持原样。
import { conflict, notFound, unprocessable } from './errors.mjs';
import { parseTime, toIso } from './time.mjs';
import { proveRider } from './segments.mjs';
import { evaluateTeam, teamSnapshot } from './teams.mjs';
import { publishedView, courseAtPublication, issuedCodes, latestCode, snapshotOf } from './publication.mjs';

export function correctionsFor(store, ref) {
  return store
    .rows('corrections')
    .filter((row) => row.ref === ref)
    .sort((a, b) => (a._ms_created_at ?? 0) - (b._ms_created_at ?? 0));
}

// 新事实到达后，为某个人或团体登记更正。原签发记录不动。
export async function fileCorrection(store, { ref, kind = 'reissue', subject = null, reason, actor = null, at = new Date().toISOString() }) {
  if (!reason || typeof reason !== 'string') throw unprocessable('MISSING_REASON', '更正必须说明原因');
  const target = store.get('riders', ref) ?? store
    .rows('release_codes')
    .find((row) => row.ref === ref);
  if (!target) throw notFound('UNKNOWN_REF', `没有可更正的骑手或团体：${ref}`);
  const open = store
    .rows('corrections')
    .find((row) => row.ref === ref && row.status === 'open');
  if (open) {
    return { duplicate: true, correction: publicCorrection(open) };
  }
  const id = `CR-${ref}-${parseTime(at)}`;
  const row = {
    id,
    ref,
    kind,
    subject,
    reason,
    status: 'open',
    created_at: at,
    adjudicator: null,
    decided_at: null,
    note: null
  };
  await store.put('corrections', row, { source: 'results-desk', actor });
  return { duplicate: false, correction: publicCorrection(row) };
}

// 裁判决定更正：accept 表示以更正为准并重签，reject 表示维持原结果。
// 无论哪种，原码核验结果都保留在 release_codes 与原码查询里。
export async function decideCorrection(store, clock, id, { decision, adjudicator, note = null, at = new Date().toISOString() }) {
  const correction = store.get('corrections', id);
  if (!correction) throw notFound('UNKNOWN_CORRECTION', `未登记的更正：${id}`);
  if (correction.status !== 'open') {
    return { duplicate: true, correction: publicCorrection(correction) };
  }
  if (!['accepted', 'rejected'].includes(decision)) {
    throw unprocessable('INVALID_DECISION', '裁定只能是 accepted 或 rejected');
  }
  if (!adjudicator) throw unprocessable('MISSING_ADJUDICATOR', '裁定必须记录裁判');
  const updated = await store.replace('corrections', id, {
    ...publicCorrection(correction),
    status: decision,
    adjudicator,
    decided_at: at,
    note
  }, { source: 'judge-desk', actor: adjudicator });

  let reissued = null;
  if (decision === 'accepted' && correction.kind === 'reissue') {
    const rider = store.get('riders', correction.ref);
    if (rider) {
      const proof = proveRider(store, clock, correction.ref);
      if (proof.completed) {
        const row = {
          id: `X-${correction.ref}-R-${parseTime(at)}`,
          ref: correction.ref,
          kind: 'reissued',
          published_at: at
        };
        await store.put('release_codes', row, { source: 'judge-desk', actor: adjudicator });
        reissued = row;
      }
    }
  }

  return { duplicate: false, correction: publicCorrection(updated.row), reissued };
}

export function publicCorrection(row) {
  return {
    id: row.id,
    ref: row.ref,
    kind: row.kind,
    subject: row.subject ?? null,
    reason: row.reason,
    status: row.status,
    created_at: row.created_at,
    adjudicator: row.adjudicator ?? null,
    decided_at: row.decided_at ?? null,
    note: row.note ?? null
  };
}

// 骑行者本人申诉：只追加申诉，不改变结果，也不修改已公开的团体成绩。
export async function fileAppeal(store, { ref, correction = null, reason, at = new Date().toISOString() }) {
  if (!reason) throw unprocessable('MISSING_REASON', '申诉必须说明原因');
  if (!store.get('riders', ref)) throw notFound('UNKNOWN_RIDER', `未登记的骑手：${ref}`);
  if (correction && !store.get('corrections', correction)) {
    throw notFound('UNKNOWN_CORRECTION', `未登记的更正：${correction}`);
  }
  const id = `AP-${ref}-${parseTime(at)}`;
  const row = { id, ref, correction, reason, created_at: at, status: 'filed' };
  await store.put('appeals', row, { source: 'rider', actor: ref });
  return row;
}

// 完赛码核验：每个码按发出时的版本呈现。原码不会因为后续裁定而被悄悄改写；
// 重签码单列，核验者能同时看到原码结果与更正原因。
export function verifyRelease(store, clock, { code = null, ref }) {
  const target = ref ?? (code ? store.get('release_codes', code)?.ref : null);
  if (!target) throw notFound('UNKNOWN_RELEASE', '找不到对应的完赛码');
  const codes = issuedCodes(store, target);
  const team = store.rows('team_members').some((row) => row.team === target);
  const rider = store.get('riders', target);
  if (codes.length === 0 && !rider) {
    throw notFound('UNKNOWN_RELEASE', `没有已发出的完赛码：${target}`);
  }
  const corrections = correctionsFor(store, target).map(publicCorrection);
  const proof = rider ? proveRider(store, clock, target) : null;
  const latest = codes.at(-1);

  return {
    ref: target,
    kind: team ? 'team' : 'rider',
    current_code: code && store.get('release_codes', code) ? code : latest?.id ?? null,
    codes: codes.map((row) => {
      const snapshot = snapshotOf(store, row.id);
      const supersededBy = codes.find((other) => other._ms_published_at > row._ms_published_at);
      return {
        id: row.id,
        kind: row.kind,
        published_at: row.published_at,
        // 原码保留发出时核验到的结果；重签码单独表达。
        result: snapshot ? 'published' : 'issued',
        snapshot: snapshot?.payload ?? null,
        superseded_by: supersededBy?.id ?? null,
        correction_reason: supersededBy
          ? corrections.find((row2) => row2.status === 'accepted')?.reason ?? null
          : null
      };
    }),
    corrections,
    appeals: store.rows('appeals').filter((row) => row.ref === target).map((row) => ({
      id: row.id,
      reason: row.reason,
      created_at: row.created_at,
      status: row.status
    })),
    // 现行规则下的复核结果：单独展示，不替换原码结果。
    current_review: team
      ? { status: latestCode(store, target) ? 'published' : 'unpublished' }
      : proof
        ? {
            completed: proof.completed,
            status: proof.status,
            effective_course: proof.effective_course,
            pending_evidence: proof.pending_evidence
          }
        : null
  };
}

// 现场显示只接受已经发布的团队结果。已发布的版本按发布时快照展示；
// 后续补传的资料只标注“待更正”，不改动现场上的成绩。
export function publicTeamBoard(store, clock, teamId) {
  const view = publishedView(store, clock, teamId, {
    render: (code) => teamSnapshot(store, evaluateTeam(store, clock, code.ref), code.published_at)
  });
  if (!view.published) {
    throw conflict('NOT_PUBLISHED', `队伍 ${teamId} 的团体结果尚未发布，不能现场显示`);
  }
  return {
    team: teamId,
    display: view.snapshot,
    source_code: view.code,
    provisional: view.requires_correction,
    late_records: view.late,
    corrections_under_review: view.open_corrections,
    note: view.requires_correction
      ? '发布后有补传资料或未结更正，现场维持已发布版本，等待裁判裁定'
      : null
  };
}

export { toIso };
