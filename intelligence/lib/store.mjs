// État incrémental : dédoublonnage par identifiant stable, dates de première et dernière
// observation, rétention bornée, écriture atomique (fichier temporaire puis renommage).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const RETENTION = { mediaDays: 7, mediaPerCompany: 300, socialDays: 7, filingDays: 400, runs: 168 };
const DAY = 86_400_000;

export const emptyState = () => ({
  version: 1,
  media: {},
  filings: {},
  social: {},
  identities: {},
  volumes: {},
  sourceHealth: {},
  runs: [],
});

export async function loadState(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  const state = JSON.parse(raw);
  if (state?.version !== 1) throw new Error('unsupported state version');
  return { ...emptyState(), ...state };
}

export function mergeRecords(bucket, rows, nowIso) {
  const added = [];
  for (const row of rows) {
    const existing = bucket[row.id];
    if (existing) {
      existing.lastSeen = nowIso;
      existing.companies = [...new Set([...(existing.companies || []), ...(row.companies || [])])];
    } else {
      bucket[row.id] = { ...row, firstSeen: nowIso, lastSeen: nowIso };
      added.push(row.id);
    }
  }
  return added;
}

export function pruneState(state, nowMs) {
  for (const [id, record] of Object.entries(state.media)) {
    const reference = Date.parse(record.seenAt || record.firstSeen);
    if (!(nowMs - reference <= RETENTION.mediaDays * DAY)) delete state.media[id];
  }
  const byCompany = new Map();
  for (const record of Object.values(state.media)) {
    const key = record.companies?.[0] || '';
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(record);
  }
  for (const records of byCompany.values()) {
    records.sort((a, b) => Date.parse(b.seenAt || b.firstSeen) - Date.parse(a.seenAt || a.firstSeen));
    for (const record of records.slice(RETENTION.mediaPerCompany)) delete state.media[record.id];
  }
  for (const [id, record] of Object.entries(state.social || {})) {
    const reference = Date.parse(record.createdAt || record.firstSeen);
    if (!(nowMs - reference <= RETENTION.socialDays * DAY)) delete state.social[id];
  }
  for (const [id, record] of Object.entries(state.filings)) {
    const reference = Date.parse(record.filingDate + 'T00:00:00Z');
    if (!(nowMs - reference <= RETENTION.filingDays * DAY)) delete state.filings[id];
  }
  state.runs = state.runs.slice(-RETENTION.runs);
  return state;
}

export async function writeAtomic(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid;
  await writeFile(temporary, typeof content === 'string' ? content : JSON.stringify(content, null, 1));
  await rename(temporary, file);
}
