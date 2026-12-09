// ============================================================
// NIGHTLY REPORT: who scored, who left points on the bench
// ============================================================
// For one night's NHL games (default: yesterday, Pacific), per franchise:
// Each night's file also lists every Active player who scored (players: { fantraxId: { team, name, pts, g, a1,
// a2, pp, en, game } }), which records.js uses for player records, milestones and the night records, and each
// franchise's Active points per NHL game (teams[id].games: { "AWY@HOM": pts }, for "most points from one
// game"); and every non-Active rostered player who scored
// (bench: { fantraxId: { team, name, status, pts, game } }), which the projection report (Lisa's Sunday F2 stats
// department post) uses for the optimal lineup and the bench records use for what a franchise left on its Reserve
// (the game since 2026-12-08; src/bench-nights-backfill.js supplies it for the earlier nights).
//
//   TR         points by EVERY rostered player (Active + Reserve + Minors; prospects sit in Minors)
//   AR         points by Active players (what actually counts)
//   Rec        AR / TR
// and, of the Scored points:
//   G, A1 (primary assists), A2 (secondary assists), PP% (power-play share), EN% (empty-net share)
// plus the same table for the scoring period to date, summed from the nightly files this job keeps.
//
// Data:
//   NHL   api-web.nhle.com/v1/score/{date}: every goal with its scorer, assists IN ORDER (first =
//         primary), strength (ev/pp/sh) and goalModifier (empty-net). Shootout goals are skipped.
//   F2    the roster for the scoring period that date belongs to (what scoring itself uses), and each
//         player's NHL id from /api/players/{id}, cached in data/nhl-ids.json (only new players are looked up).
//
// Usage:
//   node src/nightly-report.js                    # yesterday, post to Slack
//   node src/nightly-report.js --date 2026-10-07  # a specific night
//   node src/nightly-report.js --backfill         # every night from the season's first period to yesterday
//                                                 # (writes the nightly files; posts only the last night)
//   node src/nightly-report.js --no-slack         # print only
//
// Env:
//   F2_BASE, F2_USER, F2_PASSWORD     sparkypool.ca sign-in (same as the janitor)
//   SLACK_BOT_TOKEN, SLACK_CHANNEL    bot token (needs chat:write.customize) and where to post
//   SLACK_USERNAME                    default "Lisa Turtle"
//   SLACK_ICON                        emoji or image URL; default ":nail_care:"
//   NIGHTLY_REPORT_DIR                default data/nightly-report
//   NHL_ID_CACHE                      default data/nhl-ids.json
// ============================================================

const chat = require("./chat");
const fs = require("fs");
const path = require("path");

const ARGS = process.argv.slice(2);
const arg = (k) => { const i = ARGS.indexOf(k); return i >= 0 ? ARGS[i + 1] : null; };
const NO_SLACK = ARGS.includes("--no-slack");
const BACKFILL = ARGS.includes("--backfill");
const TZ = "America/Vancouver";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`Missing env ${k}`); process.exit(2); } return v; };
const F2_BASE = need("F2_BASE").replace(/\/+$/, "");
const F2_USER = need("F2_USER");
const F2_PASSWORD = need("F2_PASSWORD");
const SLACK_TOKEN = process.env.SLACK_BOT_TOKEN || "";
const SLACK_CHANNEL = process.env.SLACK_CHANNEL || "";
const SLACK_USERNAME = process.env.SLACK_USERNAME || "Lisa Turtle";
const SLACK_ICON = process.env.SLACK_ICON || ":nail_care:";
const ROOT = path.join(__dirname, "..");
const REPORT_DIR = process.env.NIGHTLY_REPORT_DIR || path.join(ROOT, "data", "nightly-report");
const ID_CACHE = process.env.NHL_ID_CACHE || path.join(ROOT, "data", "nhl-ids.json");
const NHL = "https://api-web.nhle.com/v1";

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- dates -------------------------------------------------------------------------
function ymdInTz(d, tz = TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function addDays(ymd, n) {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const yesterday = () => addDays(ymdInTz(new Date()), -1);
const pretty = (ymd) => new Date(ymd + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

// ---- F2 -------------------------------------------------------------------------------
const jar = {};
const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");

async function f2Login() {
  const r = await fetch(`${F2_BASE}/door`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
    body: new URLSearchParams({ name: F2_USER, password: F2_PASSWORD }).toString(),
    redirect: "manual",
  });
  const list = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie") || ""];
  for (const c of list) { const m = String(c).match(/^\s*([^=;\s]+)=([^;]*)/); if (m) jar[m[1]] = m[2]; }
  if (!Object.keys(jar).length) throw new Error(`F2 sign-in failed (HTTP ${r.status})`);
}

async function f2(p) {
  const r = await fetch(F2_BASE + p, { headers: { Cookie: cookie() } });
  const ct = r.headers.get("content-type") || "";
  if (!r.ok || !ct.includes("json")) throw new Error(`F2 ${p}: HTTP ${r.status}`);
  return r.json();
}

// the period a date's games score in (F2's own rule: a period runs start_date..end_date)
function periodFor(league, ymd) {
  return (league.rcps || []).find((r) => r.number >= 1 && r.start_date <= ymd && ymd <= r.end_date) || null;
}

// rosters for a period: { nhlId: { team, teamName, status, name } }
const rosterCache = {};
async function ownership(league, period, ids) {
  if (rosterCache[period.number]) return rosterCache[period.number];
  const own = {};
  const missing = [];
  for (const t of league.teams) {
    const r = await f2(`/api/teams/${t.id}/roster?rcp=${period.number}`);
    for (const p of r.players || []) {
      if (!ids[p.id]) missing.push(p.id);
      own[p.id] = { team: t.id, teamName: t.name, franchise: t.franchise, status: p.status, name: p.name };
    }
  }
  // NHL ids for players we haven't seen: one lookup each, then cached for good
  for (const fid of [...new Set(missing)]) {
    try {
      const d = await f2(`/api/players/${fid}`);
      ids[fid] = d.nhl_id || null;
    } catch (e) { ids[fid] = null; log(`  no NHL id for ${fid}: ${e.message}`); }
    await sleep(100);
  }
  const byNhl = {};
  for (const [fid, o] of Object.entries(own)) if (ids[fid]) byNhl[ids[fid]] = { ...o, fantraxId: fid };
  rosterCache[period.number] = byNhl;
  return byNhl;
}

// ---- NHL ------------------------------------------------------------------------------------
// the NHL answers 429 when it's asked too fast (a --backfill makes a few hundred calls): wait and ask again,
// longer each time (its Retry-After when it gives one), and the same for a passing 5xx or network error
async function nhlJson(url, what) {
  const waits = [5, 15, 30, 60, 90];
  for (let i = 0; ; i++) {
    let r = null, err = null;
    try { r = await fetch(url); } catch (e) { err = e.message; }
    if (r && r.ok) return r.json();
    const retry = !r || r.status === 429 || r.status >= 500;
    if (!retry || i >= waits.length) throw new Error(`${what}: ${r ? `HTTP ${r.status}` : err}`);
    const after = r && Number(r.headers.get("retry-after"));
    const s = after > 0 ? Math.min(after, 120) : waits[i];
    log(`  ${what}: ${r ? `HTTP ${r.status}` : err}, trying again in ${s}s`);
    await sleep(s * 1000);
  }
}

async function nightGoals(ymd) {
  const j = await nhlJson(`${NHL}/score/${ymd}`, `NHL score ${ymd}`);
  const games = (j.games || []).filter((g) => g.gameDate === ymd);
  const notFinal = games.filter((g) => !["OFF", "FINAL"].includes(g.gameState));
  const goals = [];
  for (const g of games) {
    for (const goal of g.goals || []) {
      if ((goal.periodDescriptor || {}).periodType === "SO") continue;      // shootout goals aren't points
      goals.push({
        game: `${g.awayTeam.abbrev}@${g.homeTeam.abbrev}`,
        scorer: goal.playerId,
        a1: (goal.assists || [])[0] ? goal.assists[0].playerId : null,
        a2: (goal.assists || [])[1] ? goal.assists[1].playerId : null,
        pp: goal.strength === "pp",
        en: goal.goalModifier === "empty-net",
      });
    }
  }
  return { games: games.length, ids: games.filter((g) => ["OFF", "FINAL"].includes(g.gameState)).map((g) => g.id), notFinal: notFinal.map((g) => `${g.awayTeam.abbrev}@${g.homeTeam.abbrev} (${g.gameState})`), goals };
}

// skaters who played tonight (every finished game's box score): Set of NHL player ids. The league has no
// goalie slots, so goalies are left out. This is the GP that F2 counts for a period (one per game played).
async function nightSkaters(ids) {
  const played = new Set();
  for (const id of ids) {
    const b = (await nhlJson(`${NHL}/gamecenter/${id}/boxscore`, `NHL boxscore ${id}`)).playerByGameStats || {};
    for (const side of [b.awayTeam || {}, b.homeTeam || {}]) {
      for (const p of [...(side.forwards || []), ...(side.defense || [])]) played.add(p.playerId);
    }
    await sleep(BACKFILL ? 300 : 100);
  }
  return played;
}

// ---- tally ------------------------------------------------------------------------------------
// gp: games played by Active skaters (the GP in F2's standings)
const blank = () => ({ eligible: 0, scored: 0, g: 0, a: 0, a1: 0, a2: 0, pp: 0, en: 0, gp: 0, games: {} });

// players: { fantraxId: { team, name, pts, g, a1, a2, pp, en, game } } for every Active player who scored tonight
// (used by records.js for franchise scoring leaders, drafted-player milestones and night records); bench: the same for rostered players who
// scored outside the Active lineup (with their status and the game they played in), for the projection report's
// optimal lineup and the bench records. A bench point never touches the Active numbers: it's counted in eligible,
// noted on the bench row, and the tally moves on.
function tally(goals, own, teams, players = {}, bench = {}) {
  const out = Object.fromEntries(teams.map((t) => [t.id, blank()]));
  const credit = (nhlId, kind, goal) => {
    const o = own[nhlId];
    if (!o || !out[o.team]) return;
    const t = out[o.team];
    t.eligible += 1;
    if (o.status !== "ACTIVE") {
      const b = (bench[o.fantraxId] = bench[o.fantraxId] || { team: o.team, name: o.name, status: o.status, pts: 0, game: goal.game });
      b.pts += 1;
      return;
    }
    t.scored += 1;
    const pl = (players[o.fantraxId] = players[o.fantraxId] || { team: o.team, name: o.name, pts: 0, g: 0, a1: 0, a2: 0, pp: 0, en: 0, game: goal.game });
    pl.pts += 1;
    if (kind === "G") { t.g += 1; pl.g += 1; }
    else { t.a += 1; if (kind === "A1") { t.a1 += 1; pl.a1 += 1; } else { t.a2 += 1; pl.a2 += 1; } }
    if (goal.pp) { t.pp += 1; pl.pp += 1; }
    if (goal.en) { t.en += 1; pl.en += 1; }
    t.games[goal.game] = (t.games[goal.game] || 0) + 1;
  };
  for (const goal of goals) {
    credit(goal.scorer, "G", goal);
    if (goal.a1) credit(goal.a1, "A1", goal);
    if (goal.a2) credit(goal.a2, "A2", goal);
  }
  return out;
}

function add(into, from) { for (const k of Object.keys(into)) if (typeof into[k] === "number") into[k] += from[k] || 0; return into; }

// ---- one night ---------------------------------------------------------------------------------
async function runNight(league, ymd, ids) {
  const period = periodFor(league, ymd);
  if (!period) return { date: ymd, skipped: "no scoring period that day" };
  const night = await nightGoals(ymd);
  if (!night.games) return { date: ymd, period: period.number, games: 0, teams: {} };
  const own = await ownership(league, period, ids);
  const players = {};
  const bench = {};
  const teams = tally(night.goals, own, league.teams, players, bench);
  for (const nhlId of await nightSkaters(night.ids)) {
    const o = own[nhlId];
    if (o && o.status === "ACTIVE" && teams[o.team]) teams[o.team].gp += 1;
  }
  const rec = { date: ymd, period: period.number, games: night.games, goals: night.goals.length, notFinal: night.notFinal, teams, players, bench };
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, `${ymd}.json`), JSON.stringify(rec, null, 2));
  return rec;
}

// Totals for the scoring period the night belongs to, from its first night up to this one, summed from
// the nightly files this job keeps (a period's nights all carry its number).
function periodToDate(league, rec) {
  const totals = Object.fromEntries(league.teams.map((t) => [t.id, blank()]));
  let nights = 0;
  for (const f of fs.existsSync(REPORT_DIR) ? fs.readdirSync(REPORT_DIR) : []) {
    const ymd = f.replace(/\.json$/, "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || ymd > rec.date) continue;
    const r = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, f), "utf8"));
    if (!r.teams || !r.games || r.period !== rec.period) continue;
    nights += 1;
    for (const [tid, t] of Object.entries(r.teams)) if (totals[tid]) add(totals[tid], t);
  }
  return { nights, totals };
}

// ---- Slack ----------------------------------------------------------------------------------------
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "-");

// Phones: Slack code blocks wrap instead of scrolling, and a phone fits ~30 monospace characters.
// One table, so A (= A1 + A2) and Prim (= G + A1) are left out: both are sums of columns shown.
// Fits a phone: ~29 characters wide, ~30 if a two-week period pushes TR into 3 digits.
const COLS = [
  ["TR", (t) => t.eligible],
  ["AR", (t) => t.scored],
  ["Rec", (t) => pct(t.scored, t.eligible)],
  ["G", (t) => t.g],
  ["A1", (t) => t.a1],
  ["A2", (t) => t.a2],
  ["PP%", (t) => pct(t.pp, t.scored)],
  ["EN%", (t) => pct(t.en, t.scored)],
];

function table(teams, rows, cols) {
  const head = ["", ...cols.map(([h]) => h)];
  const lines = rows.map(([tid, t]) => [(teams.find((x) => x.id === tid) || {}).short || tid, ...cols.map(([, f]) => f(t))].map(String));
  const all = [head, ...lines];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  return all.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join(" ")).join("\n");
}

// the line break after the opening fence keeps Slack from trimming the header row's leading spaces
const block = (teams, rows, cols) => "```\n" + table(teams, rows, cols) + "\n```";
const sortRows = (obj) => Object.entries(obj).sort((a, b) => b[1].scored - a[1].scored || b[1].eligible - a[1].eligible);

function compose(league, rec, std) {
  const teams = league.teams.map((t) => ({ id: t.id, short: initialism(t) }));
  const out = [];
  if (!rec.games) return `*Nightly report: ${pretty(rec.date)}*\nNo NHL games.`;
  out.push(`*Nightly report: ${pretty(rec.date)}*\n${rec.games} game${rec.games === 1 ? "" : "s"} · ${rec.goals} goals · Period ${rec.period}`);
  if ((rec.notFinal || []).length) out.push(`:warning: not final yet: ${rec.notFinal.join(", ")}`);
  const night = sortRows(rec.teams);
  out.push(block(teams, night, COLS));
  if (std.nights > 1) {
    out.push(`\n*Period ${rec.period} to date*`);
    out.push(block(teams, sortRows(std.totals), COLS));
  }
  out.push("_TR: points by everyone rostered (incl. Minors). AR: Active only. Rec: AR / TR. A1 / A2: primary / secondary assists. PP% / EN%: share of AR points._");
  return out.join("\n");
}

// League convention: 3-letter initialism starting with the owner's first initial (BEW, PWN, ...).
// F2's short_name is the owner's nickname, so map franchise -> code here, overridable by env.
const CODES = Object.assign({ brian: "BEW", chris: "PWN", graeme: "GDD", jason: "JGC", matt: "MPP", richie: "RMS" },
  JSON.parse(process.env.FRANCHISE_CODES || "{}"));
function initialism(t) { return CODES[t.franchise] || (t.name || t.id).slice(0, 3).toUpperCase(); }

async function slack(text) {
  // Sparky chat when CHAT_WEBHOOK_URL is set, else Slack (src/chat.js)
  if (NO_SLACK || !chat.configured()) { log("(not posting)"); return; }
  await chat.post(text, { username: SLACK_USERNAME, icon: SLACK_ICON });
  log(`Posted to ${chat.where()}.`);
  return;
}

// ---- main ----------------------------------------------------------------------------------------
(async () => {
  await f2Login();
  const league = await f2("/api/league");
  const ids = fs.existsSync(ID_CACHE) ? JSON.parse(fs.readFileSync(ID_CACHE, "utf8")) : {};
  const last = arg("--date") || yesterday();

  let dates = [last];
  if (BACKFILL) {
    const first = (league.rcps || []).filter((r) => r.number >= 1).sort((a, b) => a.number - b.number)[0];
    dates = [];
    for (let d = first.start_date; d <= last; d = addDays(d, 1)) dates.push(d);
  }

  let rec = null;
  for (const d of dates) {
    rec = await runNight(league, d, ids);
    log(`${d}: ${rec.skipped || `${rec.games} games, ${rec.goals || 0} goals`}`);
    await sleep(200);
  }

  fs.mkdirSync(path.dirname(ID_CACHE), { recursive: true });
  fs.writeFileSync(ID_CACHE, JSON.stringify(ids, null, 1));
  const unmapped = Object.entries(ids).filter(([, v]) => !v).map(([k]) => k);
  if (unmapped.length) log(`Players with no NHL id (not counted): ${unmapped.join(", ")}`);

  if (rec.skipped) { log(`Nothing to post: ${rec.skipped}`); return; }
  const text = compose(league, rec, periodToDate(league, rec));
  log("\n" + text);
  await slack(text);
})().catch((e) => { console.error("FAILED:", e.message); process.exitCode = 1; });
