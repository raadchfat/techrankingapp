/**
 * Shared ServiceTitan API helper.
 * Handles OAuth token caching and Reporting API calls.
 *
 * Env vars required (set in Netlify → Site settings → Environment variables):
 *   ST_CLIENT_ID
 *   ST_CLIENT_SECRET
 *   ST_APP_KEY
 *   ST_TENANT_ID
 */

const AUTH_URL = 'https://auth.servicetitan.io/connect/token';
const API_BASE = 'https://api.servicetitan.io';

// Module-scope token cache. Netlify keeps warm containers alive between
// invocations, so this avoids re-authenticating on every poll.
// One cache per credential set: the board's own app (reports) and, optionally,
// the ST-auditor app (ST_SETTINGS_*) used for the technician list.
const tokenCache = {};

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable: ${name}`);
  return v;
}

// Technician/business-unit reads use ST_SETTINGS_* when set, else the board's own app.
function creds(kind) {
  if (kind === 'settings' && process.env.ST_SETTINGS_CLIENT_ID) {
    return {
      id: env('ST_SETTINGS_CLIENT_ID'),
      secret: env('ST_SETTINGS_CLIENT_SECRET'),
      appKey: env('ST_SETTINGS_APP_KEY'),
    };
  }
  return { id: env('ST_CLIENT_ID'), secret: env('ST_CLIENT_SECRET'), appKey: env('ST_APP_KEY') };
}

async function getToken(kind = 'report') {
  const c = creds(kind);
  const cache = tokenCache[c.id] || (tokenCache[c.id] = { token: null, expiry: 0 });
  const now = Date.now();
  // Refresh 60s before actual expiry to avoid edge-of-life failures.
  if (cache.token && now < cache.expiry - 60000) return cache.token;

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: c.id,
    client_secret: c.secret,
  });

  const res = await fetch(AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Auth failed (${res.status}): ${text.slice(0, 300)}`);
  }

  const json = await res.json();
  cache.token = json.access_token;
  cache.expiry = now + (json.expires_in || 900) * 1000;
  return cache.token;
}

function headers(token, kind = 'report') {
  return {
    Authorization: `Bearer ${token}`,
    'ST-App-Key': creds(kind).appKey,
    'Content-Type': 'application/json',
  };
}

function reportBase() {
  return `${API_BASE}/reporting/v2/tenant/${env('ST_TENANT_ID')}`;
}

/**
 * Fetch the report's own definition: its fields and the parameters it requires.
 * This is what lets us stop guessing at parameter names.
 */
async function getReportMeta(category, reportId) {
  const token = await getToken();
  const url = `${reportBase()}/report-category/${category}/reports/${reportId}`;
  const res = await fetch(url, { headers: headers(token) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Report meta failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return res.json();
}

/**
 * Fetch report data. `parameters` is an array of { name, value }.
 * Returns { fields, rows } where rows are plain objects keyed by field name.
 */
async function getReportData(category, reportId, parameters, pageSize = 500) {
  const token = await getToken();
  const url = `${reportBase()}/report-category/${category}/reports/${reportId}/data?page=1&pageSize=${pageSize}&includeTotal=true`;

  const res = await fetch(url, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ parameters }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Report data failed (${res.status}): ${text.slice(0, 600)}`);
  }

  const json = await res.json();
  return { raw: json, fields: json.fields || [], rows: toObjects(json) };
}

/**
 * ServiceTitan returns data as an array of arrays aligned to `fields`.
 * Defensive: if it ever returns objects instead, pass them through.
 */
function toObjects(json) {
  const fields = json.fields || [];
  const data = json.data || [];
  if (!data.length) return [];
  if (!Array.isArray(data[0])) return data;

  const names = fields.map((f) => f.name || f.label);
  return data.map((row) => {
    const obj = {};
    names.forEach((n, i) => {
      obj[n] = row[i];
    });
    return obj;
  });
}

/** Every row of a Settings API list (active and inactive). */
async function settingsAll(resource, label) {
  const token = await getToken('settings');
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const url = `${API_BASE}/settings/v2/tenant/${env('ST_TENANT_ID')}/${resource}?active=Any&pageSize=200&page=${page}`;
    const res = await fetch(url, { headers: headers(token, 'settings') });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${label} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const json = await res.json();
    out.push(...(json.data || []));
    if (!json.hasMore) break;
  }
  return out;
}

/**
 * Every technician in ServiceTitan as
 * [{ id, name, active, businessUnit, positions }].
 * Needs these read scopes on this app (developer.servicetitan.io → My Apps):
 * Settings → Technicians and Settings → Business Units.
 */
async function getTechnicians() {
  const [techs, units] = await Promise.all([
    settingsAll('technicians', 'Technicians'),
    settingsAll('business-units', 'Business units'),
  ]);
  const unitName = new Map(units.map((u) => [u.id, String(u.name || '').trim()]));
  return techs.map((t) => ({
    id: t.id,
    name: String(t.name || '').trim().replace(/\s+/g, ' '),
    active: !!t.active,
    businessUnit: unitName.get(t.businessUnitId) || '',
    positions: Array.isArray(t.positions) ? t.positions.map(String) : [],
  }));
}


/**
 * Every row of any paged ServiceTitan list, e.g. apiAll('jpm/v2/tenant/{t}/appointments', {...}).
 * `{t}` is replaced by the tenant id. Uses the settings credentials (ST_SETTINGS_* when set,
 * else the board app), so the app needs read scopes for whatever `path` reads.
 */
async function apiAll(path, params = {}, kind = 'settings', maxPages = 20) {
  const token = await getToken(kind);
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const q = new URLSearchParams({ ...params, page: String(page), pageSize: '200' });
    const url = `${API_BASE}/${path.replace('{t}', env('ST_TENANT_ID'))}?${q}`;
    const res = await fetch(url, { headers: headers(token, kind) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${path.split('/{t}/')[1] || path} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const json = await res.json();
    out.push(...(json.data || []));
    if (!json.hasMore) break;
  }
  return out;
}

module.exports = { getToken, getReportMeta, getReportData, getTechnicians, apiAll, env };
