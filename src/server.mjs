// 多站共用的资料服务。所有变更都是追加记录，原始编号不被覆盖。
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { Store, SOURCE_TABLES } from './store.mjs';
import { seedStore } from './seed.mjs';
import { DomainError, badRequest, notFound, unprocessable } from './errors.mjs';
import { ClockModel } from './attribution.mjs';
import { ChipLedger } from './chips.mjs';
import {
  proveRider, detectSharedReads, courseOf
} from './segments.mjs';
import {
  evaluateTeam, publishTeam, personalRelease, teamSnapshot
} from './teams.mjs';
import {
  fileCorrection, decideCorrection, fileAppeal, verifyRelease, publicTeamBoard, correctionsFor, publicCorrection
} from './results.mjs';
import { publishedView, snapshotOf, issuedCodes } from './publication.mjs';
import { chipDesk, riderDossier, rawIntervalReport } from './desks.mjs';
import { parseTime } from './time.mjs';

const sampleDir = new URL('../samples/', import.meta.url);

export async function createApp({ dataFile = null, seed = true, seedDir = sampleDir } = {}) {
  const store = await Store.open(dataFile);
  if (seed && store.count('courses') === 0) {
    await seedStore(store, seedDir);
  }
  const clock = new ClockModel(store);
  const ledger = new ChipLedger(store);

  const app = { store, clock, ledger };
  return app;
}

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  response.end(text);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw badRequest('BODY_TOO_LARGE', '请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('INVALID_JSON', '请求体不是合法 JSON');
  }
}

function requireString(body, field) {
  if (typeof body[field] !== 'string' || body[field].length === 0) {
    throw badRequest('MISSING_FIELD', `缺少字段 ${field}`);
  }
  return body[field];
}

// 路由表：路径先按静态段匹配，再把参数交给处理函数。
function routeTable(app) {
  const { store, clock, ledger } = app;
  return [
    ['GET', ['health'], async () => ({
      status: 'ok',
      revision: store.revision,
      tables: SOURCE_TABLES.reduce((acc, name) => {
        acc[name] = store.count(name);
        return acc;
      }, {})
    })],

    ['GET', ['feeds'], async () => SOURCE_TABLES],
    ['GET', ['feeds', ':table'], async ({ params }) => {
      if (!SOURCE_TABLES.includes(params.table)) throw notFound('UNKNOWN_TABLE', `未登记的资料：${params.table}`);
      return store.publicRows(params.table);
    }],
    // 补传：站点可随时上传记录，同一不重复提交幂等；裁判台改校正值后清空时钟缓存。
    ['POST', ['feeds', ':table'], async ({ params, body, headers }) => {
      if (!SOURCE_TABLES.includes(params.table)) throw notFound('UNKNOWN_TABLE', `未登记的资料：${params.table}`);
      const rows = Array.isArray(body) ? body : body.rows;
      if (!Array.isArray(rows)) throw badRequest('INVALID_ROWS', '请提交记录数组或 { rows: [...] }');
      const source = headers['x-station'] ?? body.source ?? 'station';
      const results = [];
      for (const row of rows) {
        results.push(await store.put(params.table, row, { source, actor: source }));
      }
      clock.invalidate();
      return { table: params.table, accepted: results.filter((row) => !row.duplicate).length, results };
    }],

    // ---- 发放站：芯片交割与位置 ----
    ['POST', ['station', 'leases'], async ({ body, headers }) => {
      const result = await ledger.lease({
        chip: requireString(body, 'chip'),
        rider: requireString(body, 'rider'),
        from: body.from ?? new Date().toISOString(),
        id: body.id
      }, headers['x-station'] ?? body.station ?? null);
      return { lease: result.row, revision: result.revision };
    }],
    ['POST', ['station', 'swaps'], async ({ body, headers }) => {
      const result = await ledger.swap({
        id: body.id,
        station: requireString(body, 'station'),
        rider: requireString(body, 'rider'),
        old_chip: requireString(body, 'old_chip'),
        new_chip: requireString(body, 'new_chip'),
        effective_at: requireString(body, 'effective_at')
      }, body.actor ?? headers['x-station'] ?? null);
      return { swap: result.row, revision: result.revision };
    }],
    ['POST', ['station', 'returns'], async ({ body, headers }) => {
      const chip = body.chip ? requireString(body, 'chip') : null;
      const lease = body.lease ?? null;
      if (!chip && !lease) throw badRequest('MISSING_FIELD', '需提供 chip 或 lease');
      const at = body.at ?? new Date().toISOString();
      const station = body.station ?? headers['x-station'] ?? null;
      const result = await ledger.returnChip({ chip, lease, at, station }, station);
      if (!result.duplicate) {
        await store.put('returns', {
          id: `RT-${result.lease}`,
          lease: result.lease,
          chip: result.chip,
          station,
          at,
          confirmed_by: body.actor ?? station
        }, { source: station ?? 'station', actor: body.actor ?? station });
      }
      return result;
    }],
    ['GET', ['station', 'chips', ':chip'], async ({ params, query }) => chipDesk(store, clock, params.chip, {
      now: query.now ?? null
    })],

    // ---- 裁判台：分段证明、原始记录、团队 ----
    ['GET', ['judge', 'riders', ':rider'], async ({ params }) => riderDossier(store, clock, params.rider)],
    ['GET', ['judge', 'riders', ':rider', 'raw'], async ({ params }) => rawIntervalReport(store, clock, params.rider)],
    ['GET', ['judge', 'teams', ':team'], async ({ params }) => evaluateTeam(store, clock, params.team)],
    ['GET', ['judge', 'shared-reads'], async () => ({ shared: detectSharedReads(store, clock) })],
    ['GET', ['judge', 'courses', ':course'], async ({ params }) => courseOf(store, params.course)],

    // 补证：交割方或裁判对某条过点记录的归属说明。裁判未裁定前不进入成绩。
    ['POST', ['judge', 'attestations'], async ({ body }) => {
      const id = body.id ?? `AT-${body.read}-${Date.now()}`;
      const row = {
        id,
        kind: body.kind ?? 'attribution',
        read: body.read ?? null,
        station: body.station ?? null,
        rider: body.rider ?? null,
        at: body.at ?? null,
        note: body.note ?? null,
        submitted_by: body.submitted_by ?? null,
        created_at: body.created_at ?? new Date().toISOString(),
        decision: null,
        adjudicator: null,
        decided_at: null
      };
      if (row.read && !store.get('reads', row.read)) {
        throw notFound('UNKNOWN_READ', `未登记的过点记录：${row.read}`);
      }
      const result = await store.put('attestations', row, { source: 'station', actor: row.submitted_by });
      return { attestation: result.row, revision: result.revision };
    }],
    ['POST', ['judge', 'attestations', ':id', 'decision'], async ({ params, body }) => {
      const attestation = store.get('attestations', params.id);
      if (!attestation) throw notFound('UNKNOWN_ATTESTATION', `未登记的补证：${params.id}`);
      if (attestation.decision !== null) return { duplicate: true, attestation };
      const decision = requireString(body, 'decision');
      if (!['accepted', 'rejected'].includes(decision)) throw unprocessable('INVALID_DECISION', '裁定只能是 accepted 或 rejected');
      const adjudicator = requireString(body, 'adjudicator');
      const decided_at = body.at ?? new Date().toISOString();
      const result = await store.replace('attestations', params.id, {
        ...publicAttestation(attestation),
        decision,
        adjudicator,
        decided_at
      }, { source: 'judge-desk', actor: adjudicator });
      return { attestation: result.row, revision: result.revision };
    }],

    // 时钟校正：裁判台更新，追加记录，原始批次不变。
    ['POST', ['judge', 'clocks'], async ({ body }) => {
      const decoder = requireString(body, 'decoder');
      const batch = store.get('decoder_batches', decoder);
      if (!batch) throw notFound('UNKNOWN_BATCH', `未登记的采集器批次：${decoder}`);
      if (!Number.isFinite(Number(body.correction_ms)) || !Number.isFinite(Number(body.uncertainty_ms))) {
        throw badRequest('INVALID_CORRECTION', 'correction_ms 与 uncertainty_ms 必须是数字');
      }
      const adjudicator = requireString(body, 'adjudicator');
      const decided_at = body.at ?? new Date().toISOString();
      const row = {
        id: body.id ?? `CU-${decoder}-${parseTime(decided_at)}`,
        decoder,
        correction_ms: Number(body.correction_ms),
        uncertainty_ms: Number(body.uncertainty_ms),
        adjudicator,
        decided_at
      };
      const result = await store.put('batch_updates', row, { source: 'judge-desk', actor: adjudicator });
      clock.invalidate();
      return { update: result.row, revision: result.revision };
    }],

    // 志愿者见证：先提交，裁判接收后才进入成绩。
    ['POST', ['station', 'witness-notes'], async ({ body, headers }) => {
      const station = requireString(body, 'station');
      const row = {
        id: body.id ?? `W-${body.rider}-${Date.now()}`,
        station,
        rider: requireString(body, 'rider'),
        note_at: requireString(body, 'note_at'),
        adjudicator: null
      };
      if (!store.get('riders', row.rider)) throw notFound('UNKNOWN_RIDER', `未登记的骑手：${row.rider}`);
      const result = await store.put('witness_notes', row, { source: station, actor: headers['x-station'] ?? station });
      return { witness_note: result.row, revision: result.revision };
    }],
    ['POST', ['judge', 'witness-notes', ':id', 'review'], async ({ params, body }) => {
      const note = store.get('witness_notes', params.id);
      if (!note) throw notFound('UNKNOWN_WITNESS', `未登记的见证：${params.id}`);
      const decision = requireString(body, 'decision');
      if (!['accepted', 'rejected'].includes(decision)) throw unprocessable('INVALID_DECISION', '裁定只能是 accepted 或 rejected');
      const adjudicator = requireString(body, 'adjudicator');
      const decided_at = body.at ?? new Date().toISOString();
      const row = { id: `WR-${params.id}-${parseTime(decided_at)}`, note: params.id, decision, adjudicator, decided_at };
      const result = await store.put('witness_reviews', row, { source: 'judge-desk', actor: adjudicator });
      if (decision === 'accepted') {
        await store.replace('witness_notes', params.id, { ...note, adjudicator }, { source: 'judge-desk', actor: adjudicator })
          .catch(() => null);
      }
      return { review: result.row, revision: result.revision };
    }],

    // ---- 团体完赛 ----
    ['POST', ['results', 'teams', ':team', 'publish'], async ({ params, body }) => publishTeam(store, clock, params.team, {
      actor: body.actor ?? null,
      at: body.at ?? new Date().toISOString()
    })],
    ['GET', ['results', 'teams', ':team'], async ({ params }) => evaluateTeam(store, clock, params.team)],
    ['GET', ['results', 'teams', ':team', 'board'], async ({ params }) => publicTeamBoard(store, clock, params.team)],
    // 已发布结果的只读快照与后续补传。用于核对“哪些资料晚于发布到达”。
    ['GET', ['results', 'teams', ':team', 'published'], async ({ params }) => publishedView(store, clock, params.team, {
      render: (code) => teamSnapshot(store, evaluateTeam(store, clock, code.ref), code.published_at)
    })],
    ['GET', ['results', 'riders', ':rider'], async ({ params }) => personalRelease(store, clock, params.rider)],
    ['GET', ['results', 'teams', ':team', 'snapshots'], async ({ params }) => issuedCodes(store, params.team)
      .map((code) => ({ code: code.id, kind: code.kind, published_at: code.published_at, snapshot: snapshotOf(store, code.id) }))],

    // ---- 更正、申诉与核验 ----
    ['POST', ['corrections'], async ({ body }) => fileCorrection(store, {
      ref: requireString(body, 'ref'),
      kind: body.kind ?? 'reissue',
      subject: body.subject ?? null,
      reason: requireString(body, 'reason'),
      actor: body.actor ?? null,
      at: body.at ?? new Date().toISOString()
    })],
    ['GET', ['corrections'], async ({ query }) => {
      const rows = query.ref ? correctionsFor(store, query.ref) : store.rows('corrections');
      return rows.map(publicCorrection);
    }],
    ['POST', ['corrections', ':id', 'decision'], async ({ params, body }) => decideCorrection(store, clock, params.id, {
      decision: requireString(body, 'decision'),
      adjudicator: requireString(body, 'adjudicator'),
      note: body.note ?? null,
      at: body.at ?? new Date().toISOString()
    })],
    ['POST', ['appeals'], async ({ body }) => fileAppeal(store, {
      ref: requireString(body, 'ref'),
      correction: body.correction ?? null,
      reason: requireString(body, 'reason'),
      at: body.at ?? new Date().toISOString()
    })],
    ['GET', ['release-codes', 'verify'], async ({ query }) => verifyRelease(store, clock, {
      code: query.code ?? null,
      ref: query.ref ?? null
    })]
  ];
}

function publicAttestation(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_')) continue;
    out[key] = value;
  }
  return out;
}

function matchRoute(routes, method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const [routeMethod, pattern, handler] of routes) {
    if (routeMethod !== method) continue;
    if (pattern.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < pattern.length; i += 1) {
      const token = pattern[i];
      if (token.startsWith(':')) params[token.slice(1)] = decodeURIComponent(parts[i]);
      else if (token !== parts[i]) { ok = false; break; }
    }
    if (ok) return { handler, params };
  }
  return null;
}

export function makeServer(app) {
  const routes = routeTable(app);
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const match = matchRoute(routes, request.method, url.pathname);
      if (!match) {
        json(response, 404, { error: { code: 'NOT_FOUND', message: '未登记的服务路径' } });
        return;
      }
      const body = request.method === 'GET' || request.method === 'HEAD' ? {} : await readBody(request);
      const query = Object.fromEntries(url.searchParams.entries());
      const result = await match.handler({ params: match.params, query, body, headers: request.headers });
      if (response.writableEnded) return;
      json(response, 200, result);
    } catch (error) {
      if (error instanceof DomainError) {
        json(response, error.status, {
          error: { code: error.code, message: error.message, details: error.details ?? undefined }
        });
        return;
      }
      console.error(error);
      json(response, 500, { error: { code: 'INTERNAL', message: '服务内部错误' } });
    }
  });
}

export async function startServer({ port = Number(process.env.PORT ?? 8040), dataFile = null } = {}) {
  const app = await createApp({ dataFile });
  const server = makeServer(app);
  await new Promise((resolvePromise) => server.listen(port, '127.0.0.1', resolvePromise));
  return { server, app, url: `http://127.0.0.1:${server.address().port}` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 默认把补传与裁决写进 var/，重启后多个站点仍看到同一份状态；
  // DATA_FILE=memory 可改为纯内存演练。
  const configured = process.env.DATA_FILE ?? 'var/service-state.json';
  const dataFile = configured === 'memory' ? null : configured;
  const { url } = await startServer({ dataFile });
  console.log(`演练资料服务已启动 ${url}${dataFile ? `（状态文件 ${dataFile}）` : ''}`);
}
