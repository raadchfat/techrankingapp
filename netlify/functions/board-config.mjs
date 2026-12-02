/**
 * netlify/functions/board-config.mjs
 *
 * The TV board roster. ServiceTitan is the source of truth:
 *   - who is on the board  = every technician in ServiceTitan
 *   - active / inactive    = ServiceTitan's Active flag (inactive = off the live boards,
 *                            still shown as a past month's winner)
 *   - which board          = the tech's business unit, matched by board-config.json → boards.unitMatch
 *   - title on the card    = the tech's Position in ServiceTitan
 *   - "manager" in the Position = not on the board
 *
 * The admin page (admin.html) only stores optional overrides per tech:
 * title, board, photo, "always show" and "hide". ServiceTitan data is cached
 * for 15 minutes in Netlify Blobs; if ServiceTitan can't be reached the last
 * good copy is used, and with no copy at all the old admin roster is served.
 *
 *   GET  /api/config               -> { ok, source, techs:[...], servicetitan:{...} }
 *   GET  /api/config?photo=<slug>  -> the stored image for that tech
 *   POST /api/config               -> login / save overrides / upload a photo (password required)
 *
 * Requires ADMIN_PASSWORD, plus the ST_* variables used by _st.js.
 */

import { getStore } from "@netlify/blobs";
import st from "./_st.js";
import cfg from "../../config/board-config.json";

export const config = { path: "/api/config" };

const ROSTER_KEY    = "roster";              // old admin roster: fallback + photo seed only
const OVERRIDES_KEY = "overrides";           // admin overrides on top of ServiceTitan
const ST_KEY        = "st-technicians-v2";   // cached ServiceTitan technician list
const ST_TTL_MS     = 15 * 60 * 1000;

/* Old roster, used only if ServiceTitan has never been reachable */
const DEFAULT_ROSTER = [
  { name: "Brandon Tibbott",   board: "service",   role: "Sewer Specialist",    photo: "photos/brandon.jpg",    pin: false, always: true,  hidden: false },
  { name: "Steve Springer",    board: "service",   role: "",                    photo: "photos/steve.jpg",      pin: false, always: true,  hidden: false },
  { name: "Dalton Jones",      board: "service",   role: "",                    photo: "photos/dalton.jpg",     pin: false, always: true,  hidden: false },
  { name: "Jamison Gruber",    board: "service",   role: "",                    photo: "photos/jamison.jpg",    pin: false, always: true,  hidden: false },
  { name: "William Smith",     board: "service",   role: "",                    photo: "photos/william.jpg",    pin: false, always: true,  hidden: false },
  { name: "Nicholas Rivera",   board: "install",   role: "",                    photo: "photos/nicholas.jpg",   pin: false, always: true,  hidden: false },
  { name: "Dylan Maet",        board: "service",   role: "",                    photo: "photos/dylan.jpg",      pin: false, always: true,  hidden: false },
  { name: "Colton Bennett",    board: "install",   role: "Install Lead",        photo: "photos/colton.jpg",     pin: false, always: true,  hidden: false },
  { name: "Manny Martinez",    board: "install",   role: "Install Tech",        photo: "photos/manny.jpg",      pin: false, always: true,  hidden: false },
  { name: "Jackson Field",     board: "install",   role: "Install Lead",        photo: "photos/jackson.jpg",    pin: false, always: true,  hidden: false },
  { name: "David Solokhin",    board: "install",   role: "Subcontractor",       photo: "photos/david.jpg",      pin: false, always: true,  hidden: false },
  { name: "Danik Pidchenko",   board: "install",   role: "",                    photo: "photos/danik.jpg",      pin: false, always: true,  hidden: false },
  { name: "Andrei Grachev",    board: "install",   role: "",                    photo: "photos/andrei.jpg",     pin: false, always: true,  hidden: false },
  { name: "Zachary Holman",    board: "install",   role: "Install Apprentice",  photo: "photos/Zach.jpg",       pin: false, always: true,  hidden: false },
  { name: "Ryan Kenyon",       board: "install",   role: "",                    photo: "photos/Ryan.jpg",       pin: false, always: true,  hidden: false },
  { name: "Diego Ramos",       board: "install",   role: "",                    photo: "photos/diego.jpg",      pin: false, always: true,  hidden: false },
  { name: "Bart Kephart",      board: "service",   role: "Service Tech",        photo: "",                      pin: false, always: false, hidden: false },
  { name: "Rod Chfat Field",   board: "service",   role: "",                    photo: "",                      pin: false, always: false, hidden: true },
  { name: "Jacksonator-Field Only", board: "service",   role: "",                    photo: "",                      pin: false, always: false, hidden: true },
  { name: "Cody Hobbs",        board: "service",   role: "",                    photo: "",                      pin: false, always: false, hidden: true }
];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*"
    }
  });

const slug = (name) =>
  String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const norm = (n) => String(n || "").trim().replace(/\s+/g, " ").toLowerCase();

/* ---------- ServiceTitan ---------- */
async function stTechnicians(store, force = false) {
  let cached = null;
  try { cached = await store.get(ST_KEY, { type: "json" }); } catch { /* none yet */ }
  if (!force && cached && Date.now() - cached.at < ST_TTL_MS) return { ...cached, source: "cache" };
  try {
    const snap = { at: Date.now(), techs: await st.getTechnicians() };
    await store.setJSON(ST_KEY, snap);
    return { ...snap, source: "live" };
  } catch (err) {
    const error = String(err?.message || err);
    if (cached) return { ...cached, source: "stale", error };   // keep the last good list
    return { at: 0, techs: null, source: "none", error };
  }
}

/* Business unit name -> board key, using boards.unitMatch (e.g. "Drains Dig Install" -> install) */
function boardForUnit(unit) {
  const u = String(unit || "").toLowerCase();
  if (!u) return null;
  for (const [board, patterns] of Object.entries(cfg.boards?.unitMatch || {})) {
    if ((patterns || []).some((p) => u.includes(String(p).toLowerCase()))) return board;
  }
  return null;
}

/* ServiceTitan Position -> card title. "InstallProductionManager" -> "Install Production Manager" */
function titleFor(positions) {
  const first = (positions || []).find((p) => String(p).trim());
  if (!first) return "";
  const map = cfg.positionTitles || {};
  if (map[first]) return map[first];
  return String(first).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
}
const isManager = (positions) => (positions || []).some((p) => /manager/i.test(p));

/* Headshots committed to photos/, keyed by full ServiceTitan name */
const photoFor = (name) => (cfg.photos || {})[name] || "";

/* First time only: carry photos over from the old admin roster */
function seedOverrides(legacy) {
  return (legacy || [])
    .filter((t) => t && t.name && t.photo)
    .map((t) => ({ name: String(t.name).trim(), photo: String(t.photo).trim() }));
}

/* ServiceTitan list + admin overrides -> the roster the TV page reads */
function buildRoster(snap, overrides) {
  const ov = new Map((overrides || []).map((o) => [norm(o.name), o]));
  const byName = new Map();
  for (const s of snap.techs || []) {
    if (!s.name) continue;
    const k = norm(s.name);
    const prev = byName.get(k);
    if (!prev || (s.active && !prev.active)) byName.set(k, s);   // same name twice: active record wins
  }

  return [...byName.values()].map((s) => {
    const o = ov.get(norm(s.name)) || {};
    const stBoard = boardForUnit(s.businessUnit);
    const stTitle = titleFor(s.positions);
    const board = o.board || stBoard;

    let reason = null;   // why this tech is kept off every board, including past winners
    if (o.hidden) reason = "Hidden on the admin page";
    else if (isManager(s.positions)) reason = "Manager in ServiceTitan";
    else if (!board) reason = s.businessUnit
      ? "Business unit “" + s.businessUnit + "” isn't on a board"
      : "No business unit in ServiceTitan";

    return {
      name: s.name,
      board: board || "service",
      pin: !!board,                      // the board comes from ServiceTitan, not from which job they ran
      role: o.role || stTitle,
      photo: o.photo || photoFor(s.name),
      always: o.always === undefined ? true : !!o.always,
      stActive: s.active,
      manualHidden: !!reason,
      hidden: !!reason || !s.active,     // older TV pages only read "hidden"
      reason,
      /* for the admin page */
      businessUnit: s.businessUnit,
      positions: s.positions,
      stBoard,
      stTitle,
      override: {
        role: o.role || "",
        board: o.board || "",
        photo: o.photo || "",
        always: o.always === undefined ? true : !!o.always,
        hidden: !!o.hidden
      }
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function stSummary(snap) {
  return {
    syncedAt: snap.at ? new Date(snap.at).toISOString() : null,
    source: snap.source,
    error: snap.error || null,
    /* which ServiceTitan app reads the technician list: names only, never keys */
    credentials: process.env.ST_SETTINGS_CLIENT_ID ? "st-auditor app (ST_SETTINGS_*)" : "board app (ST_*)",
    settingsVarsPresent: ["ST_SETTINGS_CLIENT_ID", "ST_SETTINGS_CLIENT_SECRET", "ST_SETTINGS_APP_KEY"]
      .filter((k) => !!process.env[k])
  };
}

async function readOverrides(store) {
  const saved = await store.get(OVERRIDES_KEY, { type: "json" });
  if (saved) return saved;
  return seedOverrides(await store.get(ROSTER_KEY, { type: "json" }));
}

async function rosterResponse(store, force) {
  const snap = await stTechnicians(store, force);
  if (!snap.techs) {
    /* ServiceTitan never reachable: serve the old admin roster so the TVs keep working */
    const legacy = (await store.get(ROSTER_KEY, { type: "json" })) || DEFAULT_ROSTER;
    return { ok: true, source: "admin-fallback", techs: legacy, servicetitan: stSummary(snap) };
  }
  const techs = buildRoster(snap, await readOverrides(store));
  return { ok: true, source: "servicetitan", techs, servicetitan: stSummary(snap) };
}

/* Keep only real overrides: anything left blank follows ServiceTitan */
function cleanOverrides(list) {
  return (list || [])
    .filter((o) => o && String(o.name || "").trim())
    .map((o) => {
      const name = String(o.name).trim();
      const out = { name };
      const role = String(o.role || "").trim();
      const board = String(o.board || "").trim().toLowerCase();
      const photo = String(o.photo || "").trim();
      if (role) out.role = role;
      if (["service", "install", "sales"].includes(board)) out.board = board;
      if (photo && photo !== photoFor(name)) out.photo = photo;
      if (o.always === false) out.always = false;
      if (o.hidden) out.hidden = true;
      return out;
    })
    .filter((o) => Object.keys(o).length > 1);
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    const configStore = getStore("board-config");
    const photoStore  = getStore("board-photos");

    /* ---------- serve a stored photo ---------- */
    const photo = url.searchParams.get("photo");
    if (req.method === "GET" && photo) {
      const bytes = await photoStore.get(slug(photo), { type: "arrayBuffer" });
      if (!bytes) return new Response("No photo stored for that name", { status: 404 });
      return new Response(bytes, {
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    /* ---------- read the roster ---------- */
    if (req.method === "GET") {
      return json(await rosterResponse(configStore, false));
    }

    /* ---------- write ---------- */
    if (req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch { /* leave empty */ }

      const expected = process.env.ADMIN_PASSWORD;
      if (!expected) return json({ ok: false, error: "ADMIN_PASSWORD isn't set on this site yet." }, 500);
      if (body.password !== expected) return json({ ok: false, error: "Wrong password" }, 401);

      if (body.action === "login") {
        return json(await rosterResponse(configStore, true));   // opening the admin page re-checks ServiceTitan
      }

      if (body.action === "save") {
        const overrides = cleanOverrides(body.overrides);
        await configStore.setJSON(OVERRIDES_KEY, overrides);
        return json(await rosterResponse(configStore, false));
      }

      if (body.action === "photo") {
        const m = String(body.dataUrl || "").match(/^data:image\/[a-zA-Z+]+;base64,(.+)$/);
        if (!m) return json({ ok: false, error: "That file wasn't a readable image." }, 400);
        const key = slug(body.name);
        if (!key) return json({ ok: false, error: "Name the person first." }, 400);
        await photoStore.set(key, Buffer.from(m[1], "base64"));
        return json({ ok: true, url: "/api/config?photo=" + key });
      }

      return json({ ok: false, error: "Unknown action" }, 400);
    }

    return json({ ok: false, error: "Method not allowed" }, 405);
  } catch (err) {
    return json({ ok: false, error: String(err?.message || err) }, 500);
  }
};
