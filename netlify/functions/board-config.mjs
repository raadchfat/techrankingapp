/**
 * netlify/functions/board-config.mjs
 *
 * Stores the TV board roster (and tech photos) in Netlify Blobs.
 * Written as a Netlify v2 function — Blobs is only auto-configured for
 * this format, not for the classic exports.handler style.
 *
 *   GET  /api/config               -> { ok:true, techs:[...] }  (each tech carries stActive from ServiceTitan)
 *   GET  /api/config?photo=<slug>  -> the stored image for that tech
 *   POST /api/config               -> save roster / upload a photo (password required)
 *
 * Requires the ADMIN_PASSWORD environment variable in Netlify.
 * After adding or changing it: Deploys -> Trigger deploy -> Clear cache and deploy site.
 */

import { getStore } from "@netlify/blobs";
import st from "./_st.js";

export const config = { path: "/api/config" };

const ROSTER_KEY = "roster";

/* Used only until the first save from the admin page */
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

/* ---------- ServiceTitan active status ----------
   A tech who is inactive in ServiceTitan comes off the live boards on their own.
   The manual "Hide" box is kept separate: reactivating someone in ServiceTitan
   brings them back without touching the admin page, and a manual hide survives. */
const ST_KEY = "st-technicians";
const ST_TTL_MS = 15 * 60 * 1000;
const norm = (n) => String(n || "").trim().replace(/\s+/g, " ").toLowerCase();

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
    /* ServiceTitan down or scope missing: keep the last good list, never hide everyone */
    if (cached) return { ...cached, source: "stale", error };
    return { at: 0, techs: null, source: "none", error };
  }
}

/* stActive: true / false from ServiceTitan, null when the name isn't found there */
function withSt(roster, snap) {
  const byName = new Map();
  for (const s of snap.techs || []) {
    const k = norm(s.name);
    const prev = byName.get(k);
    if (!prev || s.active) byName.set(k, s);   // same name twice: the active record wins
  }
  return roster.map((t) => {
    const s = snap.techs ? byName.get(norm(t.name)) : null;
    const stActive = s ? s.active : null;
    return {
      ...t,
      manualHidden: !!t.hidden,
      stActive,
      /* older TV pages only know "hidden", so fold ServiceTitan's status in here too */
      hidden: !!t.hidden || stActive === false
    };
  });
}

function stSummary(roster, snap) {
  const onRoster = new Set(roster.map((t) => norm(t.name)));
  return {
    syncedAt: snap.at ? new Date(snap.at).toISOString() : null,
    source: snap.source,
    error: snap.error || null,
    activeNotOnRoster: (snap.techs || [])
      .filter((s) => s.active && !onRoster.has(norm(s.name)))
      .map((s) => s.name)
      .sort()
  };
}

/* admin page gets the roster as saved, plus ServiceTitan's status beside it */
function forAdmin(roster, snap) {
  return withSt(roster, snap).map((t) => ({ ...t, hidden: t.manualHidden }));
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
      const saved = (await configStore.get(ROSTER_KEY, { type: "json" })) || DEFAULT_ROSTER;
      const snap = await stTechnicians(configStore);
      return json({ ok: true, techs: withSt(saved, snap), servicetitan: stSummary(saved, snap) });
    }

    /* ---------- write ---------- */
    if (req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch { /* leave empty */ }

      const expected = process.env.ADMIN_PASSWORD;
      if (!expected) return json({ ok: false, error: "ADMIN_PASSWORD isn't set on this site yet." }, 500);
      if (body.password !== expected) return json({ ok: false, error: "Wrong password" }, 401);

      if (body.action === "login") {
        const saved = (await configStore.get(ROSTER_KEY, { type: "json" })) || DEFAULT_ROSTER;
        const snap = await stTechnicians(configStore, true);   // opening the admin page re-checks ServiceTitan
        return json({ ok: true, techs: forAdmin(saved, snap), servicetitan: stSummary(saved, snap) });
      }

      if (body.action === "save") {
        const techs = (body.techs || [])
          .filter((t) => t && String(t.name || "").trim())
          .map((t) => ({
            name:   String(t.name).trim(),
            board:  String(t.board || "service").toLowerCase(),
            role:   String(t.role || "").trim(),
            photo:  String(t.photo || "").trim(),
            pin:    !!t.pin,
            always: !!t.always,
            hidden: !!t.hidden
          }));
        await configStore.setJSON(ROSTER_KEY, techs);
        const snap = await stTechnicians(configStore);
        return json({ ok: true, techs: forAdmin(techs, snap), servicetitan: stSummary(techs, snap) });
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
