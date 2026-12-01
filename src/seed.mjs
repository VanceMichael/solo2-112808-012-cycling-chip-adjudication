// 从演练资料目录装载全部原始记录。空值按 JSON null 保留。
import { readFile } from 'node:fs/promises';

export async function loadSeed(dir) {
  const index = JSON.parse(await readFile(new URL('index.json', dir), 'utf8'));
  const tables = {};
  for (const name of index) {
    tables[name] = JSON.parse(await readFile(new URL(`${name}.json`, dir), 'utf8'));
  }
  return tables;
}

export async function seedStore(store, dir, { source = 'seed' } = {}) {
  const tables = await loadSeed(dir);
  for (const [name, rows] of Object.entries(tables)) {
    for (const row of rows) {
      await store.put(name, row, { source, actor: 'samples' });
    }
  }
  return tables;
}
