/**
 * netlify/functions/schedule.mjs
 *
 * Today's (or tomorrow's) technician schedule from ServiceTitan, for the shop TV
 * "Today's schedule" slide (od-slides.netlify.app) and any browser.
 *
 *   GET /api/schedule                  -> today, America/Chicago
 *   GET /api/schedule?day=tomorrow     -> tomorrow
 *   GET /api/schedule?date=2026-12-14  -> a given day
 *
 * This URL is public, like /api/config. It returns ONLY: tech name, board, photo,
 * and per appointment the arrival window, job type, business unit and status.
 * Never customer names, addresses, phone numbers, job summaries or notes:
 * every field below is copied by name, nothing is passed through.
 *
 * ServiceTitan reads (settings credentials in _st.js; the app needs read scopes for
 * JPM Appointments, Jobs, Job Types, Dispatch Appointment Assignments and
 * Non-Job Appointments, plus Settings Business Units).
 * Roster (who shows, board, photo) comes from this site's own /api/config,
 * so the schedule lists the same people as the TV board.
 */

import { getStore } from "@netlify/blobs";
import st from "./_st.js";

export const config = { path: "/api/schedule" };

const TZ = "America/Chicago";
const TTL_MS = 60 * 1000;                 // ServiceTitan is asked at most once a minute per day
const LOOKUP_TTL_MS = 6 * 60 * 60 * 1000; // job types and business units change rarely
const SKIP_STATUS = { Canceled: 1 };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*"
    }
  });

const norm = (n) => String(n || "").trim().replace(/\s+/g, " ").toLowerCase();

/* ---------- time helpers (America/Chicago) ---------- */
function ctParts(d) {
  const p = {};
  new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return p;
}
function ctDate(d) { const p = ctParts(d); return `${p.year}-${p.month}-${p.day}`; }
/* UTC instant of local midnight on a YYYY-MM-DD in Chicago */
function ctMidnightUtc(ymd) {
  const guess = new Date(`${ymd}T06:00:00Z`);           // CST midnight; fix for CDT below
  const p = ctParts(guess);
  const shownMin = Number(p.hour) * 60 + Number(p.minute);
  return new Date(guess.getTime() - shownMin * 60000 + (p.day !== ymd.slice(8) ? 24 * 60 * 60000 : 0));
}
function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function clock(iso) {
  if (!iso) return "";
  const p = ctParts(new Date(iso));
  let h = Number(p.hour); const m = p.minute;
  const ap = h < 12 ? "am" : "pm";
  h = h % 12 || 12;
  return m === "00" ? `${h}${ap}` : `${h}:${m}${ap}`;
}
function dayLabel(ymd) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" })
    .format(new Date(`${ymd}T12:00:00Z`));
}

/* ---------- lookups (cached in Blobs) ---------- */
async function lookups(store) {
  let c = null;
  try { c = await store.get("lookups", { type: "json" }); } catch { /* none */ }
  if (c && Date.now() - c.at < LOOKUP_TTL_MS) return c;
  const [types, units] = await Promise.all([
    st.apiAll("jpm/v2/tenant/{t}/job-types", { active: "Any" }),
    st.apiAll("settings/v2/tenant/{t}/business-units", { active: "Any" })
  ]);
  c = {
    at: Date.now(),
    types: Object.fromEntries(types.map((x) => [x.id, String(x.name || "").trim()])),
    units: Object.fromEntries(units.map((x) => [x.id, String(x.name || "").trim()]))
  };
  try { await store.setJSON("lookups", c); } catch { /* cache is optional */ }
  return c;
}

async function roster(origin) {
  try {
    const r = await fetch(`${origin}/api/config`, { headers: { accept: "application/json" } });
    if (!r.ok) return [];
    const d = await r.json();
    return Array.isArray(d.techs) ? d.techs : [];
  } catch { return []; }
}

function batches(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

/* ---------- build ---------- */
export async function buildSchedule(ymd, { origin, store }) {
  const from = ctMidnightUtc(ymd).toISOString();
  const to = ctMidnightUtc(addDays(ymd, 1)).toISOString();

  const [appts, nonJob, lk, techs, stTechs] = await Promise.all([
    st.apiAll("jpm/v2/tenant/{t}/appointments", { startsOnOrAfter: from, startsBefore: to }),
    st.apiAll("dispatch/v2/tenant/{t}/non-job-appointments", { startsOnOrAfter: from, startsBefore: to, active: "True" }).catch(() => []),
    lookups(store),
    origin ? roster(origin) : Promise.resolve([]),
    st.getTechnicians().catch(() => [])
  ]);

  const live = appts.filter((a) => !SKIP_STATUS[a.status]);
  const ids = live.map((a) => a.id);
  const jobIds = [...new Set(live.map((a) => a.jobId))];

  const [assign, jobs] = await Promise.all([
    Promise.all(batches(ids, 50).map((b) => st.apiAll("dispatch/v2/tenant/{t}/appointment-assignments", { appointmentIds: b.join(",") }))).then((x) => x.flat()),
    Promise.all(batches(jobIds, 50).map((b) => st.apiAll("jpm/v2/tenant/{t}/jobs", { ids: b.join(",") }))).then((x) => x.flat())
  ]);
  const jobById = Object.fromEntries(jobs.map((j) => [j.id, j]));

  /* roster: name -> { board, photo, visible } */
  const byName = {};
  techs.forEach((t) => { byName[norm(t.name)] = t; });

  const people = {};   // key -> person
  function person(name, techId) {
    const key = techId ? `id:${techId}` : `n:${norm(name)}`;
    if (!people[key]) {
      const r = byName[norm(name)] || {};
      people[key] = {
        name: String(name || "").trim(),
        board: r.board || "other",
        photo: r.photo || "",
        onBoard: r.name ? !r.hidden : false,
        stops: []
      };
    }
    return people[key];
  }

  function stopFor(a, status) {
    const j = jobById[a.jobId] || {};
    const s = a.arrivalWindowStart || a.start;
    const e = a.arrivalWindowEnd || a.end;
    return {
      start: s,
      window: e && e !== s ? `${clock(s)}–${clock(e)}` : clock(s),
      jobType: lk.types[j.jobTypeId] || "Job",
      unit: lk.units[j.businessUnitId] || "",
      status: status || a.status || "Scheduled"
    };
  }

  const assignedAppt = {};
  assign.filter((x) => x.active !== false).forEach((x) => {
    const a = live.find((y) => y.id === x.appointmentId);
    if (!a) return;
    assignedAppt[a.id] = true;
    /* assignment status is per tech (Dispatched / Working / Done); appointment status covers Hold */
    const status = a.status === "Hold" ? "Hold" : (x.status || a.status);
    person(x.technicianName, x.technicianId).stops.push(stopFor(a, status));
  });

  const unassigned = live.filter((a) => !assignedAppt[a.id]).map((a) => stopFor(a));

  /* non-job events (meetings, time off): shown only as "Not available", never their name or notes */
  const techNameById = {};
  stTechs.forEach((t) => { techNameById[t.id] = t.name; });
  Object.keys(people).forEach((k) => { if (k.startsWith("id:")) techNameById[k.slice(3)] = people[k].name; });
  nonJob.forEach((n) => {
    const s = n.start;
    if (!s || s < from || s >= to || n.showOnTechnicianSchedule === false) return;
    const name = techNameById[n.technicianId];
    const p = name ? person(name, n.technicianId) : null;
    if (!p) return;
    const mins = typeof n.duration === "string" ? durMin(n.duration) : 0;
    const e = mins ? new Date(new Date(s).getTime() + mins * 60000).toISOString() : null;
    p.stops.push({
      start: s,
      window: n.allDay ? "All day" : (e ? `${clock(s)}–${clock(e)}` : clock(s)),
      jobType: "Not available",
      unit: "",
      status: "Blocked"
    });
  });

  /* techs on the TV board with nothing scheduled still get a row */
  techs.filter((t) => !t.hidden).forEach((t) => {
    const has = Object.values(people).some((p) => norm(p.name) === norm(t.name));
    if (!has) person(t.name, null);
  });

  const list = Object.values(people)
    .map((p) => ({ ...p, stops: p.stops.sort((a, b) => (a.start < b.start ? -1 : 1)).map(({ start, ...rest }) => rest) }))
    .filter((p) => p.stops.length || p.onBoard)
    .sort((a, b) => (a.board === b.board ? a.name.localeCompare(b.name) : boardRank(a.board) - boardRank(b.board)));

  return {
    ok: true,
    date: ymd,
    label: dayLabel(ymd),
    updated: clock(new Date().toISOString()),
    counts: {
      appointments: live.length,
      unassigned: unassigned.length,
      done: live.filter((a) => a.status === "Done").length
    },
    techs: list.map(({ onBoard, ...rest }) => rest),
    unassigned: unassigned.sort((a, b) => (a.start < b.start ? -1 : 1)).map(({ start, ...rest }) => rest)
  };
}

function boardRank(b) { return { service: 0, install: 1, sales: 2 }[b] ?? 3; }
function durMin(d) {   // "01:30:00" or "1.02:00:00"
  const m = String(d).match(/^(?:(\d+)\.)?(\d+):(\d+)/);
  return m ? (Number(m[1] || 0) * 24 + Number(m[2])) * 60 + Number(m[3]) : 0;
}

export default async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get("debug") === "scopes") {   /* TEMPORARY: scope names only, no ids or keys */
    try {
      const tok = await st.getToken("settings");
      const claims = JSON.parse(Buffer.from(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
      const sc = [].concat(claims.scope || []).filter((x) => /jpm|dispatch|appoint|job/i.test(x));
      return json({ ok: true, credentials: process.env.ST_SETTINGS_CLIENT_ID ? "ST_SETTINGS_*" : "ST_*", scopes: sc, totalScopes: [].concat(claims.scope || []).length });
    } catch (e) { return json({ ok: false, error: String(e.message || e).slice(0, 200) }); }
  }
  const today = ctDate(new Date());
  let ymd = today;
  if (url.searchParams.get("day") === "tomorrow") ymd = addDays(today, 1);
  const q = url.searchParams.get("date");
  if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) ymd = q;

  let store = null;
  try { store = getStore("schedule"); } catch { /* local test without Blobs */ }
  const key = `day-${ymd}`;
  let cached = null;
  if (store) { try { cached = await store.get(key, { type: "json" }); } catch { /* none */ } }
  if (cached && Date.now() - cached.at < TTL_MS) return json({ ...cached.body, source: "cache" });

  try {
    const body = await buildSchedule(ymd, { origin: url.origin, store: store || memStore });
    if (store) { try { await store.setJSON(key, { at: Date.now(), body }); } catch { /* optional */ } }
    return json({ ...body, source: "servicetitan" });
  } catch (err) {
    if (cached) return json({ ...cached.body, source: "stale", error: String(err.message || err).slice(0, 200) });
    return json({ ok: false, date: ymd, error: String(err.message || err).slice(0, 300) }, 502);
  }
};

/* stand-in store for local tests */
const memStore = { _m: {}, async get(k) { return this._m[k] || null; }, async setJSON(k, v) { this._m[k] = v; } };
