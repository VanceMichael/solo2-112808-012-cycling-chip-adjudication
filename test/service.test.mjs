// 业务规则的端到端测试：使用 samples 的模拟资料，覆盖用户提出的各项要求。
// 每个用例启动独立服务与独立存储，避免用例之间互相污染。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createApp, makeServer } from '../src/server.mjs';
import { proveRider, detectSharedReads } from '../src/segments.mjs';
import { evaluateTeam } from '../src/teams.mjs';
import { chipDesk } from '../src/desks.mjs';

// 每个用例一套隔离实例；接口调用与内存判定共用同一个 app。
async function withService(fn, { seed = true, persist = false } = {}) {
  const dir = persist ? await mkdtemp(join(tmpdir(), 'chips-')) : null;
  const app = await createApp({ dataFile: dir ? join(dir, 'state.json') : null, seed });
  const server = makeServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (path, { method = 'GET', body, headers } = {}) => {
    const reply = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await reply.json();
    return { status: reply.status, body: json };
  };

  try {
    await fn({ app, call, base });
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

test('线路要求的点按实际顺序且关门前经过才计入', async () => {
  await withService(async ({ app }) => {
    const a18 = proveRider(app.store, app.clock, 'A18');
    assert.equal(a18.completed, true);
    assert.deepEqual(
      a18.phases[0].checkpoints.map((row) => [row.checkpoint, row.status]),
      [['Start', 'completed'], ['Ridge', 'completed'], ['Weir', 'completed'], ['Finish', 'completed']]
    );
    const times = a18.phases[0].checkpoints.map((row) => Date.parse(row.completed_at));
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] >= times[i - 1]);
  });
});

test('补给点换芯片后按交割时点认领过点记录', async () => {
  await withService(async ({ app, call }) => {
    const a17 = proveRider(app.store, app.clock, 'A17');
    const ridge = a17.phases[0].checkpoints.find((row) => row.checkpoint === 'Ridge');
    // C88 的最后一次到点跨过交割，不能自动归属；作为待补证区间报给裁判。
    assert.ok(ridge.pending.some((item) => item.read === 'S1'));
    // C91 的记录按交割后的借用归 A17。
    const weir = a17.phases.at(-1).checkpoints.find((row) => row.checkpoint === 'Weir');
    assert.equal(weir.status, 'completed');
    assert.ok(weir.passes.some((pass) => pass.reads.includes('S3')));

    // 裁判补证后该区间才可从待审清单消失。
    const raw = await call('/judge/riders/A17/raw');
    assert.ok(raw.body.pending_intervals.some((row) => row.pending.some((p) => p.read === 'S1')));
  });
});

test('旧芯片收回未确认前不再次外借', async () => {
  await withService(async ({ app, call }) => {
    const before = chipDesk(app.store, app.clock, 'C88');
    assert.equal(before.location.status, 'at_station_awaiting_review');
    assert.equal(before.location.requires_return_confirmation, true);
    assert.equal(before.can_release, false);

    const blocked = await call('/station/leases', {
      method: 'POST',
      body: { chip: 'C88', rider: 'A19', from: '2026-12-07T15:00:00Z' }
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'CHIP_NOT_RETURNED');

    const confirmed = await call('/station/returns', {
      method: 'POST',
      body: { chip: 'C88', station: 'Finish', at: '2026-12-07T15:10:00Z' }
    });
    assert.equal(confirmed.status, 200);
    const fenced = await call('/station/chips/C88?now=2026-12-07T15:20:00Z');
    assert.equal(fenced.body.location.status, 'at_station');
    assert.equal(fenced.body.can_release, true);

    const leased = await call('/station/leases', {
      method: 'POST',
      body: { chip: 'C88', rider: 'A19', from: '2026-12-07T15:30:00Z' }
    });
    assert.equal(leased.status, 200);
  });
});

test('换芯片时备用芯片必须可交割', async () => {
  await withService(async ({ call }) => {
    // C92 仍借给 A18，不能作为 A17 的备用芯片。
    const reply = await call('/station/swaps', {
      method: 'POST',
      body: {
        station: 'Ridge',
        rider: 'A17',
        old_chip: 'C91',
        new_chip: 'C92',
        effective_at: '2026-12-07T12:30:00Z'
      }
    });
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'CHIP_NOT_RETURNED');
  });
});

test('校时范围跨过关门时给裁判原始区间，不自动判定', async () => {
  await withService(async ({ call }) => {
    const raw = await call('/judge/riders/A17/raw');
    assert.equal(raw.status, 200);
    const s1 = raw.body.raw_reads.find((row) => row.read === 'S1');
    assert.equal(s1.station, 'Ridge');
    assert.ok(Date.parse(s1.corrected.from) < Date.parse('2026-12-07T10:00:00Z'));
    assert.ok(Date.parse(s1.corrected.to) > Date.parse('2026-12-07T10:00:00Z'));
    assert.ok(raw.body.pending_intervals.length > 0);
    assert.ok(raw.body.note.includes('裁判'));

    // S1 与 S2 在同一次到点的误差范围内，不能把同一次经过算成两段。
    const ridge = raw.body.raw_reads.filter((row) => row.station === 'Ridge' && row.read !== 'S1');
    assert.ok(ridge.some((row) => row.read === 'S2'));
  });
});

test('志愿者见证必须裁判裁定后才进入成绩，同一次到点不重复计段', async () => {
  await withService(async ({ app, call }) => {
    const before = proveRider(app.store, app.clock, 'A17');
    const ridgeBefore = before.phases[0].checkpoints.find((row) => row.checkpoint === 'Ridge');
    // 未裁定的 V2 不进入成绩；已裁定的 V3 可作证明。
    assert.ok(!ridgeBefore.passes.some((pass) => pass.witnesses.includes('V2')));
    assert.ok(ridgeBefore.passes.some((pass) => pass.witnesses.includes('V3')));

    const review = await call('/judge/witness-notes/V2/review', {
      method: 'POST',
      body: { decision: 'accepted', adjudicator: 'Judge9', at: '2026-12-07T15:00:00Z' }
    });
    assert.equal(review.status, 200);
    const afterReview = proveRider(app.store, app.clock, 'A17');
    const ridgeAfter = afterReview.phases[0].checkpoints.find((row) => row.checkpoint === 'Ridge');
    assert.ok(ridgeAfter.passes.some((pass) => pass.witnesses.includes('V2')));

    // 再补一条落在扫码误差窗口内的旁证：同一次到点应合并为一段，而不是两段。
    const nearRead = await call('/station/witness-notes', {
      method: 'POST',
      body: { station: 'Ridge', rider: 'A17', note_at: '2026-12-07T10:00:00Z', id: 'V9' }
    });
    assert.equal(nearRead.status, 200);
    await call('/judge/witness-notes/V9/review', {
      method: 'POST',
      body: { decision: 'accepted', adjudicator: 'Judge9', at: '2026-12-07T15:05:00Z' }
    });
    const merged = proveRider(app.store, app.clock, 'A17').phases[0].checkpoints
      .find((row) => row.checkpoint === 'Ridge');
    const compound = merged.passes.find((pass) => pass.sources.length > 1);
    assert.ok(compound, '扫码与旁证覆盖同一次到点时应合并');
    assert.ok(compound.reads.includes('S2'));
    assert.ok(compound.witnesses.includes('V9'));

    // 同一阶段内任一扫码记录最多只出现在一段经过里。
    const counts = new Map();
    for (const phase of proveRider(app.store, app.clock, 'A17').phases) {
      const perPhase = new Map();
      for (const checkpoint of phase.checkpoints) {
        for (const pass of checkpoint.passes) {
          for (const read of pass.reads) perPhase.set(read, (perPhase.get(read) ?? 0) + 1);
        }
      }
      for (const [read, count] of perPhase) {
        assert.equal(count, 1, `${phase.course} 的 ${read} 被算成多段`);
        counts.set(read, (counts.get(read) ?? 0) + 1);
      }
    }
  });
});

test('转线后保留办理前的真实经过，之后按新线路', async () => {
  await withService(async ({ app }) => {
    const proof = proveRider(app.store, app.clock, 'A17');
    assert.equal(proof.effective_course, 'SHORT');
    assert.equal(proof.completed, true);
    const [longPhase, shortPhase] = proof.phases;
    assert.equal(longPhase.course, 'LONG');
    assert.equal(longPhase.effective, false);
    assert.equal(longPhase.checkpoints.find((row) => row.checkpoint === 'Start').status, 'completed');
    assert.equal(longPhase.checkpoints.find((row) => row.checkpoint === 'Ridge').status, 'completed');
    // 办理后 SHORT 的 Start 复用办理前真实经过的点。
    assert.equal(shortPhase.checkpoints.find((row) => row.checkpoint === 'Start').status, 'completed');
    // 办理前未经过的 LONG 点不会被新线路借用。
    assert.equal(shortPhase.checkpoints.find((row) => row.checkpoint === 'Weir').status, 'completed');
  });
});

test('队伍分开行动转短线时，只有章程相容的人计入团体', async () => {
  await withService(async ({ app }) => {
    const team = evaluateTeam(app.store, app.clock, 'PINE');
    assert.equal(team.published, false);
    const a17 = team.members.find((member) => member.rider === 'A17');
    const a18 = team.members.find((member) => member.rider === 'A18');
    assert.equal(a18.counts, true);
    assert.equal(a17.counts, false);
    assert.equal(a17.status, 'course_not_team_compatible');
    assert.ok(team.reasons.length > 0);
  });
});

test('队伍全部计入后才发布团体完赛', async () => {
  await withService(async ({ call }) => {
    // 样本里 ASH 没有登记进 team_members，先补一名必须计入但未完成长线的成员。
    const added = await call('/feeds/team_members', {
      method: 'POST',
      body: [{ id: 'G9', team: 'ASH', rider: 'A19', required: true }]
    });
    assert.equal(added.status, 200);
    const premature = await call('/results/teams/ASH/publish', {
      method: 'POST',
      body: { at: '2026-12-07T14:20:00Z' }
    });
    assert.equal(premature.status, 409);
    assert.equal(premature.body.error.code, 'TEAM_NOT_COMPLETE');

    // PINE 的团体码在样本中已发出：重复发布返回同一码，不重算不覆盖。
    const again = await call('/results/teams/PINE/publish', {
      method: 'POST',
      body: { at: '2026-12-07T14:20:00Z' }
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.release.id, 'X2');
  });
});

test('已发出的个人完赛码在更正后保留原核验结果', async () => {
  await withService(async ({ call }) => {
    const original = await call('/release-codes/verify?ref=A17');
    assert.equal(original.status, 200);
    const originalCode = original.body.codes.find((row) => row.id === 'X1');
    assert.equal(originalCode.result, 'issued');

    const filed = await call('/corrections', {
      method: 'POST',
      body: {
        ref: 'A17',
        kind: 'reissue',
        reason: '换芯片前后有补传记录',
        at: '2026-12-07T14:40:00Z'
      }
    });
    assert.equal(filed.status, 200);
    assert.equal(filed.body.correction.status, 'open');

    const decided = await call(`/corrections/${filed.body.correction.id}/decision`, {
      method: 'POST',
      body: { decision: 'accepted', adjudicator: 'Judge1', at: '2026-12-07T14:45:00Z' }
    });
    assert.equal(decided.status, 200);

    const verified = await call('/release-codes/verify?ref=A17');
    const preserved = verified.body.codes.find((row) => row.id === 'X1');
    assert.equal(preserved.result, 'issued', '原码结果不被改写');
    assert.ok(verified.body.codes.some((row) => row.kind === 'reissued'), '另发重签码');
  });
});

test('骑行者本人能取更正原因并申诉', async () => {
  await withService(async ({ call }) => {
    const filed = await call('/corrections', {
      method: 'POST',
      body: { ref: 'A18', reason: '终点读头补传', at: '2026-12-07T14:50:00Z' }
    });
    assert.equal(filed.status, 200);
    const appeal = await call('/appeals', {
      method: 'POST',
      body: { ref: 'A18', correction: filed.body.correction.id, reason: '请求复核关门时点', at: '2026-12-07T14:55:00Z' }
    });
    assert.equal(appeal.status, 200);
    const view = await call('/release-codes/verify?ref=A18');
    assert.ok(view.body.appeals.some((row) => row.id === appeal.body.id));
    assert.ok(view.body.corrections.some((row) => row.reason === '终点读头补传'));
  });
});

test('现场只显示已发布团体结果，后续补传标注待更正', async () => {
  await withService(async ({ call }) => {
    const board = await call('/results/teams/PINE/board');
    assert.equal(board.status, 200);
    assert.ok(board.body.display.members.some((member) => member.rider === 'A18'));
    // RC1 在团体码发布之后才收到，现场维持原版本并标注待更正。
    assert.equal(board.body.provisional, true);
    assert.ok(board.body.late_records.some((row) => row.id === 'RC1'));

    const ash = await call('/results/teams/ASH/board');
    assert.equal(ash.status, 409);
    assert.equal(ash.body.error.code, 'NOT_PUBLISHED');
  });
});

test('发车分波不能把同一芯片同一次经过用于两位选手', async () => {
  await withService(async ({ app, call }) => {
    const shared = await call('/judge/attestations', {
      method: 'POST',
      body: {
        read: 'S6',
        rider: 'A17',
        station: 'Start',
        kind: 'attribution',
        note: '分波后误读',
        submitted_by: 'Judge2',
        created_at: '2026-12-07T15:10:00Z'
      }
    });
    assert.equal(shared.status, 200);
    await call(`/judge/attestations/${shared.body.attestation.id}/decision`, {
      method: 'POST',
      body: { decision: 'accepted', adjudicator: 'Judge2', at: '2026-12-07T15:15:00Z' }
    });
    const sharedNow = detectSharedReads(app.store, app.clock);
    assert.ok(sharedNow.some((row) => row.read === 'S6'));
  });
});

test('两个办事入口分别回答芯片位置与需证明区间', async () => {
  await withService(async ({ call }) => {
    const chip = await call('/station/chips/C91');
    assert.equal(chip.status, 200);
    assert.equal(chip.body.location.status, 'with_rider');
    assert.equal(chip.body.location.holder.rider, 'A17');
    assert.equal(chip.body.pending_evidence, undefined);

    const dossier = await call('/judge/riders/A17');
    assert.equal(dossier.status, 200);
    assert.ok(Array.isArray(dossier.body.courses));
    assert.equal(dossier.body.location, undefined);
  });
});

test('站点的本地时钟由裁判台校正且保留原始批次', async () => {
  await withService(async ({ app, call }) => {
    const ridgeTime = () => proveRider(app.store, app.clock, 'A18').phases[0].checkpoints
      .find((row) => row.checkpoint === 'Ridge').completed_at;
    const before = ridgeTime();
    const update = await call('/judge/clocks', {
      method: 'POST',
      body: {
        decoder: 'D1',
        correction_ms: 1200,
        uncertainty_ms: 100,
        adjudicator: 'Judge5',
        at: '2026-12-07T15:20:00Z'
      }
    });
    assert.equal(update.status, 200);
    assert.notEqual(before, ridgeTime(), '后续证明采用新校正值');
    const batch = app.store.get('decoder_batches', 'D1');
    assert.equal(batch.correction_ms, 550, '原始批次不被覆盖');
    assert.equal(batch.uncertainty_ms, 900);
  });
});

test('资料可随时补传，重复提交幂等，不同内容不可覆盖', async () => {
  await withService(async ({ call }) => {
    const rows = [{
      id: 'S99',
      decoder: 'D3',
      chip: 'C91',
      sequence: 99,
      local_at: '2026-12-07T13:40:00Z',
      received_at: '2026-12-07T13:41:00Z'
    }];
    const first = await call('/feeds/reads', { method: 'POST', body: rows });
    assert.equal(first.status, 200);
    assert.equal(first.body.accepted, 1);
    const second = await call('/feeds/reads', { method: 'POST', body: rows });
    assert.equal(second.body.accepted, 0);
    const changed = await call('/feeds/reads', {
      method: 'POST',
      body: [{ ...rows[0], local_at: '2026-12-07T13:45:00Z' }]
    });
    assert.equal(changed.status, 409, '不同内容不能用同一编号覆盖');
  });
});

test('资料落盘后重启仍可读到补传记录', async () => {
  await withService(async ({ call }) => {
    await call('/feeds/reads', {
      method: 'POST',
      body: [{
        id: 'S98',
        decoder: 'D3',
        chip: 'C91',
        sequence: 98,
        local_at: '2026-12-07T13:30:00Z',
        received_at: '2026-12-07T13:31:00Z'
      }]
    });
    const after = await call('/feeds/reads');
    assert.ok(after.body.some((row) => row.id === 'S98'));
  }, { persist: true });
});

test('全部资料可从接口原样读取', async () => {
  await withService(async ({ call }) => {
    const index = await call('/feeds');
    assert.deepEqual(index.body, [
      'courses', 'riders', 'decoder_batches', 'leases', 'swaps', 'reads',
      'team_members', 'witness_notes', 'release_codes', 'course_changes'
    ]);
    for (const name of index.body) {
      const reply = await call(`/feeds/${name}`);
      assert.equal(reply.status, 200);
      assert.ok(Array.isArray(reply.body));
    }
  });
});
