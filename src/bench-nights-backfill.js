// ============================================================
// BENCH NIGHTS BACKFILL: what every benched (Reserve) player scored, every night since 2013-14
// ============================================================
// One-time builder for the bench records (Brian, 2026-11-26: "most bench points in a night (franchise, league),
// most bench points in a game"). Fantrax only ever scored Active players, so nothing in the repo or in F2 says
// what a franchise left on its bench before 2026-27. This puts it together from two things:
//
//   who   data/reserve-stints.json (exported once from F2's player_period_pts, status RESERVE): which player sat
//         on which franchise's Reserve in which period. Lineups are set per period, so he sat there every night
//         of it. No player is on two franchises in the same period.
//   what  the NHL's scores for every night in the data/daily-* files (api-web.nhle.com/v1/score/{date}: every
//         goal with its scorer and assists, the same source src/player-nights-backfill.js and
//         src/nightly-report.js use).
//
// It writes two folders and NOTHING ELSE. The Active history (data/daily-*, data/player-nights, data/historical.json,
// data/active-stints.json) and this season's nightly files are only read:
//
//   data/nhl-goals/YYYY-YY.json     the goal log itself, kept this time so the next idea needs no new sweep of the
//                                   NHL: nights[date] = { games, gm: ['AWY@HOM', ...], g: [[game index, scorer,
//                                   a1 or 0, a2 or 0, flags], ...] }, flags 1 = power play, 2 = empty net
//   data/bench-nights/YYYY-YY.json  nights[date] = { p: period, t: { CODE: { pts, g, a1, a2, pp, en,
//                                   games: { 'AWY@HOM': pts }, pl: { f2PlayerId: [g, a1, a2, pp, en, 'AWY@HOM'] } } } }
//                                   (only franchises whose bench scored), names: { f2PlayerId: name }
//
// There is no answer key for a bench (Fantrax's Reserve rows carry no points), so it checks the goal log instead:
// crediting the same goals to the ACTIVE stints must give every franchise-night the points data/player-nights
// already has. Whatever differs is listed in the bench file (check.active) and in the log; nothing is changed.
//
// NHL ids: a benched player's id is checked against the NHL's skater list for the season, the way the Active
// backfill does (same name and position, or it's swapped for the one skater who is); 19 bench-only players of
// 2013-18 have no id in F2 and get theirs this way. A season's fixes already made by the Active backfill
// (data/player-nights' idFixes) are applied first.
//
// This season (any season with nightly files and no Reserve stints yet, 2026-27 today): the nightly files already
// list each benched scorer and his points, but not the game he played in. For those nights the bench file is
// built from the nightly files' own Reserve rows (ids from data/nhl-ids.json), keyed by F2 team id, and a row
// whose points the goal log doesn't reproduce is listed in check.rows. From 2026-12-08 the nightly report writes
// the game on each bench row itself.
//
// Usage:
//   node src/bench-nights-backfill.js                     # every season without a bench file yet
//   node src/bench-nights-backfill.js --season 2018-19    # just that one (rebuilt even if it exists)
//   node src/bench-nights-backfill.js --force             # rebuild every bench file (stored goal logs are reused)
//   node src/bench-nights-backfill.js --refetch           # ask the NHL again for nights already in a goal log
// Env:
//   NHL_GOALS_DIR          default data/nhl-goals
//   BENCH_NIGHTS_DIR       default data/bench-nights
//   PLAYER_NIGHTS_DIR      default data/player-nights (read only: the check)
//   NIGHTLY_REPORT_DIR     default data/nightly-report (read only: this season's benched scorers)
//   NHL_FIXTURES           a folder of {date}.json score files (and skaters-YYYY-YY.json) to read instead of the NHL
// ============================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DATA = path.join(ROOT, "data");
const GOALS_DIR = process.env.NHL_GOALS_DIR || path.join(DATA, "nhl-goals");
const OUT_DIR = process.env.BENCH_NIGHTS_DIR || path.join(DATA, "bench-nights");
const PN_DIR = process.env.PLAYER_NIGHTS_DIR || path.join(DATA, "player-nights");
const REPORT_DIR = process.env.NIGHTLY_REPORT_DIR || path.join(DATA, "nightly-report");
const FIXTURES = process.env.NHL_FIXTURES || "";
const NHL = "https://api-web.nhle.com/v1";
const NHL_STATS = "https://api.nhle.com/stats/rest/en";
const ARGS = process.argv.slice(2);
const arg = (k) => { const i = ARGS.indexOf(k); return i >= 0 ? ARGS[i + 1] : null; };
const FORCE = ARGS.includes("--force");
const REFETCH = ARGS.includes("--refetch");
const ONLY = arg("--season");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return d; } };

// this script may only ever write its own two folders
for (const d of [GOALS_DIR, OUT_DIR]) {
  const r = path.resolve(d);
  if ([PN_DIR, REPORT_DIR, DATA, path.join(DATA, "daily"), path.join(DATA, "records")].some((x) => path.resolve(x) === r) || /[\\/]daily-\d{4}-\d{2}$/.test(r)) {
    throw new Error(`refusing to write into ${d}`);
  }
}

// the NHL answers 429 when it's asked too fast: wait and ask again, longer each time (its Retry-After when it
// gives one), and the same for a passing 5xx or network error. A 404 is "nothing that day" when ifMissing is given.
async function nhlJson(url, what, ifMissing) {
  const waits = [5, 15, 30, 60, 90, 120];
  for (let i = 0; ; i++) {
    let r = null, err = null;
    try { r = await fetch(url); } catch (e) { err = e.message; }
    if (r && r.ok) return r.json();
    if (r && r.status === 404 && ifMissing !== undefined) return ifMissing;
    const retry = !r || r.status === 429 || r.status >= 500;
    if (!retry || i >= waits.length) throw new Error(`${what}: ${r ? `HTTP ${r.status}` : err}`);
    const after = r && Number(r.headers.get("retry-after"));
    const s = after > 0 ? Math.min(after, 180) : waits[i];
    log(`  ${what}: ${r ? `HTTP ${r.status}` : err}, trying again in ${s}s`);
    await sleep(s * 1000);
  }
}

// one date's regular-season goals, in the goal log's compact form: { games, gm, g } (+ unfinished when a game
// wasn't final). Shootout goals aren't points and are left out.
async function fetchNight(ymd) {
  let j = null;
  if (FIXTURES) {
    const f = path.join(FIXTURES, `${ymd}.json`);
    if (!fs.existsSync(f)) throw new Error(`no fixture for ${ymd}`);
    j = JSON.parse(fs.readFileSync(f, "utf8"));
  } else {
    j = await nhlJson(`${NHL}/score/${ymd}`, `NHL score ${ymd}`, { games: [] });
  }
  const games = (j.games || []).filter((x) => x.gameDate === ymd && Number(x.gameType) === 2);
  const gm = [], g = [];
  games.forEach((x, i) => {
    gm.push(`${x.awayTeam.abbrev}@${x.homeTeam.abbrev}`);
    for (const goal of x.goals || []) {
      if ((goal.periodDescriptor || {}).periodType === "SO") continue;
      const as = goal.assists || [];
      g.push([i, goal.playerId, as[0] ? as[0].playerId : 0, as[1] ? as[1].playerId : 0, (goal.strength === "pp" ? 1 : 0) + (goal.goalModifier === "empty-net" ? 2 : 0)]);
    }
  });
  const night = { games: games.length, gm, g };
  const unfinished = games.filter((x) => !["OFF", "FINAL"].includes(x.gameState)).length;
  if (unfinished) night.unfinished = unfinished;
  return night;
}

// a stored night's goals the way the other scripts hold them: [{ game, scorer, a1, a2, pp, en }]
const goalsOf = (night) => (night.g || []).map(([i, scorer, a1, a2, f]) => ({ game: night.gm[i], scorer, a1: a1 || null, a2: a2 || null, pp: !!(f & 1), en: !!(f & 2) }));

// a date's hockey season: Oct 2025 .. Jun 2026 -> "2025-26" (2020-21 started in January: still "2020-21")
function seasonOf(ymd) {
  const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7));
  const start = m >= 7 ? y : y - 1;
  return `${start}-${String(start + 1).slice(2)}`;
}

// the nights of a past season, from the daily files (the same nights the Active backfill used)
function dailyDates(season) {
  const dir = fs.existsSync(path.join(DATA, `daily-${season}`)) ? path.join(DATA, `daily-${season}`) : path.join(DATA, "daily");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
    const j = readJson(path.join(dir, f), {});
    const date = j.date || f.slice(0, 10);
    if ((j.season || seasonOf(date)) === season) out.push(date);
  }
  return out;
}

// this season's finished nights, from the nightly files: [{ date, period, rows: { f2PlayerId: { team, name, pts } } }]
// (rows = the Reserve players who scored; Minors and IR are not the bench)
function nightlyNights(season) {
  if (!fs.existsSync(REPORT_DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(REPORT_DIR).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
    const r = readJson(path.join(REPORT_DIR, f), null);
    if (!r || !r.date || seasonOf(r.date) !== season || !(r.period >= 1) || !r.games || (r.notFinal || []).length) continue;
    const rows = {};
    for (const [pid, b] of Object.entries(r.bench || {})) if (b && b.status === "RESERVE" && b.pts > 0) rows[pid] = { team: b.team, name: b.name, pts: b.pts };
    out.push({ date: r.date, period: r.period, rows });
  }
  return out;
}

// the goal log of a season, fetched night by night; nights it already has are kept unless --refetch. Saved as it
// goes, so a run that dies picks up where it stopped.
async function goalLog(season, dates) {
  const file = path.join(GOALS_DIR, `${season}.json`);
  const have = readJson(file, null) || {};
  const out = {
    season, built: have.built || new Date().toISOString(),
    source: "api-web.nhle.com/v1/score/{date}: regular-season games of every night in the data/daily-* files (this season: the nightly files); shootout goals left out",
    format: "nights[date] = { games, gm: ['AWY@HOM', ...], g: [[game index, scorer, a1 or 0, a2 or 0, flags], ...] }; NHL player ids; flags: 1 power play, 2 empty net; unfinished = games that weren't final when it was read",
    nights: (!REFETCH && have.nights) || {},
  };
  const need = dates.filter((d) => !out.nights[d]);
  const save = () => {
    out.built = new Date().toISOString();
    const sorted = {};
    for (const d of Object.keys(out.nights).sort()) sorted[d] = out.nights[d];
    out.nights = sorted;
    fs.mkdirSync(GOALS_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
  };
  let i = 0;
  for (const d of need) {
    out.nights[d] = await fetchNight(d);
    if (!FIXTURES) await sleep(400);                          // ~2 a second: the NHL rate-limits faster sweeps
    if (++i % 25 === 0) { log(`  ${season}: ${i}/${need.length} nights read from the NHL`); save(); }
  }
  if (need.length) save();
  return { nights: out.nights, fetched: need.length };
}

// the NHL's skaters for a season: { byId: { id: { n: normalized name, pos: 'F'|'D' } }, byName: { name: [ids] } }
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
async function seasonSkaters(season) {
  const id = `${season.slice(0, 4)}${Number(season.slice(0, 4)) + 1}`;
  let j = null;
  if (FIXTURES) {
    const f = path.join(FIXTURES, `skaters-${season}.json`);
    if (!fs.existsSync(f)) return null;
    j = JSON.parse(fs.readFileSync(f, "utf8"));
  } else {
    try { j = await nhlJson(`${NHL_STATS}/skater/summary?limit=-1&cayenneExp=${encodeURIComponent(`seasonId=${id} and gameTypeId=2`)}`, `NHL skaters ${season}`); }
    catch (e) { log(`  ${season}: NHL skater list unavailable (${e.message}); ids not checked`); return null; }
  }
  const byId = {}, byName = {};
  for (const p of j.data || []) {
    const n = norm(p.skaterFullName), pos = p.positionCode === "D" ? "D" : "F";
    byId[p.playerId] = { n, pos };
    (byName[n] = byName[n] || []).push(p.playerId);
  }
  return { byId, byName };
}

// a season's NHL id for every player who sat on a Reserve in it. Start from the stints file, apply the swaps the
// Active backfill already made for that season, then check each against the NHL's skater list: his own id when
// it's a skater of that name and position that season, otherwise the one skater who is. A benched player who
// never dressed that season isn't in the list at all: he keeps what he has and can't have scored.
function benchIds(stints, players, sk, earlier) {
  const ids = {}, fixes = [];
  const sat = new Set();
  for (const byCode of Object.values(stints || {})) for (const list of Object.values(byCode)) for (const pid of list) sat.add(pid);
  const swapped = {};
  for (const f of earlier || []) if (f && f.pid && f.nhl) swapped[f.pid] = f.nhl;
  for (const pid of sat) {
    const [name, nhl, pos] = players[pid] || [pid, null, null];
    ids[pid] = swapped[pid] || nhl || null;
    if (!sk) continue;
    const n = norm(name), have = ids[pid] && sk.byId[ids[pid]];
    if (have && have.n === n && (!pos || have.pos === pos)) continue;
    const cands = (sk.byName[n] || []).filter((x) => !pos || sk.byId[x].pos === pos);
    if (cands.length === 1 && cands[0] !== ids[pid]) { fixes.push({ pid, name, f2: ids[pid], nhl: cands[0] }); ids[pid] = cands[0]; }
    else if (!ids[pid]) fixes.push({ pid, name, f2: null, nhl: null, note: cands.length ? "several namesakes" : "not in the NHL's list" });
  }
  return { ids, fixes };
}

const blank = () => ({ pts: 0, g: 0, a1: 0, a2: 0, pp: 0, en: 0, games: {}, pl: {} });

// credit a night's goals through a map of NHL id -> { code, pid }: { CODE: { pts, g, a1, a2, pp, en, games, pl } }
function creditNight(goals, map) {
  const teams = {};
  const credit = (nhl, kind, goal) => {
    const o = map[nhl];
    if (!o) return;
    const t = (teams[o.code] = teams[o.code] || blank());
    const pl = (t.pl[o.pid] = t.pl[o.pid] || [0, 0, 0, 0, 0, goal.game]);  // g, a1, a2, pp, en, game
    t.pts += 1;
    if (kind === "G") { t.g += 1; pl[0] += 1; }
    else if (kind === "A1") { t.a1 += 1; pl[1] += 1; }
    else { t.a2 += 1; pl[2] += 1; }
    if (goal.pp) { t.pp += 1; pl[3] += 1; }
    if (goal.en) { t.en += 1; pl[4] += 1; }
    t.games[goal.game] = (t.games[goal.game] || 0) + 1;
  };
  for (const goal of goals) {
    credit(goal.scorer, "G", goal);
    if (goal.a1) credit(goal.a1, "A1", goal);
    if (goal.a2) credit(goal.a2, "A2", goal);
  }
  return teams;
}

// period -> NHL id -> { code, pid }, from stints[period][CODE] = [pid | [pid, ...], ...]
function ownership(stints, ids) {
  const own = {};
  for (const [rcp, byCode] of Object.entries(stints || {})) {
    const m = (own[rcp] = {});
    for (const [code, list] of Object.entries(byCode)) for (const e of list) { const pid = Array.isArray(e) ? e[0] : e, nhl = ids[pid]; if (nhl) m[nhl] = { code, pid }; }
  }
  return own;
}

// The check: the goal log, credited to the ACTIVE stints with the ids the Active backfill used, against the
// points data/player-nights has for every franchise-night. Reads only.
function activeCheck(season, log_, act, players) {
  const pn = readJson(path.join(PN_DIR, `${season}.json`), null);
  if (!pn || !pn.nights) return { compared: 0, differ: 0, off: [], note: "no data/player-nights file for this season: not checked" };
  const ids = {};
  for (const [pid, p] of Object.entries(players)) ids[pid] = p[1] || null;
  for (const f of pn.idFixes || []) if (f && f.pid && f.nhl) ids[f.pid] = f.nhl;
  const own = ownership(act.stints, ids);
  const off = [];
  let compared = 0;
  for (const [date, was] of Object.entries(pn.nights)) {
    const night = log_[date];
    if (!night) { off.push({ date, note: "night missing from the goal log" }); continue; }
    const now = creditNight(goalsOf(night), own[String(was.p)] || {});
    for (const code of new Set([...Object.keys(was.t || {}), ...Object.keys(now)])) {
      const a = ((was.t || {})[code] || {}).pts || 0, b = (now[code] || {}).pts || 0;
      compared += 1;
      if (a !== b) off.push({ date, code, playerNights: a, goalLog: b });
    }
  }
  return { compared, differ: off.length, off: off.slice(0, 200) };              // the list is capped; differ is the count
}

async function buildSeason(season, res, act, resPlayers, actPlayers) {
  const rcps = act.rcps || [];
  const periodOf = (ymd) => (rcps.find((r) => r.start <= ymd && ymd <= r.end) || {}).n || null;
  const dates = dailyDates(season).filter((d) => periodOf(d));
  if (!dates.length) { log(`${season}: no daily files with a period, skipped`); return null; }
  const { nights: gl, fetched } = await goalLog(season, dates);
  const pn = readJson(path.join(PN_DIR, `${season}.json`), null);
  const { ids, fixes } = benchIds(res.stints, resPlayers, await seasonSkaters(season), pn && pn.idFixes);
  for (const f of fixes.filter((x) => x.nhl)) log(`  ${season}: ${f.name} NHL id ${f.f2} -> ${f.nhl}`);
  const own = ownership(res.stints, ids);
  const nights = {}, names = {}, unfinished = [];
  for (const d of dates) {
    const night = gl[d], period = periodOf(d);
    const t = creditNight(goalsOf(night), own[String(period)] || {});
    for (const x of Object.values(t)) for (const pid of Object.keys(x.pl)) names[pid] = (resPlayers[pid] || [pid])[0];
    if (night.unfinished) unfinished.push({ date: d, unfinished: night.unfinished });
    nights[d] = { p: period, t };
  }
  // benched players without an id can't be credited: say how many stints that is
  let noId = 0;
  for (const byCode of Object.values(res.stints || {})) for (const list of Object.values(byCode)) for (const pid of list) if (!ids[pid]) noId += 1;
  const active = activeCheck(season, gl, act, actPlayers);
  return {
    season, built: new Date().toISOString(), fetched,
    source: "data/reserve-stints.json (who sat on whose Reserve each period) x data/nhl-goals (what he scored each night)",
    format: "nights[date] = { p: period, t: { CODE: { pts, g, a1, a2, pp, en, games: { 'AWY@HOM': pts }, pl: { f2PlayerId: [g, a1, a2, pp, en, 'AWY@HOM'] } } } } (only franchises whose bench scored); names[f2PlayerId]",
    idFixes: fixes, nights, names,
    check: { active, unfinished, stintsWithoutId: noId },
  };
}

// This season: the bench file is built from the nightly files' own Reserve rows, so it can't disagree with them
// about who was benched or for whom; the goal log only adds each man's goals, assists and game.
async function buildCurrent(season) {
  const days = nightlyNights(season);
  if (!days.length) { log(`${season}: no finished nightly files, skipped`); return null; }
  const { nights: gl, fetched } = await goalLog(season, days.map((d) => d.date));
  const nhlIds = readJson(path.join(DATA, "nhl-ids.json"), {});
  const nights = {}, names = {}, rows = [], unfinished = [];
  let checked = 0;
  for (const d of days) {
    const night = gl[d.date], map = {};
    for (const [pid, b] of Object.entries(d.rows)) { const nhl = nhlIds[pid]; if (nhl) map[nhl] = { code: b.team, pid }; }
    const t = creditNight(goalsOf(night), map);
    for (const [pid, b] of Object.entries(d.rows)) {
      const pl = ((t[b.team] || {}).pl || {})[pid];
      const got = pl ? pl[0] + pl[1] + pl[2] : 0;
      checked += 1;
      names[pid] = b.name;
      if (got !== b.pts) rows.push({ date: d.date, pid, name: b.name, nightly: b.pts, goalLog: got, note: nhlIds[pid] ? undefined : "no NHL id in data/nhl-ids.json" });
    }
    if (night.unfinished) unfinished.push({ date: d.date, unfinished: night.unfinished });
    nights[d.date] = { p: d.period, t };
  }
  return {
    season, built: new Date().toISOString(), fetched, current: true,
    source: "data/nightly-report/*.json (the Reserve players who scored each night) x data/nhl-goals (their goals, assists and game)",
    format: "as the past seasons' files, but t is keyed by F2 TEAM ID (the nightly files' own key), not by franchise code",
    idFixes: [], nights, names,
    check: { rows, rowsChecked: checked, unfinished },
  };
}

// the seasons the nightly files cover
function nightlySeasons() {
  if (!fs.existsSync(REPORT_DIR)) return [];
  return [...new Set(fs.readdirSync(REPORT_DIR).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).map((x) => seasonOf(x.slice(0, 10))))];
}

(async () => {
  const res = JSON.parse(fs.readFileSync(path.join(DATA, "reserve-stints.json"), "utf8"));
  const act = JSON.parse(fs.readFileSync(path.join(DATA, "active-stints.json"), "utf8"));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const past = Object.keys(res.seasons).sort();
  const current = nightlySeasons().filter((s) => !past.includes(s)).sort();
  const seasons = [...past, ...current].filter((s) => !ONLY || s === ONLY);
  if (ONLY && !seasons.length) throw new Error(`no season ${ONLY}`);
  let off = 0, read = 0;
  for (const season of seasons) {
    const f = path.join(OUT_DIR, `${season}.json`);
    if (fs.existsSync(f) && !FORCE && !ONLY) { log(`${season}: already built`); continue; }
    log(`${season}: building`);
    const isCurrent = !past.includes(season);
    const out = isCurrent ? await buildCurrent(season) : await buildSeason(season, res.seasons[season], act.seasons[season] || {}, res.players, act.players);
    if (!out) continue;
    fs.writeFileSync(f, JSON.stringify(out));
    read += out.fetched;
    const all = Object.values(out.nights);
    const n = all.length, c = out.check;
    const pts = all.reduce((s, x) => s + Object.values(x.t).reduce((a, t) => a + t.pts, 0), 0);
    if (isCurrent) {
      log(`${season}: ${n} nights, ${pts} bench points; ${c.rows.length} of ${c.rowsChecked} benched scorers off the nightly files${c.unfinished.length ? `, ${c.unfinished.length} nights with unfinished games` : ""}`);
      for (const x of c.rows.slice(0, 15)) log(`    ${x.date} ${x.name}: nightly ${x.nightly}, goal log ${x.goalLog}${x.note ? ` (${x.note})` : ""}`);
      off += c.rows.length;
    } else {
      const a = c.active;
      log(`${season}: ${n} nights, ${pts} bench points; goal log vs player-nights: ${a.note || `${a.differ} of ${a.compared} franchise-nights differ`}; ${c.stintsWithoutId} Reserve stints without an NHL id${c.unfinished.length ? `; ${c.unfinished.length} nights with unfinished games` : ""}`);
      for (const x of a.off.slice(0, 15)) log(`    ${x.date} ${x.code || ""}: ${x.note || `player-nights ${x.playerNights}, goal log ${x.goalLog}`}`);
      for (const x of out.idFixes.filter((y) => !y.nhl).slice(0, 15)) log(`    no NHL id for ${x.name} (${x.note})`);
      off += a.differ;
    }
  }
  log(`${read} nights read from the NHL. ${off ? `Done, ${off} to look at (listed in each file's check).` : "Done."}`);
})().catch((e) => { console.error("FAILED:", e.message); process.exitCode = 1; });
