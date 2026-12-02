/**
 * SUPABASE REST — low-level helpers (mirrors the proven Qualis pattern).
 * Direct PostgREST calls with the anon key. Our data tables use a simple
 * { id/key, data/value jsonb } shape, so one set of helpers serves them all.
 */
import { getConfig, isConfigured } from '../auth/supabaseClient.js';

function headers() {
  const { supabaseAnonKey } = getConfig();
  return {
    apikey: supabaseAnonKey,
    Authorization: `Bearer ${supabaseAnonKey}`,
    'Content-Type': 'application/json',
    Prefer: 'resolution=merge-duplicates',
  };
}

// 4xx (except 408/429) = permanent (bad request / RLS) — don't blind-retry.
function isPermanentStatus(s) { return s >= 400 && s < 500 && s !== 408 && s !== 429; }

// Sentinel returned when a table doesn't exist yet (404) — callers skip it
// quietly instead of treating it as a sync failure.
export const TABLE_MISSING = Symbol('table_missing');

// Select all rows from a table. Returns an array on success, TABLE_MISSING if
// the table doesn't exist (404), or null on any other failure (so callers never
// overwrite local data with a partial/failed read).
// PostgREST caps each response at 1000 rows, so this pages through the whole
// table in a stable order; if ANY page fails the whole read returns null.
const PAGE_SIZE = 1000;
export async function sbSelect(table) {
  if (!isConfigured()) return null;
  const { supabaseUrl } = getConfig();
  const order = table === 'app_kv' ? 'key.asc' : 'id.asc';
  const all = [];
  try {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const url = `${supabaseUrl}/rest/v1/${table}?select=*&order=${order}&limit=${PAGE_SIZE}&offset=${offset}`;
      const r = await fetch(url, { headers: headers() });
      if (r.status === 404) { console.warn(`[sb] table '${table}' not found (run the schema)`); return TABLE_MISSING; }
      if (!r.ok) { console.error(`[sb] select ${table} failed ${r.status}`); return null; }
      const rows = await r.json();
      if (!Array.isArray(rows)) return null;
      all.push(...rows);
      if (rows.length < PAGE_SIZE) return all;
    }
  } catch (e) { console.error(`[sb] select ${table} error`, e); return null; }
}

// Postgres text/jsonb rejects U+0000 (error 22P05) and unpaired UTF-16
// surrogates. Strip them from every string (and object key) in a deep copy,
// working on JS values so a literal "\u0000" typed in text is left alone.
const BAD_CHARS = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function sanitizeForDb(v) {
  if (typeof v === 'string') return v.replace(BAD_CHARS, '');
  if (Array.isArray(v)) return v.map(sanitizeForDb);
  if (v && typeof v === 'object') {
    if (typeof v.toJSON === 'function') return sanitizeForDb(v.toJSON());
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k.replace(BAD_CHARS, '')] = sanitizeForDb(val);
    return out;
  }
  return v;
}

export async function sbUpsert(table, rows) {
  if (!isConfigured()) return { ok: false, permanent: false, error: 'not configured' };
  if (!rows || !rows.length) return { ok: true };
  const { supabaseUrl } = getConfig();
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/${table}`, {
      method: 'POST',
      headers: { ...headers(), Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(sanitizeForDb(rows)),
    });
    if (!r.ok) {
      const err = await r.text();
      return { ok: false, status: r.status, permanent: isPermanentStatus(r.status), error: err };
    }
    return { ok: true, status: r.status };
  } catch (e) { return { ok: false, permanent: false, error: e.message }; }
}

// Plain INSERT (no merge): for append-only tables like audit_log.
export async function sbInsert(table, rows) {
  if (!isConfigured()) return { ok: false, permanent: false, error: 'not configured' };
  if (!rows || !rows.length) return { ok: true };
  const { supabaseUrl } = getConfig();
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/${table}`, {
      method: 'POST',
      headers: { ...headers(), Prefer: 'return=minimal' },
      body: JSON.stringify(sanitizeForDb(rows)),
    });
    if (!r.ok) {
      const err = await r.text();
      return { ok: false, status: r.status, permanent: isPermanentStatus(r.status), error: err };
    }
    return { ok: true, status: r.status };
  } catch (e) { return { ok: false, permanent: false, error: e.message }; }
}

// Read with a PostgREST query string (e.g. 'select=*&order=at.desc&limit=100').
// Same return contract as sbSelect: rows | TABLE_MISSING | null.
export async function sbQuery(table, query) {
  if (!isConfigured()) return null;
  const { supabaseUrl } = getConfig();
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/${table}?${query}`, { headers: headers() });
    if (r.status === 404) return TABLE_MISSING;
    if (!r.ok) { console.error(`[sb] query ${table} failed ${r.status}`); return null; }
    const rows = await r.json();
    return Array.isArray(rows) ? rows : null;
  } catch (e) { console.error(`[sb] query ${table} error`, e); return null; }
}

export async function sbDelete(table, id, col = 'id') {
  if (!isConfigured()) return { ok: false, permanent: false, error: 'not configured' };
  const { supabaseUrl } = getConfig();
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/${table}?${col}=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: headers(),
    });
    if (!r.ok) {
      const err = await r.text();
      return { ok: false, status: r.status, permanent: isPermanentStatus(r.status), error: err };
    }
    return { ok: true, status: r.status };
  } catch (e) { return { ok: false, permanent: false, error: e.message }; }
}
