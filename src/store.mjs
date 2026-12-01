// 资料存取：每个站点都能补传，服务端把每次写入追加为一条带修订号的记录。
// 落盘用 JSON 快照的原子替换，进程内保留内存镜像以便查询。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { parseTime } from './time.mjs';
import { badRequest, conflict, notFound } from './errors.mjs';

// 前九张表来自演练资料；后面的表只在本服务内追加，用于补证、裁决和更正留痕。
export const SOURCE_TABLES = [
  'courses', 'riders', 'decoder_batches', 'leases', 'swaps', 'reads',
  'team_members', 'witness_notes', 'release_codes', 'course_changes'
];

export const TABLES = {
  courses: { key: 'id', natural: ['checkpoint_order', 'team_rule'] },
  riders: { key: 'id', natural: ['team', 'course', 'wave'] },
  decoder_batches: { key: 'id', natural: ['station', 'correction_ms', 'uncertainty_ms', 'cutoff'] },
  leases: { key: 'id', natural: ['chip', 'rider', 'from', 'returned_at'] },
  swaps: { key: 'id', natural: ['station', 'rider', 'old_chip', 'new_chip', 'effective_at'] },
  reads: { key: 'id', natural: ['decoder', 'chip', 'sequence', 'local_at', 'received_at'] },
  team_members: { key: 'id', natural: ['team', 'rider', 'required'] },
  witness_notes: { key: 'id', natural: ['station', 'rider', 'note_at', 'adjudicator'] },
  release_codes: { key: 'id', natural: ['ref', 'kind', 'published_at'] },
  course_changes: { key: 'id', natural: ['rider', 'origin_station', 'old_course', 'new_course', 'effective_at', 'received_at'] },

  // 裁判台更新采集器校正值时追加，不覆盖原始批次。
  batch_updates: { key: 'id', natural: ['decoder', 'correction_ms', 'uncertainty_ms', 'adjudicator', 'decided_at'] },
  // 补证：换芯片方或裁判对某条过点记录的归属说明；裁判对到点的旁证也在这里。
  attestations: {
    key: 'id',
    natural: ['kind', 'read', 'station', 'rider', 'at', 'note', 'submitted_by', 'created_at', 'decision', 'adjudicator', 'decided_at']
  },
  // 旁证裁定：志愿者提交的见证必须由裁判接收或退回。
  witness_reviews: { key: 'id', natural: ['note', 'decision', 'adjudicator', 'decided_at'] },
  // 回收点确认，用于回答“芯片在哪个回收点”。
  returns: { key: 'id', natural: ['lease', 'chip', 'station', 'at', 'confirmed_by'] },
  // 更正记录：保留原码，给裁判重签和骑行者申诉留出窗口。
  corrections: { key: 'id', natural: ['ref', 'kind', 'subject', 'reason', 'status', 'created_at', 'adjudicator', 'decided_at', 'note'] },
  appeals: { key: 'id', natural: ['ref', 'correction', 'reason', 'created_at', 'status'] },
  // 结果快照：发布时锁定当时可见的结果。后续事实只能追加更正，不能回写快照。
  result_snapshots: { key: 'id', natural: ['ref', 'kind', 'code', 'payload', 'created_at'] }
};

const TIME_FIELDS = new Set([
  'from', 'returned_at', 'effective_at', 'received_at', 'local_at', 'cutoff',
  'note_at', 'published_at', 'old_effective_at', 'at', 'created_at', 'decided_at'
]);

function normalizeRow(table, row, revision) {
  const spec = TABLES[table];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw badRequest('INVALID_ROW', `${table} 的记录必须是对象`);
  }
  const stored = { ...row };
  if (typeof stored[spec.key] !== 'string' || stored[spec.key].length === 0) {
    throw badRequest('INVALID_KEY', `${table} 的记录缺少字符串主键 ${spec.key}`);
  }
  for (const field of spec.natural) {
    if (!(field in stored)) stored[field] = null;
  }
  for (const field of TIME_FIELDS) {
    if (!(field in stored)) continue;
    stored[`_ms_${field}`] = stored[field] === null ? null : parseTime(stored[field], `${table}.${field}`);
  }
  stored._rev = revision;
  return stored;
}

function publicRow(row) {
  const clean = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_')) continue;
    clean[key] = value;
  }
  return clean;
}

export class Store {
  constructor(file) {
    this.file = file ? resolve(file) : null;
    this.tables = Object.fromEntries(Object.keys(TABLES).map((name) => [name, new Map()]));
    this.revision = 0;
    this.audit = [];
  }

  static async open(file) {
    const store = new Store(file);
    if (file) await store.load();
    return store;
  }

  async load() {
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        await this.persist();
        return;
      }
      throw error;
    }
    const snapshot = JSON.parse(raw);
    this.revision = snapshot.revision ?? 0;
    for (const [name, rows] of Object.entries(snapshot.tables ?? {})) {
      if (!this.tables[name]) continue;
      for (const row of rows) this.tables[name].set(row[TABLES[name].key], row);
    }
    this.audit = snapshot.audit ?? [];
  }

  async persist() {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    const snapshot = {
      revision: this.revision,
      saved_at: new Date().toISOString(),
      tables: Object.fromEntries(
        Object.entries(this.tables).map(([name, map]) => [name, [...map.values()]])
      ),
      audit: this.audit
    };
    const temp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    await rename(temp, this.file);
  }

  rows(table) {
    if (!this.tables[table]) throw notFound('UNKNOWN_TABLE', `未登记的资料：${table}`);
    return [...this.tables[table].values()];
  }

  publicRows(table) {
    return this.rows(table).map(publicRow);
  }

  get(table, key) {
    return this.tables[table]?.get(key) ?? null;
  }

  // 写入一条原始记录。同一主键的重复提交只有在内容完全一致时才视为幂等；
  // 若要更正，必须显式走更正接口并给出去向，避免覆盖历史。
  async put(table, row, { source = 'station', actor = null, allowReplace = false } = {}) {
    if (!TABLES[table]) throw notFound('UNKNOWN_TABLE', `未登记的资料：${table}`);
    const key = row[TABLES[table].key];
    const existing = this.tables[table].get(key);
    if (existing) {
      const fields = TABLES[table].natural;
      const same = fields.every((field) => (existing[field] ?? null) === (row[field] ?? null));
      if (same) return { row: publicRow(existing), revision: existing._rev, duplicate: true };
      if (!allowReplace) {
        throw conflict('IMMUTABLE_RECORD', `${table} ${key} 已登记且内容不同，需通过更正接口提交`, {
          existing_revision: existing._rev
        });
      }
    }
    this.revision += 1;
    const stored = normalizeRow(table, row, this.revision);
    this.tables[table].set(key, stored);
    this.audit.push({
      revision: this.revision,
      at: new Date().toISOString(),
      action: existing ? 'replace' : 'create',
      table,
      key,
      source,
      actor
    });
    await this.persist();
    return { row: publicRow(stored), revision: this.revision, duplicate: false };
  }

  async replace(table, key, row, meta) {
    const existing = this.get(table, key);
    if (!existing) throw notFound('UNKNOWN_RECORD', `${table} ${key} 不存在`);
    return this.put(table, { ...row, [TABLES[table].key]: key }, { ...meta, allowReplace: true });
  }

  async appendAudit(entry) {
    this.revision += 1;
    this.audit.push({ revision: this.revision, at: new Date().toISOString(), ...entry });
    await this.persist();
    return this.revision;
  }

  count(table) {
    return this.tables[table]?.size ?? 0;
  }
}
