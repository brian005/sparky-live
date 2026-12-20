#!/usr/bin/env node
// Saves a signed-in Fantrax session for the janitor (src/f1-replicate.js) as the FANTRAX_COOKIES secret.
//
// Why (Nov 24 2026): since Nov 23 PM Fantrax shows a captcha challenge when the janitor signs in from a
// GitHub runner. The janitor must not try to get past a captcha, so a person signs in instead, and the
// session's cookies go straight into the repo secret through `gh secret set`. They never touch the disk or
// the screen. The janitor loads them before it tries the password; when they expire (the first lasted
// Nov 24 - Dec 19) its error says to run this again.
//
// How (Dec 20 2026): Brian's own Chrome, started as a plain browser in a fresh profile, with nothing driving
// it while he signs in. Until Dec 20 this opened Puppeteer's own browser under automation ("Chrome is being
// controlled by automated test software"), and Fantrax's reCAPTCHA wouldn't let him through it: a browser that
// says it's automated is what a captcha is there to stop, so this script doesn't try to look like anything
// else. It watches the tab's address over Chrome's local debugging port (an HTTP list, no attaching), and only
// once he has left the login page does it connect, check the session and read the cookies.
//
// Run from the repo:  node src/fantrax-cookie.js            (needs gh signed in, and npm ci done)
// Options:            --repo owner/name   (default brian005/sparky-live)
//                     --chrome <path>     Chrome's chrome.exe, if it isn't in the usual places
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const puppeteer = require("puppeteer");

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const REPO = opt("--repo", "brian005/sparky-live");
const LEAGUE = process.env.FANTRAX_LEAGUE_ID || "4lg9i7kvmo319aqr";
const FX = "https://www.fantrax.com";
const PORT = 9333;
const WAIT_MIN = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const given = opt("--chrome", "");
  const cands = given ? [given] : [
    path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ];
  return cands.find((p) => p && fs.existsSync(p));
}

async function getJson(url) {
  try { const r = await fetch(url); return r.ok ? await r.json() : null; } catch (_) { return null; }
}

async function signedIn(page) {
  const r = await page.evaluate(async (url) => {
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
        body: JSON.stringify({ msgs: [{ method: "getTeamRosterInfo", data: {} }], uiv: 3, refUrl: location.href, dt: 0, at: 0 }) });
      return await res.text();
    } catch (e) { return ""; }
  }, `/fxpa/req?leagueId=${LEAGUE}`).catch(() => "");
  try {
    const o = JSON.parse(r);
    const resp = (o.responses || [])[0] || {};
    return !o.pageError && !resp.pageError && !!resp.data;
  } catch (_) { return false; }
}

(async () => {
  const chrome = findChrome();
  if (!chrome) { console.error("Couldn't find Chrome. Run it again with --chrome \"<path to chrome.exe>\"."); process.exitCode = 1; return; }
  if (await getJson(`http://127.0.0.1:${PORT}/json/version`)) { console.error(`Something is already using port ${PORT}; close it and run this again.`); process.exitCode = 1; return; }

  // a throwaway profile: Chrome only opens a debugging port on a profile that isn't your everyday one
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fantrax-signin-"));
  const proc = spawn(chrome, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", `${FX}/login`], { stdio: "ignore", detached: false });
  let browser;
  try {
    let ver = null;
    for (let i = 0; i < 40 && !ver; i++) { await sleep(500); ver = await getJson(`http://127.0.0.1:${PORT}/json/version`); }
    if (!ver) { console.error("Chrome didn't start."); process.exitCode = 1; return; }
    console.log(`Sign in to Fantrax in the Chrome window that just opened (you have ${WAIT_MIN} minutes). Nothing is driving it: it's an ordinary Chrome window. Leave it alone once you're in.`);

    const until = Date.now() + WAIT_MIN * 60000;
    let ok = false;
    while (Date.now() < until && !ok) {
      await sleep(3000);
      const tabs = (await getJson(`http://127.0.0.1:${PORT}/json/list`)) || [];
      if (!tabs.length && proc.exitCode !== null) break;                               // window closed
      if (!tabs.some((t) => t.type === "page" && /fantrax\.com/.test(t.url) && !/\/login/.test(t.url))) continue;
      browser = browser || await puppeteer.connect({ browserWSEndpoint: ver.webSocketDebuggerUrl, defaultViewport: null });
      for (const page of await browser.pages()) {
        if (/fantrax\.com/.test(page.url()) && !/\/login/.test(page.url()) && await signedIn(page)) { ok = true; break; }
      }
    }
    if (!ok) { console.error(`Not signed in after ${WAIT_MIN} minutes (or the window was closed); nothing saved.`); process.exitCode = 1; return; }

    const cdp = await browser.target().createCDPSession();
    const { cookies } = await cdp.send("Storage.getCookies");
    const jar = cookies
      .filter((c) => /fantrax\.com$/.test(String(c.domain).replace(/^\./, "")))
      // a session cookie (expires -1) goes without expires: set back with -1 it would arrive already expired
      .map(({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({ name, value, domain, path, httpOnly, secure, ...(expires > 0 ? { expires } : {}), ...(sameSite ? { sameSite } : {}) }));
    if (!jar.length) { console.error("No Fantrax cookies found; nothing saved."); process.exitCode = 1; return; }

    const longest = Math.max(...jar.map((c) => c.expires || 0));
    const gh = spawnSync("gh", ["secret", "set", "FANTRAX_COOKIES", "--repo", REPO], { input: JSON.stringify(jar), stdio: ["pipe", "inherit", "inherit"], shell: process.platform === "win32" });
    if (gh.status !== 0) { console.error("gh secret set failed; nothing saved."); process.exitCode = 1; return; }
    console.log(`Saved ${jar.length} Fantrax cookies to ${REPO} as FANTRAX_COOKIES.` +
      (longest > 0 ? ` The longest-lived one expires ${new Date(longest * 1000).toISOString().slice(0, 10)}.` : " They are session cookies with no set expiry."));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { proc.kill(); } catch (_) {}
    await sleep(1000);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
