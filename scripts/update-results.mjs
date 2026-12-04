// Pulls final NCAA tournament scores and marks winners on the bracket site.
// Runs from .github/workflows/update-results.yml. It only fills in matches that
// have no result yet, so anything you enter by hand on the Results tab is kept.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

// If a team on the scoreboard has a different name than on your site,
// add it here:  "scoreboard name": "name on your site"
const ALIASES = {
  // "Miami": "Miami (FL)",
};

const API = "https://ncaa-api.henrygd.me/scoreboard/volleyball-women/d1";
const gid = (r, i) => "r" + r + "g" + i;
const GAMES_IN_ROUND = r => 64 >> r;
const norm = s => String(s || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

function participants(r, i, w) {
  return r === 1 ? [2 * i, 2 * i + 1] : [w[gid(r - 1, 2 * i)], w[gid(r - 1, 2 * i + 1)]];
}

// Pure logic: returns {winners, scores, added, warnings}
export function applyGames(cfg, results, games) {
  const winners = { ...(results.winners || {}) }, scores = { ...(results.scores || {}) };
  const added = [], warnings = [];
  const bySlot = new Map();
  (cfg.teams || []).forEach((t, slot) => t && t.name && bySlot.set(norm(t.name), slot));
  const aliasMap = new Map(Object.entries(ALIASES).map(([k, v]) => [norm(k), norm(v)]));
  const slotOf = side => {
    for (const n of [side.names?.short, side.names?.full, side.names?.seo?.replace(/-/g, " ")]) {
      const k = norm(n); if (!k) continue;
      if (bySlot.has(k)) return bySlot.get(k);
      if (aliasMap.has(k) && bySlot.has(aliasMap.get(k))) return bySlot.get(aliasMap.get(k));
    }
    return null;
  };

  // finished tournament matches keyed by the two slots
  const done = new Map();
  for (const { game: g } of games) {
    if (!g || g.gameState !== "final" || !g.championshipId) continue;
    const a = slotOf(g.away), b = slotOf(g.home);
    if (a == null || b == null) {
      warnings.push(`No team on the site matches "${a == null ? g.away.names.short : g.home.names.short}". Add it to ALIASES.`);
      continue;
    }
    const sa = Number(g.away.score), sb = Number(g.home.score);
    const awayWon = g.away.winner === true || (g.home.winner !== true && sa > sb);
    const win = awayWon ? a : b;
    const score = `${Math.max(sa, sb)}-${Math.min(sa, sb)}`;
    done.set([a, b].sort((x, y) => x - y).join(","), { win, score });
  }

  // walk the bracket round by round so later rounds see earlier winners
  for (let r = 1; r <= 6; r++) for (let i = 0; i < GAMES_IN_ROUND(r); i++) {
    const [a, b] = participants(r, i, winners);
    if (a == null || b == null) continue;
    const m = done.get([a, b].sort((x, y) => x - y).join(","));
    if (!m) continue;
    const g = gid(r, i);
    if (winners[g] == null) {
      winners[g] = m.win; added.push(`${g}: ${cfg.teams[m.win].name} (${m.score})`);
      if (!scores[g]) scores[g] = m.score;
    } else if (winners[g] !== m.win) {
      warnings.push(`${g}: site says ${cfg.teams[winners[g]].name} won, scoreboard says ${cfg.teams[m.win].name}. Left as is.`);
    } else if (!scores[g]) {
      scores[g] = m.score; added.push(`${g}: score ${m.score}`);
    }
  }
  return { winners, scores, added, warnings };
}

// ---- dates: tournament start through today (Eastern time, like NCAA.com)
const etDate = ms => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // YYYY-MM-DD
export function datesToCheck(cfg, now = Date.now()) {
  const times = Object.values(cfg.times || {}).map(Number).filter(Boolean);
  const start = process.env.START_DATE || (times.length ? etDate(Math.min(...times)) : etDate(now - 2 * 864e5));
  const out = [], end = etDate(now);
  for (let d = new Date(start + "T12:00:00Z"); out.length < 30; d = new Date(d.getTime() + 864e5)) {
    const s = d.toISOString().slice(0, 10); if (s > end) break; out.push(s);
  }
  return out;
}

function defaultConfigFromIndex() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(path.join(here, "..", "index.html"), "utf8");
  const m = html.match(/const DEFAULT_CONFIG = (\{.*?\});\s*\n/s);
  return m ? JSON.parse(m[1]) : null;
}

async function main() {
  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const key = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!key) throw new Error("The FIREBASE_SERVICE_ACCOUNT secret is missing. See AUTO-RESULTS.md.");
  initializeApp({ credential: cert(JSON.parse(key)) });
  const db = getFirestore();

  const cfgSnap = await db.doc("bracket/config").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : defaultConfigFromIndex();
  if (!cfg || !cfg.teams) throw new Error("No bracket field found.");
  const resSnap = await db.doc("bracket/results").get();
  const results = resSnap.exists ? resSnap.data() : {};

  const games = [];
  for (const day of datesToCheck(cfg)) {
    const url = `${API}/${day.replace(/-/g, "/")}`;
    const res = await fetch(url);
    if (res.ok) games.push(...((await res.json()).games || []));
    else if (res.status !== 404) console.log(`Scoreboard ${day}: HTTP ${res.status}`);
    await new Promise(r => setTimeout(r, 300));
  }
  console.log(`Checked ${games.length} games.`);

  const out = applyGames(cfg, results, games);
  out.warnings.forEach(w => console.log("WARNING: " + w));
  if (!out.added.length) { console.log("Nothing new."); return; }
  await db.doc("bracket/results").set({ winners: out.winners, scores: out.scores, updatedAt: new Date().toISOString() });
  console.log("Updated:\n  " + out.added.join("\n  "));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e.message || e); process.exit(1); });
