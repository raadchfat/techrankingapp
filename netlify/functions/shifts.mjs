/**
 * netlify/functions/shifts.mjs
 *
 * The week's technician shifts from ServiceTitan (Schedule > Technician Shifts), for the
 * shop TV slides at od-slides.netlify.app (one slide per team: Service, Plumbers, Installers).
 *
 *   GET /api/shifts                 -> this week, Monday to Sunday, America/Chicago (Rod 2026-12-13)
 *   GET /api/shifts?week=next       -> next week
 *   GET /api/shifts?start=2026-12-13 -> the week holding that date (Monday start)
 *
 * Public, like /api/config, so fields are copied by name: tech name, team, and per day the
 * shift type (Scheduled / On call / Time off), times and the shift title. Time off shows
 * only "Time off", never its title or note.
 *
 * Alarms (Rod 2026-12-13): a day is short when fewer techs on a team are working than its
 * minimum. Working = a Scheduled or On-call shift that day that no Time off overlaps.
 * Each alarm is checked for this week and next week, so the TV warns ahead.
 *
 * ServiceTitan reads: Dispatch Technician Shifts, Settings Technicians and Business Units.
 */

import { getStore } from "@netlify/blobs";
import st from "./_st.js";

export const config = { path: "/api/shifts" };

const TZ = "America/Chicago";
const TTL_MS = 5 * 60 * 1000;

/* Teams = business units. min = [Sun, Mon, Tue, Wed, Thu, Fri, Sat]; 0 = no alarm. */
const TEAMS = [
  { key: "service", title: "Service",    match: /drains service/i,           min: [1, 4, 4, 4, 4, 4, 2] },
  { key: "plumbers", title: "Plumbers",  match: /plumbing/i,                 min: [0, 0, 0, 0, 0, 0, 0] },
  { key: "install", title: "Installers", match: /install/i,                  min: [0, 4, 4, 4, 4, 4, 0] }
];
/* Not on the shift slides (Rod 2026-12-13): subcontractors */
const EXCLUDE = [/^david solokhin$/i];
/* Paid holidays from the employee handbook (Omaha-Drain-Brain/Resources/employee-handbook.md):
   never marked short-staffed. */
function holiday(ymd) {
  const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7)), d = Number(ymd.slice(8));
  const nth = (month, wd, n) => {           // n-th weekday (0=Sun) of a month
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    return 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
  };
  if (m === 1 && d === 1) return "New Year's Day";
  if (m === 7 && d === 4) return "July 4th";
  if (m === 9 && d === nth(9, 1, 1)) return "Labor Day";
  if (m === 11 && d === nth(11, 4, 4)) return "Thanksgiving";
  if (m === 12 && d === 25) return "Christmas";
  return "";
}
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
  });

/* ---------- time helpers (America/Chicago) ---------- */
function ctParts(d) {
  const p = {};
  new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short"
  }).formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return p;
}
const ctDate = (d) => { const p = ctParts(d); return `${p.year}-${p.month}-${p.day}`; };
function ctMidnightUtc(ymd) {
  const guess = new Date(`${ymd}T06:00:00Z`);
  const p = ctParts(guess);
  const shown = Number(p.hour) * 60 + Number(p.minute);
  return new Date(guess.getTime() - shown * 60000 + (p.day !== ymd.slice(8) ? 86400000 : 0));
}
function addDays(ymd, n) { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const weekday = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
function clock(iso) {
  const p = ctParts(new Date(iso));
  let h = Number(p.hour); const m = p.minute;
  const ap = h < 12 ? "am" : "pm";
  h = h % 12 || 12;
  return m === "00" ? `${h}${ap}` : `${h}:${m}${ap}`;
}
const shortDate = (ymd) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8))}`;

/* ---------- build ---------- */
let clockErr = "";
async function weekData(sunday) {
  const from = ctMidnightUtc(sunday).toISOString();
  const to = ctMidnightUtc(addDays(sunday, 7)).toISOString();
  const [shifts, techs, units, events, clockins] = await Promise.all([
    st.apiAll("dispatch/v2/tenant/{t}/technician-shifts", { startsOnOrAfter: addDaysIso(from, -1), endsOnOrBefore: addDaysIso(to, 1), active: "True" }),
    st.apiAll("settings/v2/tenant/{t}/technicians", { active: "True" }),
    st.apiAll("settings/v2/tenant/{t}/business-units", { active: "Any" }),
    /* Call-outs and vacations entered on the dispatch board as non-job events (Rod 2026-12-14) */
    st.apiAll("dispatch/v2/tenant/{t}/non-job-appointments", { startsOnOrAfter: addDaysIso(from, -3) }).catch(() => []),
    /* Clock-ins (ClockIO 301): a tech who clocked in worked that day even with no shift (Rod 2026-12-15) */
    st.apiAll("payroll/v2/tenant/{t}/non-job-timesheets", { modifiedOnOrAfter: addDaysIso(from, -1) }).catch((e) => { clockErr = String(e.message || e).slice(0, 400); return []; })
  ]);
  const unitName = Object.fromEntries(units.map((u) => [u.id, String(u.name || "")]));
  const days = []; for (let i = 0; i < 7; i++) days.push(addDays(sunday, i));

  const teams = TEAMS.map((t) => ({ key: t.key, title: t.title, min: t.min, techs: [] }));
  const techRow = {};
  techs.forEach((t) => {
    const unit = unitName[t.businessUnitId] || "";
    const team = teams.find((x, i) => TEAMS[i].match.test(unit));
    if (!team) return;
    if (EXCLUDE.some((re) => re.test(String(t.name || "").trim()))) return;
    const row = { name: String(t.name || "").trim().replace(/\s+/g, " "), days: days.map(() => []) };
    team.techs.push(row);
    techRow[t.id] = row;
  });

  shifts.forEach((s) => {
    const row = techRow[s.technicianId];
    if (!row || s.active === false) return;
    const ymd = ctDate(new Date(s.start));
    const i = days.indexOf(ymd);
    if (i < 0) return;
    const type = s.shiftType === "TimeOff" ? "off" : s.shiftType === "OnCall" ? "oncall" : "scheduled";
    row.days[i].push({
      type,
      start: s.start,
      end: s.end,
      time: `${clock(s.start)}–${clock(s.end)}`,
      title: type === "off" ? "Time off" : String(s.title || "").trim().slice(0, 40),
      ...(type === "off" ? { kind: offKind(`${s.title || ""} ${s.note || ""}`) } : {})
    });
  });

  /* A non-job event named like time off (called out, vacation, sick, day off, PTO, no call no show,
     unpaid, leave) and 4+ hours long counts as Time off. Meals and meetings don't. */
  const OFF_RE = /call(ed)?\s*(out|in)|vacation|sick|day\s*off|\boff\b|pto|no\s*call|no\s*show|unpaid|leave|time\s*off/i;
  const dur = (x) => { const m = String(x || "").match(/^(?:(\d+)\.)?(\d+):(\d+)/); return m ? ((Number(m[1] || 0) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60000 : 0; };
  events.forEach((e) => {
    const row = techRow[e.technicianId];
    if (!row || e.active === false || !e.start || !OFF_RE.test(String(e.name || ""))) return;
    const ms = dur(e.duration);
    if (ms < 4 * 3600000) return;
    const start = new Date(e.start), end = new Date(start.getTime() + ms);
    days.forEach((ymd, i) => {
      const d0 = ctMidnightUtc(ymd), d1 = ctMidnightUtc(addDays(ymd, 1));
      if (start < d1 && end > d0) {
        const s0 = new Date(Math.max(start, d0)).toISOString(), e0 = new Date(Math.min(end, d1)).toISOString();
        row.days[i].push({ type: "off", start: s0, end: e0, time: `${clock(s0)}–${clock(e0)}`, title: "Time off", kind: offKind(e.name) });
      }
    });
  });

  clockins.forEach((c) => {
    const row = techRow[c.employeeId];
    if (!row || c.active === false || c.timesheetCodeId !== 301 || !c.startedOn) return;
    const i = days.indexOf(ctDate(new Date(c.startedOn)));
    if (i < 0) return;
    const d = row.days[i];
    if (d.some((x) => x.type === "scheduled")) return;
    const end = c.endedOn || new Date(new Date(c.startedOn).getTime() + 8 * 3600000).toISOString();
    /* clocked in beats a time-off mark for the same day */
    for (let k = d.length - 1; k >= 0; k--) if (d[k].type === "off") d.splice(k, 1);
    d.push({ type: "scheduled", start: c.startedOn, end, time: `${clock(c.startedOn)}–${clock(end)}`, title: "Clocked in" });
  });

  teams.forEach((team) => {
    team.techs.sort((a, b) => a.name.localeCompare(b.name));
    team.techs.forEach((r) => r.days.forEach((d) => d.sort((a, b) => (a.start < b.start ? -1 : 1))));
    team.working = days.map((ymd, i) => team.techs.filter((r) => {
      /* working = a Scheduled or On-call shift that no Time off overlaps */
      const d = r.days[i], offs = d.filter((x) => x.type === "off");
      return d.some((x) => x.type !== "off" && !offs.some((o) => o.start < x.end && x.start < o.end));
    }).length);
    team.off = days.map((ymd, i) => team.techs.filter((r) => r.days[i].some((x) => x.type === "off")).length);
    team.alarms = [];
    days.forEach((ymd, i) => {
      const need = team.min[weekday(ymd)];
      if (need && !holiday(ymd) && team.working[i] < need) {
        team.alarms.push({
          date: ymd, day: DAY[weekday(ymd)], dayLong: DAY_LONG[weekday(ymd)], label: `${DAY[weekday(ymd)]} ${shortDate(ymd)}`,
          working: team.working[i], need, timeOff: team.off[i]
        });
      }
    });
    team.techs.forEach((r) => r.days.forEach((d) => d.forEach((x) => { delete x.start; delete x.end; })));
  });
  return { days, teams, clockins: clockins.length, clockErr };
}
/* Rod 2026-12-17: the kind of time off, as one word only (never the title or note itself). */
function offKind(text) {
  const t = String(text || "");
  if (/no\s*call|no\s*show|call(ed)?\s*(out|in)/i.test(t)) return "Call-out";
  if (/holiday|company\s*closed/i.test(t)) return "Holiday";
  if (/vacation/i.test(t)) return "Vacation";
  if (/unpaid/i.test(t)) return "Unpaid";   /* before PTO: "unpaid time off" holds "paid time" (Rod 2026-12-17) */
  if (/\bpto\b|paid\s*time/i.test(t)) return "PTO";
  if (/sick/i.test(t)) return "Sick";
  return "Time off";
}
/* Rod 2026-12-17: planned time off (not call-outs) from tomorrow through 7 days out, one entry per tech per run of days. */
function upcoming(weeks, today, teamIdx) {
  const last = addDays(today, 7), byTech = {};
  weeks.forEach((w) => w.teams[teamIdx].techs.forEach((r) => r.days.forEach((d, i) => {
    const ymd = w.days[i];
    if (ymd <= today || ymd > last) return;
    const offs = d.filter((x) => x.type === "off" && x.kind !== "Call-out" && x.kind !== "Holiday");
    const o = offs.find((x) => x.kind !== "Time off") || d.find((x) => x.type === "off" && x.kind !== "Call-out" && x.kind !== "Holiday");
    if (holiday(ymd)) return;   /* company holidays are not personal time off */
    if (!o) return;
    /* a plain "Off" on Sat/Sun is a routine weekend, not requested time off */
    if (o.kind === "Time off" && (weekday(ymd) === 0 || weekday(ymd) === 6)) return;
    (byTech[r.name] = byTech[r.name] || []).push({ ymd, kind: o.kind });
  })));
  const out = [];
  Object.keys(byTech).forEach((name) => {
    const ds = byTech[name].sort((a, b) => (a.ymd < b.ymd ? -1 : 1));
    let cur = null;
    ds.forEach((d) => {
      if (cur && addDays(cur.to, 1) === d.ymd && (cur.kind === d.kind || cur.kind === "Time off" || d.kind === "Time off")) { cur.to = d.ymd; if (cur.kind === "Time off") cur.kind = d.kind; }
      else { cur = { name, from: d.ymd, to: d.ymd, kind: d.kind }; out.push(cur); }
    });
  });
  out.forEach((u) => { u.label = u.from === u.to ? `${DAY[weekday(u.from)]} ${shortDate(u.from)}` : `${DAY[weekday(u.from)]} ${shortDate(u.from)} – ${DAY[weekday(u.to)]} ${shortDate(u.to)}`; u.days = Math.round((Date.parse(u.to) - Date.parse(u.from)) / 86400000) + 1; });
  return out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.name.localeCompare(b.name)));
}
function addDaysIso(iso, n) { return new Date(new Date(iso).getTime() + n * 86400000).toISOString(); }

export default async (req) => {
  const url = new URL(req.url);
  const today = ctDate(new Date());
  let sunday = addDays(today, -((weekday(today) + 6) % 7));   /* week starts Monday (Rod 2026-12-13); name kept */
  if (url.searchParams.get("week") === "next") sunday = addDays(sunday, 7);
  const q = url.searchParams.get("start");
  if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) sunday = addDays(q, -((weekday(q) + 6) % 7));

  let store = null;
  try { store = getStore("shifts"); } catch { /* local test */ }
  const key = `week-${sunday}`;
  let cached = null;
  if (store) { try { cached = await store.get(key, { type: "json" }); } catch { /* none */ } }
  if (cached && Date.now() - cached.at < TTL_MS) return json({ ...cached.body, source: "cache" });

  try {
    const [cur, next] = await Promise.all([weekData(sunday), weekData(addDays(sunday, 7))]);
    const body = {
      ok: true,
      today,
      weekStart: sunday,
      label: `${shortDate(sunday)} – ${shortDate(addDays(sunday, 6))}`,
      updated: clock(new Date().toISOString()),
      days: cur.days.map((d) => ({ date: d, day: DAY[weekday(d)], num: Number(d.slice(8)), today: d === today, holiday: holiday(d) })),
      teams: cur.teams.map((t, i) => ({
        key: t.key, title: t.title, techs: t.techs, working: t.working, min: t.min,
        alarms: t.alarms.filter((a) => a.date >= today),
        nextWeekAlarms: next.teams[i].alarms,
        upcomingOff: upcoming([cur, next], today, i)
      }))
    };
    /* Rod 2026-12-17: the type of time off is never shown; it is only used above to drop call-outs and holidays */
    body.teams.forEach((t) => { t.upcomingOff.forEach((u) => { delete u.kind; }); t.techs.forEach((r) => r.days.forEach((d) => d.forEach((x) => { delete x.kind; }))); });
    if (store) { try { await store.setJSON(key, { at: Date.now(), body }); } catch { /* optional */ } }
    return json({ ...body, source: "servicetitan" });
  } catch (err) {
    if (cached) return json({ ...cached.body, source: "stale", error: String(err.message || err).slice(0, 200) });
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 502);
  }
};

export { weekData };
