#!/usr/bin/env bun
/**
 * gemini.ts — ask Gemini from the terminal using your Firefox Google session.
 *
 * Gemini runs in Playwright's headless Chromium (about 30% lighter than
 * headless Firefox); its Google cookies are imported from your Firefox.
 *
 *   gemini.ts "Explain quicksort in two sentences"
 *   echo "summarize: ..." | gemini.ts -
 *   gemini.ts --list                     # recent chats: id + title
 *   gemini.ts --search rust              # filter chats by title
 *   gemini.ts --session c119b56d "and why?"   # ask inside an existing chat
 *   gemini.ts --last "continue that"     # most recent chat
 *   gemini.ts --new "fresh question"     # force a clean chat (default)
 *   gemini.ts --json "What is 2+2?"
 *   gemini.ts --login / --reseed         # session maintenance
 *
 * Dependencies come from Bun's package cache (same as bunx); nothing is
 * installed globally and nothing is written next to this script. If Bun's
 * auto-install is disabled, run once as:
 *
 *   bunx --package playwright -- bun gemini.ts "question"
 *
 * Fresh answers stream to stdout as they arrive. Completion is detected from
 * Gemini's own "Stop response" button (rAF-driven), so the only delay is the
 * model's.
 *
 * Add --server-timeout SEC to keep one headless browser alive between calls
 * (this is on by default, 300s). The first call starts it, later calls reuse
 * it, and it exits after SEC seconds with no request or streamed output.
 * Use --no-server to always start a fresh browser.
 */

import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, chmodSync, rmSync, openSync, writeSync, closeSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
const CACHE_DIR = join(process.env.XDG_CACHE_HOME || join(HOME, ".cache"), "gemini-cli");
const DEFAULT_PROFILE = join(CACHE_DIR, "chromium");
/** Firefox profile used only by --login: you sign in there, then its cookies
 *  are imported into the Chromium profile. */
const LOGIN_PROFILE = join(CACHE_DIR, "firefox");
/** Present once Google cookies have been imported into a Chromium profile. */
const SEED_MARKER = ".gemini-seeded";
const MCP_PROFILE = join(HOME, ".cache", "playwright-mcp-firefox-gemini");
const BROWSER_CACHE = join(HOME, ".cache", "ms-playwright");
const ORIGIN = "https://gemini.google.com";
const NEW_CHAT_URL = `${ORIGIN}/app`;

const STABLE_MS = 300; // fallback only: used when Gemini never showed a Stop button
const ANSWER_TIMEOUT_MS = 180_000;
const DEFAULT_SERVER_TIMEOUT_MS = 300_000;

type Session = { id: string; title: string; url: string };
type ColorMode = "auto" | "always" | "never";

type Options = {
  question: string;
  json: boolean;
  headed: boolean;
  verbose: boolean;
  login: boolean;
  reseed: boolean;
  profile: string;
  executable?: string;
  timeoutMs: number;
  list: boolean;
  search?: string;
  session?: string;
  last: boolean;
  fresh: boolean;
  transcript: boolean;
  stream: boolean;
  color: ColorMode;
  serverTimeoutMs: number;
  serverTimeoutExplicit: boolean;
  serve: boolean;
  noServer: boolean;
  stopServer: boolean;
  clearCache: boolean;
  status: boolean;
  short: boolean;
  markdown: boolean;
  pretty: boolean;
  chatFile?: string;
  cookieSource?: string;
  logSink?: (msg: string) => void;
};

/* ------------------------------------------------------------------ *
 * Colour, in the spirit of rustc: bold red errors, bold yellow
 * warnings, cyan notes, dimmed progress.  Enabled on a TTY (or with
 * --color always) unless NO_COLOR is set, and never when piping.
 * ------------------------------------------------------------------ */

let COLOR_OUT = false;
let COLOR_ERR = false;

function initColor(mode: ColorMode): void {
  if (process.env.NO_COLOR) {
    COLOR_OUT = COLOR_ERR = false;
    return;
  }
  if (mode === "never") {
    COLOR_OUT = COLOR_ERR = false;
    return;
  }
  if (mode === "always") {
    COLOR_OUT = COLOR_ERR = true;
    return;
  }
  COLOR_OUT = !!process.stdout.isTTY;
  COLOR_ERR = !!process.stderr.isTTY;
}

const paint = (on: boolean, code: string, s: string) => (on ? `\u001b[${code}m${s}\u001b[0m` : s);
const dim = (s: string) => paint(COLOR_ERR, "2", s);
const errLabel = (s: string) => paint(COLOR_ERR, "1;31", s);
const warnLabel = (s: string) => paint(COLOR_ERR, "1;33", s);
const noteLabel = (s: string) => paint(COLOR_ERR, "1;36", s);
const outDim = (s: string) => paint(COLOR_OUT, "2", s);
const outBold = (s: string) => paint(COLOR_OUT, "1", s);

function errorMessage(msg: string): string {
  return `${errLabel("error")}: ${msg}`;
}
function warnMessage(msg: string): string {
  return `${warnLabel("warning")}: ${msg}`;
}
function noteMessage(msg: string): string {
  return `${noteLabel("note")}: ${msg}`;
}

function usage(code = 0): never {
  console.log(`gemini.ts — ask Gemini from the terminal

Usage:
  gemini.ts [options] "your question"
  echo "your question" | gemini.ts [options] -

Conversations:
  -l, --list          List recent chats (id<TAB>title) and exit
  -s, --search TEXT   List recent chats whose title matches TEXT and exit
      --session REF   Ask inside an existing chat (id, URL, or title substring)
      --last          Ask inside the most recent chat
      --new           Start a clean chat (default when no --session/--last)
      --transcript    Print the whole conversation so far (with --session/--last,
                      defaults to the most recent chat) and exit

Output:
  -j, --json          Print one JSON object (answer, url, timings...)
      --no-stream     Do not print words while they arrive
      --stream        With --json, stream words to stderr
      --color WHEN    Colour diagnostics: auto (default), always, never
  -m, --markdown      Answers as markdown source instead of plain text
  -P, --pretty        Render markdown in the terminal (glow, else mq-view;
                      override with GEMINI_RENDERER="cmd args")
      --chat-file F   After the call, write "id<TAB>title" of the chat to F

Background browser:
      --server-timeout SEC
                      Keep one headless browser alive; exit after SEC idle
                      seconds (default ${DEFAULT_SERVER_TIMEOUT_MS / 1000})
      --no-server     Ignore any background browser and start a fresh one
      --stop-server   Stop the background browser for this profile and exit
      --clear-cache   Delete the cached chat list used for title lookups
      --status        Show background-browser and cache status, then exit
      --short         With --status: one line, "<idle left> · <memory>"

Other:
      --headed        Show the browser window
      --login         Sign in to Google in a Firefox window, then import that
                      session into Chromium, exit
      --reseed        Re-import Google cookies from Firefox (your Firefox profiles,
                      the MCP profile, or the --login profile), exit
  -p, --profile DIR   Chromium profile directory (default: ${DEFAULT_PROFILE})
  -e, --executable P  Chromium executable (default: Playwright's headless Chromium,
                      downloaded on first use)
  -t, --timeout SEC   Answer timeout in seconds (default: 180)
  -v, --verbose       Progress + timings on stderr
  -h, --help          Show this help

Exit codes: 0 ok, 1 error, 2 Gemini replied with an error message.`);
  process.exit(code);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    question: "",
    json: false,
    headed: false,
    verbose: false,
    login: false,
    reseed: false,
    profile: process.env.GEMINI_PROFILE || DEFAULT_PROFILE,
    executable: process.env.GEMINI_CHROMIUM,
    timeoutMs: ANSWER_TIMEOUT_MS,
    list: false,
    last: false,
    fresh: false,
    transcript: false,
    stream: true,
    color: "auto",
    serverTimeoutMs: DEFAULT_SERVER_TIMEOUT_MS,
    serverTimeoutExplicit: false,
    serve: false,
    noServer: false,
    stopServer: false,
    clearCache: false,
    status: false,
    short: false,
    markdown: false,
    pretty: false,
  };
  const parts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h": case "--help": usage(0);
      case "-j": case "--json": opts.json = true; break;
      case "-l": case "--list": opts.list = true; break;
      case "-s": case "--search": opts.search = argv[++i] ?? usage(1); break;
      case "--session": opts.session = argv[++i] ?? usage(1); break;
      case "--last": opts.last = true; break;
      case "--new": opts.fresh = true; break;
      case "--transcript": case "--dump": opts.transcript = true; break;
      case "--stream": opts.stream = true; break;
      case "--no-stream": opts.stream = false; break;
      case "--color": {
        const mode = (argv[++i] ?? "").toLowerCase();
        if (mode !== "auto" && mode !== "always" && mode !== "never") usage(1);
        opts.color = mode as ColorMode;
        break;
      }
      case "--headed": opts.headed = true; break;
      case "-v": case "--verbose": opts.verbose = true; break;
      case "--login": opts.login = true; break;
      case "--reseed": opts.reseed = true; break;
      case "--server-timeout": {
        const sec = Number(argv[++i]);
        if (!Number.isFinite(sec) || sec < 0) usage(1);
        opts.serverTimeoutMs = Math.round(sec * 1000);
        opts.serverTimeoutExplicit = true;
        break;
      }
      case "--no-server": opts.noServer = true; break;
      case "--stop-server": opts.stopServer = true; break;
      case "--clear-cache": opts.clearCache = true; break;
      case "--status": opts.status = true; break;
      case "--short": opts.short = true; break;
      case "-m": case "--markdown": opts.markdown = true; break;
      case "-P": case "--pretty": opts.pretty = opts.markdown = true; break;
      case "--chat-file": opts.chatFile = argv[++i] ?? usage(1); break;
      case "--": parts.push(...argv.slice(i + 1)); i = argv.length; break;
      case "--serve": opts.serve = true; break;
      case "-p": case "--profile": opts.profile = argv[++i] ?? usage(1); break;
      case "-e": case "--executable": opts.executable = argv[++i] ?? usage(1); break;
      case "-t": case "--timeout": opts.timeoutMs = (Number(argv[++i]) || 180) * 1000; break;
      default:
        if (a.startsWith("-") && a !== "-") usage(1);
        parts.push(a);
    }
  }
  opts.question = parts.join(" ").trim();
  if (!opts.question && !opts.login && !opts.reseed && !opts.list && !opts.search && !opts.serve && !opts.stopServer && !opts.clearCache && !opts.status && !opts.transcript) {
    if (!process.stdin.isTTY) opts.question = readFileSync(0, "utf8").trim();
    if (!opts.question && !opts.session && !opts.last) usage(1);
  }
  if (opts.session && (opts.last || opts.fresh)) usage(1);
  // A transcript defaults to the most recent chat.
  if (opts.transcript && !opts.session && !opts.last) opts.last = true;
  if (opts.json && opts.stream) opts.stream = false; // keep stdout valid JSON
  // Rendering needs a terminal; piped output gets the markdown source.
  if (opts.json || !process.stdout.isTTY) opts.pretty = false;
  return opts;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const START = Date.now();
const fmtElapsed = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);
/** stderr, held back while the pretty preview owns the screen (it would be
 *  erased by the next redraw), and flushed when the screen is restored. */
let altScreen = false;
const heldErr: string[] = [];
const errWrite = (s: string) => {
  if (altScreen) heldErr.push(s);
  else process.stderr.write(s);
};
const log = (opts: Options, msg: string) => {
  if (opts.logSink) return opts.logSink(msg);
  if (opts.verbose) errWrite(`${dim("[gemini]")} ${dim(`+${fmtElapsed(Date.now() - START)}`)} ${msg}\n`);
};
/** Human-facing diagnostic on stderr, rustc-style. */
const warn = (msg: string) => errWrite(`${warnMessage(msg)}\n`);
const note = (msg: string) => errWrite(`${noteMessage(msg)}\n`);

/** True when a directory holds a usable Firefox session. */
function hasSession(dir: string): boolean {
  return existsSync(join(dir, "cookies.sqlite")) && existsSync(join(dir, "key4.db"));
}

/** Consistent copy of a live SQLite DB; falls back to raw file + WAL copy. */
function copyCookies(src: string, dst: string): void {
  try {
    const db = new Database(src, { readonly: true });
    db.exec(`VACUUM INTO '${dst.replaceAll("'", "''")}'`);
    db.close();
    return;
  } catch {
    // fall through
  }
  copyFileSync(src, dst);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(src + suffix)) copyFileSync(src + suffix, dst + suffix);
  }
}

/** Count cookies matching a WHERE clause on a throwaway copy (live DBs are often locked). */
function cookieCountWhere(dir: string, where: string): number {
  const tmp = join(tmpdir(), `gemini-count-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
  try {
    copyCookies(join(dir, "cookies.sqlite"), tmp);
    const db = new Database(tmp, { readonly: true });
    const row = db.query(`select count(*) as n from moz_cookies where ${where}`).get() as { n?: number } | null;
    db.close();
    return row?.n ?? 0;
  } catch {
    return -1;
  } finally {
    Bun.spawnSync(["rm", "-f", tmp, tmp + "-wal", tmp + "-shm"]);
  }
}

function hasAuthCookies(dir: string): boolean {
  return cookieCountWhere(dir, "host = '.google.com' and name in ('SID','__Secure-1PSID')") !== 0;
}

/** Firefox profiles from profiles.ini, default first. */
function firefoxProfiles(): string[] {
  const base = join(HOME, ".mozilla", "firefox");
  const ini = join(base, "profiles.ini");
  if (!existsSync(ini)) return [];
  const text = readFileSync(ini, "utf8");
  const defaults = [...text.matchAll(/^Default=(.+)$/gm)].map((m) => m[1].trim());
  const paths = [...text.matchAll(/^Path=(.+)$/gm)].map((m) => m[1].trim());
  return [...new Set([...defaults, ...paths])].map((p) => (p.startsWith("/") ? p : join(base, p)));
}

/** The Firefox profile to take Google cookies from: the first one signed in. */
function cookieSource(): string {
  // A session also open in a running browser goes stale here as soon as that
  // browser rotates its cookies, so the dedicated --login profile comes first.
  const candidates = [process.env.GEMINI_COOKIE_SOURCE, LOGIN_PROFILE, MCP_PROFILE, ...firefoxProfiles()].filter(
    (p): p is string => !!p && hasSession(p)
  );
  // Prefer a source that actually carries Google auth cookies; cookie volume
  // alone is misleading (extra jars can shadow the signed-in partition).
  const source = candidates.find(hasAuthCookies) ?? candidates[0];
  if (!source) {
    throw new Error("No Firefox session found to copy Google cookies from.\nLog into Google in Firefox first, or run: gemini.ts --login");
  }
  return source;
}

/** Google cookies of a Firefox profile, in Playwright's format. */
function firefoxGoogleCookies(dir: string): any[] {
  const tmp = join(tmpdir(), `gemini-cookies-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
  try {
    copyCookies(join(dir, "cookies.sqlite"), tmp);
    const db = new Database(tmp, { readonly: true });
    const rows = db
      .query("select name, value, host, path, expiry, isSecure, isHttpOnly, sameSite from moz_cookies where host like '%google.com'")
      .all() as any[];
    db.close();
    return rows.map((r) => {
      const secure = !!r.isSecure;
      const sameSite = ["None", "Lax", "Strict"][r.sameSite] ?? "Lax";
      return {
        name: r.name,
        value: r.value,
        domain: r.host,
        path: r.path || "/",
        // Newer Firefox stores expiry in milliseconds.
        expires: r.expiry > 1e11 ? Math.floor(r.expiry / 1000) : r.expiry,
        secure,
        httpOnly: !!r.isHttpOnly,
        // Chromium rejects SameSite=None without Secure.
        sameSite: sameSite === "None" && !secure ? "Lax" : sameSite,
      };
    });
  } finally {
    rmSync(tmp, { force: true });
    rmSync(tmp + "-wal", { force: true });
    rmSync(tmp + "-shm", { force: true });
  }
}

/** Replace the context's cookies with the Google cookies from Firefox. */
async function seedCookies(context: any, opts: Options, source = cookieSource(), mark = true): Promise<void> {
  const cookies = firefoxGoogleCookies(source);
  await context.clearCookies();
  await context.addCookies(cookies);
  if (mark) writeFileSync(join(opts.profile, SEED_MARKER), `${source}\n${new Date().toISOString()}\n`, { mode: 0o600 });
  log(opts, `imported ${cookies.length} Google cookies from ${source}`);
}

function ensureProfile(opts: Options): void {
  mkdirSync(opts.profile, { recursive: true, mode: 0o700 });
  chmodSync(opts.profile, 0o700);
}

/** One daemon per profile, addressed by a unix socket in the cache dir. */
function socketPath(profile: string): string {
  if (profile === DEFAULT_PROFILE) return join(CACHE_DIR, "server.sock");
  const h = new Bun.CryptoHasher("sha256").update(profile).digest("hex").slice(0, 12);
  return join(CACHE_DIR, `server-${h}.sock`);
}

/* Startup lock: without it, two clients can start two daemons that fight over
 * the same profile and socket. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireDaemonLock(sock: string): boolean {
  const lock = `${sock}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      try {
        const pid = Number(readFileSync(lock, "utf8").trim());
        if (pid && !pidAlive(pid)) {
          rmSync(lock, { force: true });
          continue;
        }
      } catch {}
      return false;
    }
  }
  return false;
}

function releaseDaemonLock(sock: string): void {
  try {
    rmSync(`${sock}.lock`, { force: true });
  } catch {}
}

function daemonPidFromLock(sock: string): number | null {
  try {
    const pid = Number(readFileSync(`${sock}.lock`, "utf8").trim());
    return pid && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/* --------------------------- status helpers --------------------------- */

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatAge(ms: number): string {
  if (ms < 1000) return "just now";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h ? `${h}h` : "", m ? `${m}m` : "", `${sec}s`].filter(Boolean).join("");
}

function pathSize(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      try {
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) total += statSync(p).size;
      } catch {}
    }
  };
  walk(dir);
  return total;
}

function fileInfo(path: string): { exists: boolean; size: number; ageMs: number } {
  try {
    const s = statSync(path);
    return { exists: true, size: s.size, ageMs: Date.now() - s.mtimeMs };
  } catch {
    return { exists: false, size: 0, ageMs: 0 };
  }
}

function playwrightCacheDir(): string | null {
  try {
    const resolved = decodeURIComponent(import.meta.resolve("playwright").replace(/^file:\/\//, ""));
    return resolved.slice(0, resolved.lastIndexOf("/"));
  } catch {
    return null;
  }
}

/** Memory of a process and all its descendants (the daemon's Firefox tree),
 *  as PSS so pages shared between Firefox processes are not counted twice. */
function processTreeMemory(root: number | null): { bytes: number; processes: number } {
  if (!root) return { bytes: 0, processes: 0 };
  const children = new Map<number, number[]>();
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        const list = children.get(ppid);
        if (list) list.push(Number(name));
        else children.set(ppid, [Number(name)]);
      } catch {}
    }
  } catch {
    return { bytes: 0, processes: 0 };
  }
  let kb = 0;
  let processes = 0;
  const todo = [root];
  while (todo.length) {
    const pid = todo.pop()!;
    todo.push(...(children.get(pid) ?? []));
    let mem = 0;
    try {
      mem = Number(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
    } catch {}
    if (!mem) {
      try {
        mem = Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
      } catch {}
    }
    kb += mem;
    processes++;
  }
  return { bytes: kb * 1024, processes };
}

/** "287s", "4m05s", "busy", "no timeout": time until the daemon exits idle. */
function formatIdleLeft(info: any): string {
  if (!info) return "?";
  if (info.busy) return "busy";
  if (info.idleLeftMs == null || info.idleLeftMs < 0) return "no timeout";
  return `${Math.ceil(info.idleLeftMs / 1000)}s`;
}

function browserPidFor(profile: string): number | null {
  try {
    const out = Bun.spawnSync(["pgrep", "-of", "--", `chrom[^ ]* .*--user-data-dir=${profile}( |$)`], { stdout: "pipe" });
    const pid = Number(out.stdout.toString().trim().split("\n")[0]);
    return pid || null;
  } catch {
    return null;
  }
}

/** Send one request to the daemon and return the first reply frame. */
async function queryDaemon(path: string, req: any, timeoutMs = 4_000): Promise<Frame | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (f: Frame | null) => {
      if (settled) return;
      settled = true;
      resolve(f);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    openFrames(path, (f) => {
      if (f.t === "__closed") return done(null);
      if (f.t === "status" || f.t === "fail") {
        clearTimeout(timer);
        done(f.t === "status" ? f : null);
      }
    })
      .then((s) => {
        try {
          s.write(JSON.stringify(req) + "\n");
        } catch {
          done(null);
        }
      })
      .catch(() => done(null));
  });
}

async function showStatus(opts: Options): Promise<void> {
  const sock = socketPath(opts.profile);
  const running = await canConnect(sock);

  // One line for shell prompts: no sign-in probe, no disk walk.
  if (opts.short) {
    const info = running ? (await queryDaemon(sock, { op: "status", quick: true }, 1_500))?.info : null;
    const mem = processTreeMemory(running ? info?.pid ?? daemonPidFromLock(sock) : null);
    if (opts.json) {
      console.log(JSON.stringify({ running, idleLeftMs: info?.idleLeftMs ?? null, busy: !!info?.busy, memoryBytes: mem.bytes }));
    } else {
      console.log(running ? `${formatIdleLeft(info)} · ${formatBytes(mem.bytes)}` : "off");
    }
    return;
  }

  const daemon = running ? await queryDaemon(sock, { op: "status" }) : null;
  const info = daemon?.info ?? null;
  const lockPid = daemonPidFromLock(sock);
  const memory = processTreeMemory(running ? info?.pid ?? lockPid : null);
  const cache = fileInfo(SESSIONS_CACHE);
  const cached = readSessionCache();
  const profileSize = existsSync(opts.profile) ? pathSize(opts.profile) : 0;

  const data = {
    backgroundBrowser: {
      running,
      pid: info?.pid ?? lockPid,
      uptimeMs: info?.uptimeMs ?? null,
      idleTimeoutMs: info?.idleMs ?? opts.serverTimeoutMs,
      idleLeftMs: info?.idleLeftMs ?? null,
      memoryBytes: memory.bytes,
      memory: formatBytes(memory.bytes),
      processes: memory.processes,
      booted: info?.booted ?? false,
      busy: info?.busy ?? 0,
      signedIn: info?.signedIn ?? null,
      pageUrl: info?.url ?? null,
      browserPid: running ? browserPidFor(opts.profile) : null,
      socket: sock,
    },
    profile: {
      path: opts.profile,
      exists: existsSync(opts.profile),
      seeded: existsSync(join(opts.profile, SEED_MARKER)),
      sizeBytes: profileSize,
      size: formatBytes(profileSize),
    },
    sessionCache: {
      path: SESSIONS_CACHE,
      exists: cache.exists,
      chats: cached.length,
      sizeBytes: cache.size,
      size: formatBytes(cache.size),
      updated: cache.exists ? formatAge(cache.ageMs) : null,
    },
    browserExecutable: opts.executable ?? findChromiumInstall() ?? null,
    playwright: playwrightCacheDir(),
  };

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const b = data.backgroundBrowser;
  const label = (s: string) => outBold(s.padEnd(19));
  console.log(label("background browser"), b.running ? outBold("running") : "stopped");
  if (b.running) {
    console.log(label("  pid"), `${b.pid}${b.browserPid ? ` (chromium ${b.browserPid})` : ""}`);
    if (b.uptimeMs != null) console.log(label("  uptime"), formatDuration(b.uptimeMs));
    const left = formatIdleLeft(info);
    console.log(label("  idle timeout"), `${b.idleTimeoutMs / 1000}s${info ? ` (${left === "busy" ? "paused, busy" : `${left} left`})` : ""}`);
    console.log(label("  memory"), `${b.memory} (${b.processes} processes)`);
    const auth = b.signedIn === true ? ", signed in" : b.signedIn === false ? ", signed out" : "";
    console.log(label("  state"), `${b.booted ? "browser loaded" : "starting"}${b.busy ? ", busy" : ""}${auth}`);
    if (b.pageUrl) console.log(label("  page"), b.pageUrl);
  }
  console.log(label("socket"), b.socket);
  console.log(
    label("profile"),
    `${data.profile.path} (${data.profile.size}${data.profile.seeded ? ", seeded" : ", empty"})`
  );
  console.log(
    label("session cache"),
    data.sessionCache.exists
      ? `${data.sessionCache.chats} chats, ${data.sessionCache.size}, updated ${data.sessionCache.updated}`
      : "empty"
  );
  console.log(label("playwright"), data.playwright ?? "(not cached)");
  console.log(label("chromium"), data.browserExecutable ?? "(not installed yet; downloaded on first use)");
}

/* Session list cached on disk: resolving a title then needs no extra page load. */
const SESSIONS_CACHE = join(CACHE_DIR, "sessions.json");

function readSessionCache(): Session[] {
  try {
    const data = JSON.parse(readFileSync(SESSIONS_CACHE, "utf8"));
    return Array.isArray(data?.sessions) ? data.sessions : [];
  } catch {
    return [];
  }
}

function writeSessionCache(sessions: Session[]): void {
  if (!sessions.length) return;
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    Bun.write(SESSIONS_CACHE, JSON.stringify({ updated: Date.now(), sessions }));
  } catch {}
}

/** Put one chat at the front of the cached list (e.g. a chat just created). */
function upsertSessionCache(chat: Session): void {
  writeSessionCache([chat, ...readSessionCache().filter((s) => s.id !== chat.id)]);
}

/** Id and sidebar title of the chat the page is on. A brand-new chat gets its
 *  title shortly after the first answer, so wait up to `waitMs` for it. */
async function currentChat(page: any, waitMs: number): Promise<{ id: string; title: string } | null> {
  const id = String(page.url()).match(/\/app\/([0-9a-z]+)/i)?.[1];
  if (!id) return null;
  const cached = readSessionCache().find((s) => s.id === id);
  if (cached?.title) return { id, title: cached.title };
  const title: string = await page
    .waitForFunction(
      (id: string) => {
        const a = document.querySelector(`a[href="/app/${id}"]`);
        const t = ((a?.getAttribute("aria-label") || a?.textContent || "") as string).trim().replace(/\s+/g, " ");
        return t || false;
      },
      id,
      { timeout: Math.max(1, waitMs), polling: 200 }
    )
    .then((h: any) => h.jsonValue())
    .catch(() => "");
  if (title) upsertSessionCache({ id, title, url: `${ORIGIN}/app/${id}` });
  return { id, title: title || "" };
}

/** --chat-file: tell a wrapper which chat it is in, as "id<TAB>title". */
function writeChatFile(opts: Options, chat: { id?: string; title?: string } | null | undefined): void {
  if (!opts.chatFile || !chat?.id) return;
  try {
    writeFileSync(opts.chatFile, `${chat.id}\t${(chat.title ?? "").replace(/[\t\n]+/g, " ")}\n`);
  } catch (err: any) {
    warn(`could not write --chat-file: ${err?.message ?? err}`);
  }
}

/** A cached chat whose title matches uniquely, or null if ambiguous/unknown. */
function matchSessionCache(ref: string): Session | null {
  if (/^https?:\/\//i.test(ref) || /^[0-9a-f]{6,}$/i.test(ref)) return null;
  const needle = ref.toLowerCase();
  const hits = readSessionCache().filter((s) => s.title.toLowerCase().includes(needle));
  return hits.length === 1 ? hits[0] : null;
}

/** Playwright's headless Chromium on disk, if it has been downloaded. */
function findChromiumInstall(): string | undefined {
  if (!existsSync(BROWSER_CACHE)) return undefined;
  const rev = readdirSync(BROWSER_CACHE)
    .filter((d) => /^chromium_headless_shell-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0];
  return rev ? join(BROWSER_CACHE, rev) : undefined;
}

/** Run a launch; if Playwright's browser build is missing, download it once and retry. */
async function withBrowserInstalled<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: any) {
    if (!/Executable doesn't exist|playwright install/i.test(String(err?.message))) throw err;
    let version = "";
    try {
      version = JSON.parse(readFileSync(join(playwrightCacheDir() ?? "", "package.json"), "utf8")).version;
    } catch {}
    note(`downloading Playwright's ${what} (one time)...`);
    const r = Bun.spawnSync(
      [process.execPath, "x", "--package", `playwright${version ? `@${version}` : ""}`, "playwright", "install", what],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (r.exitCode !== 0) {
      throw new Error(`Could not download ${what}: ${r.stderr.toString().trim().slice(-300)}\nRun: bunx playwright install ${what}`);
    }
    return await fn();
  }
}

/** Newest Playwright Firefox build present on disk (used by --login). */
function findFirefoxExecutable(): string | undefined {
  if (!existsSync(BROWSER_CACHE)) return undefined;
  const revs = readdirSync(BROWSER_CACHE)
    .filter((d) => /^firefox-\d+$/.test(d))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const rev of revs) {
    const exe = join(BROWSER_CACHE, rev, "firefox", "firefox");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

async function loadPlaywright(opts: Options): Promise<any> {
  try {
    return await import("playwright");
  } catch {
    process.stderr.write(`${dim("[gemini]")} playwright not cached yet, populating bun cache...\n`);
    Bun.spawnSync([process.execPath, "x", "--package", "playwright@1.65.1", "--", "bun", "-e", "0"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      return await import("playwright");
    } catch {
      throw new Error(
        "Playwright is not available.\nRun once with: bunx --package playwright -- bun " + process.argv[1] + ' "question"'
      );
    }
  }
}

async function hasComposer(page: any, timeoutMs = 30_000): Promise<boolean> {
  try {
    await page.getByRole("textbox", { name: "Enter a prompt for Gemini" }).waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

async function loginError(page: any): Promise<Error> {
  const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
  if (/accounts\.google\.com/.test(page.url()) || /sign in/i.test(body)) {
    return new Error("Not signed in to Google. Run: gemini.ts --login  (or --reseed)");
  }
  return new Error(`Gemini UI not ready (url=${page.url()}): ${body}`);
}

async function loadSessions(page: any): Promise<Session[]> {
  await page.waitForSelector('a[href^="/app/"]', { state: "attached", timeout: 15_000 }).catch(() => {});
  const sessions: Session[] = await page.evaluate(() => {
    const seen = new Set<string>();
    const out: any[] = [];
    for (const a of document.querySelectorAll('a[href^="/app/"]')) {
      const href = a.getAttribute("href") || "";
      const m = href.match(/^\/app\/([0-9a-z]+)$/i);
      if (!m) continue;
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        title: ((a.getAttribute("aria-label") || a.textContent || "") as string).trim().replace(/\s+/g, " "),
        url: `https://gemini.google.com/app/${id}`,
      });
    }
    return out;
  });
  writeSessionCache(sessions);
  return sessions;
}

function printSessions(sessions: Session[], opts: Options): void {
  if (opts.json) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  const width = Math.max(...sessions.map((s) => s.id.length), 8);
  for (const s of sessions) console.log(`${outDim(s.id.padEnd(width))}  ${s.title || outDim("(untitled)")}`);
}

type Turn = { role: "user" | "model"; text: string };

/** Every question/answer pair in the current conversation, in order. */
async function readTranscript(page: any, markdown = false): Promise<Turn[]> {
  await page
    .waitForSelector("div.conversation-container", { state: "attached", timeout: 20_000 })
    .catch(() => {});
  if (markdown) await ensureMarkdown(page);
  // Long chats are virtualized: only a window of turns lives in the DOM at a
  // time. Scroll from bottom to top, harvesting each window and merging them
  // into one chronological list before extracting the text.
  return page.evaluate(async (markdown: boolean) => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const md = (window as any).__geminiMd;
    const answerText = (el: any) => (el ? (markdown && md ? md(el) : (el.innerText || "").trim()) : "");
    const containers = () => Array.from(document.querySelectorAll("div.conversation-container"));
    const collapse = (s: string) => (s || "").replace(/\s+/g, " ").trim();

    // Gemini's user-query can hold the question more than once: a screen-reader
    // copy, and a collapsed preview (ending in "…") concatenated with the full
    // text. Recover the full text.
    const ellipsis = /(?:\u2026|\.\.\.)/;
    const clean = (s: string) => {
      let t = (s || "").trim();
      while (/^You said\s+/i.test(t)) t = t.replace(/^You said\s+/i, "").trim();
      const cut = t.search(ellipsis);
      if (cut > 0) {
        const before = collapse(t.slice(0, cut));
        const after = t.slice(cut).replace(/^\s*(?:\u2026|\.\.\.)+\s*/, "").trim();
        if (before && after && collapse(after).startsWith(before)) t = after;
      }
      // Exact duplicate halves (screen-reader + visible copy).
      if (t.length >= 2 && t.length % 2 === 0) {
        const h = t.length / 2;
        if (t.slice(0, h).trim() === t.slice(h).trim()) t = t.slice(0, h).trim();
      }
      return t;
    };

    const readWindow = () =>
      containers()
        .map((c) => {
          const q = clean(((c.querySelector("user-query") as any)?.innerText || "") as string);
          const a = answerText(c.querySelector("model-response message-content"));
          return { q, a };
        })
        .filter((x) => x.q || x.a);

    const scroller = (() => {
      let el: Element | null = containers()[0]?.parentElement ?? null;
      while (el) {
        const cs = getComputedStyle(el);
        if (/(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
        el = el.parentElement;
      }
      return (document.scrollingElement || document.documentElement) as Element;
    })();

    const merged: { q: string; a: string }[] = [];
    const keys = new Set<string>();
    const keyOf = (t: { q: string; a: string }) => `${t.q}\u0000${t.a}`;
    // We scroll upward, so each window is older than the last: overlaps anchor
    // the list and the older turns are prepended, newer tails appended.
    const merge = (win: { q: string; a: string }[]) => {
      if (!win.length) return;
      const ks = win.map(keyOf);
      const firstKnown = ks.findIndex((k) => keys.has(k));
      const split = firstKnown < 0 ? win.length : firstKnown;
      const front: { q: string; a: string }[] = [];
      for (let i = 0; i < split; i++) {
        if (!keys.has(ks[i])) {
          front.push(win[i]);
          keys.add(ks[i]);
        }
      }
      for (const t of front.reverse()) merged.unshift(t);
      for (let i = split; i < win.length; i++) {
        if (!keys.has(ks[i])) {
          merged.push(win[i]);
          keys.add(ks[i]);
        }
      }
    };

    merge(readWindow());
    let guard = 0;
    while (guard++ < 500 && scroller.scrollTop > 0) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight * 0.75);
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await sleep(140);
      merge(readWindow());
    }
    // Settle at the very top so the earliest turns render, then restore.
    for (let i = 0; i < 6; i++) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await sleep(160);
      merge(readWindow());
    }
    scroller.scrollTop = scroller.scrollHeight;

    const out: { role: "user" | "model"; text: string }[] = [];
    for (const t of merged) {
      if (t.q) out.push({ role: "user", text: t.q });
      if (t.a) out.push({ role: "model", text: t.a });
    }
    return out;
  }, markdown);
}

function printTranscript(turns: Turn[], opts: Options, url: string): void {
  if (opts.json) {
    console.log(JSON.stringify({ url, messages: turns }, null, 2));
    return;
  }
  if (opts.pretty) {
    const quote = (s: string) => s.replace(/^/gm, "> ").replace(/^> $/gm, ">");
    const doc = turns
      .map((t) => (t.role === "user" ? `## You\n\n${quote(t.text)}` : `## Gemini\n\n${t.text}\n\n---`))
      .join("\n\n");
    renderMarkdown(doc || "*(empty chat)*");
    return;
  }
  for (const t of turns) {
    const who = t.role === "user" ? outBold("You") : outBold("Gemini");
    process.stdout.write(`${who}${outDim(":")}\n${t.text}\n\n`);
  }
}

function directSessionUrl(ref: string): string | null {
  if (/^https?:\/\//i.test(ref)) {
    const id = ref.match(/\/app\/([0-9a-z]+)/i)?.[1];
    return id ? `${ORIGIN}/app/${id}` : null;
  }
  if (/^[0-9a-f]{6,}$/i.test(ref)) return `${ORIGIN}/app/${ref}`;
  return null;
}

/** Session list, reloading the app once if the sidebar has not rendered yet. */
async function loadSessionsResilient(page: any, opts: Options): Promise<Session[]> {
  // The sidebar's chat list only appears once the account has loaded.
  log(opts, "waiting for account");
  await page
    .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 20_000 })
    .catch(() => {});
  log(opts, "reading chat list");
  let sessions = await loadSessions(page);
  if (sessions.length) {
    log(opts, `found ${sessions.length} chats`);
    return sessions;
  }
  log(opts, "chat list empty; reloading the app");
  if (!String(page.url()).startsWith(ORIGIN)) {
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  } else {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  }
  if (await hasComposer(page)) sessions = await loadSessions(page);
  log(opts, `found ${sessions.length} chats`);
  return sessions;
}

async function resolveSession(page: any, ref: string, opts: Options): Promise<Session> {
  if (/^https?:\/\//i.test(ref)) {
    const id = ref.match(/\/app\/([0-9a-z]+)/i)?.[1];
    if (!id) throw new Error(`Not a Gemini chat URL: ${ref}`);
    return { id, title: "", url: `${ORIGIN}/app/${id}` };
  }
  if (/^[0-9a-f]{6,}$/i.test(ref)) {
    const sessions = await loadSessionsResilient(page, opts);
    const hit = sessions.find((s) => s.id.toLowerCase().startsWith(ref.toLowerCase()));
    return hit ?? { id: ref, title: "", url: `${ORIGIN}/app/${ref}` };
  }
  const cached = matchSessionCache(ref);
  if (cached) {
    log(opts, `matched "${cached.title}" (${cached.id})`);
    return cached;
  }
  log(opts, "loading chat list");
  const sessions = await loadSessionsResilient(page, opts);
  const needle = ref.toLowerCase();
  const hits = sessions.filter((s) => s.title.toLowerCase().includes(needle));
  if (!hits.length) {
    throw new Error(`No recent chat matches "${ref}". Try: gemini.ts --search "${ref}"`);
  }
  if (hits.length > 1) {
    process.stderr.write(`${warnLabel("warning")}: ${hits.length} chats match "${ref}":\n`);
    printSessions(hits, { ...opts, json: false });
    throw new Error("Be more specific, or pass the chat id");
  }
  log(opts, `matched "${hits[0].title}" (${hits[0].id})`);
  return hits[0];
}

/** Installs window.__geminiMd(el): markdown source for a rendered answer. */
function installMarkdown(): void {
  const w = window as any;
  if (w.__geminiMd) return;

  // UI chrome and anything Gemini itself leaves out of "copy response".
  const SKIP = new Set([
    "BUTTON", "MAT-ICON", "GEM-ICON", "GEM-ICON-BUTTON", "SCRIPT", "STYLE", "SVG", "TEMPLATE",
    "SOURCES-CAROUSEL-INLINE", "SOURCE-FOOTNOTE", "SOURCE-INLINE-CHIP", "SOURCES-LIST",
  ]);
  const skip = (el: Element) =>
    SKIP.has(el.tagName) ||
    el.hasAttribute("hide-from-message-actions") ||
    el.classList.contains("code-block-decoration") ||
    el.classList.contains("cdk-visually-hidden");

  const text = (el: Element) => ((el as any).textContent || "") as string;
  const fence = (code: string) => {
    let f = "```";
    while (code.includes(f)) f += "`";
    return f;
  };
  /** Wrap inline content in a marker, keeping outer spaces outside it. */
  const wrap = (s: string, mark: string) => {
    const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : s;
  };
  const block = (s: string) => `\n\n${s.trim()}\n\n`;
  const indent = (s: string, pad: string) => s.replace(/\n(?=.)/g, `\n${pad}`);
  const cell = (el: Element) => conv(el).replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim();

  const list = (items: Element[], ordered: boolean, start = 1) =>
    block(
      items
        .map((li, i) => {
          const marker = ordered ? `${start + i}. ` : "- ";
          const body = kids(li).trim().replace(/\n{3,}/g, "\n\n");
          return marker + indent(body, " ".repeat(marker.length));
        })
        .join("\n")
    );

  const kids = (el: Node): string => Array.from(el.childNodes).map(conv).join("");

  function conv(n: Node): string {
    if (n.nodeType === 3) {
      const t = n.nodeValue || "";
      if (!/\S/.test(t)) return t.length ? " " : "";
      // Gemini renders paragraphs pre-wrap: a newline in text is a line break.
      return t.replace(/[ \t]*\n[ \t]*/g, "  \n").replace(/[ \t]+/g, " ");
    }
    if (n.nodeType !== 1) return "";
    const el = n as Element;
    if (skip(el)) return "";
    const tag = el.tagName;

    const math = el.getAttribute("data-math");
    if (math != null) {
      return el.classList.contains("math-block") || tag === "DIV" ? block(`$$\n${math}\n$$`) : `$${math}$`;
    }
    if (el.classList.contains("callout-container")) {
      const title = el.querySelector(".callout-title");
      const body = Array.from(el.querySelectorAll(".callout-content > :not(.callout-title)")).map(conv).join("");
      const inner = (title ? `**${text(title).trim()}**\n\n` : "") + body.trim();
      return block(inner.replace(/^/gm, "> ").replace(/^> $/gm, ">"));
    }
    if (el.classList.contains("sequence-container")) {
      const steps = Array.from(el.querySelectorAll(".sequence-event"));
      return block(
        steps
          .map((s, i) => {
            const title = text(s.querySelector(".sequence-event-title") || s).trim();
            const sub = s.querySelector(".sequence-event-subtitle");
            const desc = s.querySelector(".sequence-event-description");
            const body = desc
              ? Array.from(desc.childNodes)
                  .filter((c) => !(c as Element).classList?.contains("only-show-to-message-actions"))
                  .map(conv)
                  .join("")
                  .trim()
                  .replace(/\n{3,}/g, "\n\n")
              : "";
            const head = `${i + 1}. **${title}**${sub ? ` *(${text(sub).trim()})*` : ""}`;
            return body ? `${head}\n\n   ${indent(body, "   ")}` : head;
          })
          .join("\n\n")
      );
    }
    if (tag === "ELICITATIONS") {
      const head = el.querySelector(".elicitations-message");
      const items = Array.from(el.querySelectorAll(".elicitation-label")).map((l) => `- ${text(l).trim()}`);
      if (!items.length) return "";
      return block(`${head ? `*${text(head).trim()}*\n\n` : ""}${items.join("\n")}`);
    }

    switch (tag) {
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return block(`${"#".repeat(Number(tag[1]))} ${kids(el).replace(/\s+/g, " ").trim()}`);
      case "P":
        return block(kids(el));
      case "BR":
        return "  \n";
      case "HR":
        return block("---");
      case "B": case "STRONG":
        return wrap(kids(el), "**");
      case "I": case "EM":
        return wrap(kids(el), "*");
      case "S": case "DEL": case "STRIKE":
        return wrap(kids(el), "~~");
      case "CODE": {
        const t = text(el);
        const tick = t.includes("`") ? "``" : "`";
        return t ? `${tick}${t}${tick}` : "";
      }
      case "PRE": {
        const code = text(el).replace(/\n+$/, "");
        const host = el.closest("code-block");
        const label = host?.querySelector(".code-block-decoration > span");
        const cls = el.querySelector("code")?.className.match(/language-([\w+#-]+)/)?.[1];
        const lang = (cls || (label ? text(label).trim() : "")).toLowerCase().replace(/\s+/g, "");
        const f = fence(code);
        return block(`${f}${lang}\n${code}\n${f}`);
      }
      case "A": {
        const href = el.getAttribute("href") || "";
        const label = kids(el).trim();
        if (!href || href.startsWith("javascript:")) return label;
        return label && label !== href ? `[${label}](${href})` : `<${href}>`;
      }
      case "IMG": {
        const alt = el.getAttribute("alt") || "";
        const src = el.getAttribute("src") || "";
        return src.startsWith("http") ? `![${alt}](${src})` : alt;
      }
      case "UL":
        return list(Array.from(el.children).filter((c) => c.tagName === "LI"), false);
      case "OL":
        return list(
          Array.from(el.children).filter((c) => c.tagName === "LI"),
          true,
          Number(el.getAttribute("start")) || 1
        );
      case "BLOCKQUOTE":
        return block(kids(el).trim().replace(/^/gm, "> ").replace(/^> $/gm, ">"));
      case "TABLE": {
        const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH").map(cell)
        );
        if (!rows.length) return "";
        const width = Math.max(...rows.map((r) => r.length));
        const line = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].join(" | ")} |`;
        return block([line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n"));
      }
      default:
        return kids(el);
    }
  }

  w.__geminiMd = (root: Element) =>
    conv(root)
      .replace(/^[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
}

/** The converter lives on window, so install it again after any navigation. */
async function ensureMarkdown(page: any): Promise<void> {
  await page.evaluate(installMarkdown).catch(() => {});
}

type StreamState = {
  printed: string;
  latest: string;
};

/** Punctuation-insensitive key used to recognise the submitted question. */
function questionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 40);
}

/** Normalised key + finder, duplicated into the page (no window state to lose). */
function countMatchingTurns(page: any, key: string): Promise<number> {
  return page.evaluate((k: string) => {
    const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    let n = 0;
    for (const c of document.querySelectorAll("div.conversation-container")) {
      const q = c.querySelector("user-query");
      if (q && norm((q as any).innerText).includes(k)) n++;
    }
    return n;
  }, key);
}

/** Attach a MutationObserver + binding that pushes message text on every change.
 *  Only the turn answering `key` is reported, so old answers are ignored. */
async function attachStream(
  page: any,
  name: string,
  onText: (text: string) => void,
  key: string,
  baseline: number,
  markdown: boolean
): Promise<void> {
  await page.exposeBinding(name, (_src: any, text: string) => onText(text));
  await page.evaluate(
    ({ emitName, key, baseline, markdown }: { emitName: string; key: string; baseline: number; markdown: boolean }) => {
      const w = window as any;
      if (w.__geminiObs) w.__geminiObs.disconnect();
      w.__geminiWait = null;
      const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const findTurn = (k: string, b: number) => {
        const hits: Element[] = [];
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(k)) hits.push(c);
        }
        return hits.length > b ? hits[hits.length - 1] : null;
      };
      const read = () => {
        const turn = findTurn(key, baseline);
        const mc = turn ? turn.querySelector("model-response message-content") : null;
        // Emit nothing until our turn exists: never print a previous answer.
        if (mc) w[emitName](markdown && w.__geminiMd ? w.__geminiMd(mc) : (mc.innerText || "").trim());
      };
      let pending = false;
      const schedule = () => {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          read();
        });
      };
      w.__geminiObs = new MutationObserver(schedule);
      w.__geminiObs.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      read();
    },
    { emitName: name, key, baseline, markdown }
  );
}

/* ------------------------------------------------------------------ *
 * Pretty output: while the answer streams, a live preview of its tail
 * is drawn on the terminal's alternate screen; once it is complete the
 * screen is restored and the whole answer is rendered as markdown into
 * the normal scrollback.
 * ------------------------------------------------------------------ */

function enterAltScreen(): void {
  if (altScreen) return;
  altScreen = true;
  process.stdout.write("\x1b[?1049h\x1b[?25l");
}
function leaveAltScreen(): void {
  if (!altScreen) return;
  altScreen = false;
  process.stdout.write("\x1b[?25h\x1b[?1049l");
  if (heldErr.length) process.stderr.write(heldErr.splice(0).join(""));
}
process.on("exit", leaveAltScreen);

/** Renderer for markdown on this terminal: GEMINI_RENDERER, else glow, else mq-view. */
function rendererCommand(): string[] | null {
  const custom = process.env.GEMINI_RENDERER?.trim();
  if (custom) return custom.split(/\s+/);
  const cols = process.stdout.columns || 80;
  if (Bun.which("glow")) return ["glow", "-w", String(Math.min(cols, 120)), "-"];
  if (Bun.which("mq-view")) return ["mq-view"];
  return null;
}

function renderMarkdown(md: string): void {
  const cmd = rendererCommand();
  if (cmd) {
    try {
      // Once it has started it may have written part of the answer, so a
      // failing renderer is not followed by a second, raw copy.
      Bun.spawnSync(cmd, { stdin: Buffer.from(md + "\n"), stdout: "inherit", stderr: "inherit" });
      return;
    } catch {}
  }
  process.stdout.write(md + "\n");
}

/** Redraw the alternate screen with as much of the answer's tail as fits. */
function drawPreview(text: string, startedAt: number): void {
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const budget = Math.max(1, rows - 2);
  const lines = text.split("\n");
  const shown: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const h = Math.max(1, Math.ceil(Bun.stringWidth(lines[i]) / cols));
    if (used + h > budget) {
      // A paragraph taller than the screen: show the end of it.
      if (!shown.length) shown.push(lines[i].slice(-budget * cols));
      break;
    }
    shown.unshift(lines[i]);
    used += h;
  }
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  const header = outDim(`gemini · ${secs}s · ${text.length} chars`);
  process.stdout.write(`\x1b[H\x1b[J${header}\n\n${shown.join("\n")}`);
}

function makePrinter(opts: Options) {
  if (opts.pretty) return makePrettyPrinter(opts);
  // Markdown changes before its closing markers (fences, **, tables), so it
  // cannot be streamed as appended deltas: print it once, complete.
  if (!opts.stream || opts.markdown) {
    const state: StreamState = { printed: "", latest: "" };
    return {
      state,
      push: (text: string) => {
        state.latest = text;
      },
      finish: (final: string) => {
        state.latest = state.printed = final;
        if (!opts.json && final) process.stdout.write(final + "\n");
      },
    };
  }
  const state: StreamState = { printed: "", latest: "" };
  const sink = opts.json ? process.stderr : process.stdout;
  const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
  const commonPrefix = (a: string, b: string) => {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    return i;
  };
  // Print only what is new. Gemini re-renders markdown as it streams, so a
  // revision that differs only in whitespace is ignored, and a revision that
  // only appends (modulo whitespace) prints just the appended part.
  const emit = (text: string) => {
    state.latest = text;
    if (!opts.stream) return;
    if (text === state.printed) return;
    const cp = collapse(state.printed);
    const ct = collapse(text);
    if (ct === cp) {
      state.printed = text;
      return;
    }
    if (text.startsWith(state.printed)) {
      const delta = text.slice(state.printed.length);
      if (delta) sink.write(delta);
      state.printed = text;
      return;
    }
    if (state.printed.startsWith(text)) {
      state.printed = text;
      return;
    }
    if (cp.length > 0 && ct.startsWith(cp)) {
      // Whitespace changed, then more was appended: print only the new tail.
      let seen = 0;
      let i = 0;
      while (i < text.length && seen < cp.length) {
        if (!/\s/.test(text[i])) seen++;
        i++;
      }
      const delta = text.slice(i);
      if (delta) sink.write(delta);
      state.printed = text;
      return;
    }
    const c = commonPrefix(state.printed, text);
    if (c >= 24) sink.write("\n" + text.slice(c));
    else sink.write((state.printed ? "\n" : "") + text);
    state.printed = text;
  };
  return {
    state,
    push: emit,
    finish: (final: string) => {
      emit(final);
      if (opts.stream) {
        if (opts.json) process.stderr.write("\n");
        else process.stdout.write("\n");
      }
      state.printed = final;
    },
  };
}

function makePrettyPrinter(opts: Options) {
  const state: StreamState = { printed: "", latest: "" };
  const startedAt = Date.now();
  let timer: any = null;
  let lastDraw = 0;
  const draw = () => {
    timer = null;
    lastDraw = Date.now();
    drawPreview(state.latest, startedAt);
  };
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.once(sig, () => {
      leaveAltScreen();
      process.exit(code);
    });
  }
  return {
    state,
    push: (text: string) => {
      state.latest = text;
      if (!opts.stream || !text) return;
      enterAltScreen();
      if (!timer) timer = setTimeout(draw, Math.max(0, 80 - (Date.now() - lastDraw)));
    },
    finish: (final: string) => {
      if (timer) clearTimeout(timer);
      timer = null;
      leaveAltScreen();
      state.latest = state.printed = final;
      if (final) renderMarkdown(final);
    },
  };
}

/**
 * Completion detection, checked on every animation frame:
 *   1. The "Stop response" control is present while generating and gone when
 *      done. A transient disappearance during a re-render must not count, so
 *      the turn is only final once Stop has been gone continuously.
 *   2. The certificate is the turn's feedback row (thumbs up/down, "Redo"):
 *      when it appears, the answer is final. The text-stability timer is kept
 *      only as a long safety net for responses that never render that row.
 * Always reads from the turn that matches `key`, never from an older answer.
 */
async function waitForAnswer(
  page: any,
  timeoutMs: number,
  key: string,
  baseline: number,
  markdown = false
): Promise<string> {
  let settled = false;
  await page
    .waitForFunction(
      ({ stableMs, key, baseline }: { stableMs: number; key: string; baseline: number }) => {
        const w = window as any;
        const visible = (el: Element | null) => {
          if (!el) return false;
          const r = (el as any).getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
        };
        const stop = visible(document.querySelector('[aria-label="Stop response"]'));
        // Presence-or-visibility: a hover-gated (opacity:0) or mid-render
        // (zero-size) control still counts, so the certificate can't be missed.
        const shown = (el: Element | null) => {
          if (!el) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden";
        };
        const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const hits: Element[] = [];
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(key)) hits.push(c);
        }
        const turn = hits.length > baseline ? hits[hits.length - 1] : null;
        const mc = turn ? turn.querySelector("model-response message-content") : null;
        const text = mc ? (mc.innerText || "").trim() : "";
        // The feedback row (thumbs up/down, "Redo") is the completion certificate.
        const feedback =
          !!turn &&
          [...turn.querySelectorAll("button")].some(
            (b) => shown(b) && /^(good response|bad response|redo)$/i.test(b.getAttribute("aria-label") || "")
          );
        const st =
          w.__geminiWait || (w.__geminiWait = { text: "", since: performance.now(), seenStop: false, stopGoneSince: 0 });
        if (text !== st.text) {
          st.text = text;
          st.since = performance.now();
        }
        if (stop) {
          st.seenStop = true;
          st.stopGoneSince = 0;
        } else if (st.seenStop && !st.stopGoneSince) {
          st.stopGoneSince = performance.now();
        }
        if (stop || !text) return false;
        if (feedback) return true;
        // Safety net only, for responses that never render a feedback row: after
        // a Stop was seen, require it gone AND the text frozen for a while, so a
        // transient Stop-button flicker during re-render can't end the turn early.
        if (st.seenStop) {
          const held = performance.now() - st.stopGoneSince;
          return st.stopGoneSince > 0 && held >= 4_000 && performance.now() - st.since >= 4_000;
        }
        // Never saw a Stop control (cached/fast answer): short text-stability wait.
        return performance.now() - st.since >= stableMs;
      },
      { stableMs: STABLE_MS, key, baseline },
      { polling: "raf", timeout: timeoutMs }
    )
    .then(() => {
      settled = true;
    })
    .catch(() => {});

  if (!settled) {
    const stillStreaming = await page.evaluate(() => {
      const el = document.querySelector('[aria-label="Stop response"]');
      if (!el) return false;
      const r = (el as any).getBoundingClientRect();
      const cs = getComputedStyle(el);
      return !(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden";
    });
    if (stillStreaming) {
      throw new Error(`Gemini did not finish within ${Math.round(timeoutMs / 1000)}s (raise --timeout)`);
    }
    throw new Error("Could not find the answer for this question (submit may have failed)");
  }

  // Let the final render settle for two frames.
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

  return page.evaluate(
    ({ key, baseline, markdown }: { key: string; baseline: number; markdown: boolean }) => {
      const md = (window as any).__geminiMd;
      const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const hits: Element[] = [];
      for (const c of document.querySelectorAll("div.conversation-container")) {
        const q = c.querySelector("user-query");
        if (q && norm((q as any).innerText).includes(key)) hits.push(c);
      }
      const turn = hits.length > baseline ? hits[hits.length - 1] : null;
      const mc = turn ? turn.querySelector("model-response message-content") : null;
      if (!mc) return "";
      return markdown && md ? md(mc) : (mc.innerText || "").trim();
    },
    { key, baseline, markdown }
  );
}

const STOP_PRESENT = `() => {
  const el = document.querySelector('[aria-label="Stop response"]');
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return !(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden";
}`;

/** A timed-out or abandoned request may still be generating; reset the page. */
async function ensurePageIdle(page: any, opts?: Options): Promise<void> {
  const stopPresent = () => page.evaluate(STOP_PRESENT).catch(() => false);
  if (!(await stopPresent())) return;
  if (opts) log(opts, "clearing a leftover generation (stop button present)");

  // Ask Gemini to stop, then give it a moment to unwind.
  await page.click('[aria-label="Stop response"]').catch(() => {});
  const cleared = await page
    .waitForFunction(`() => !(${STOP_PRESENT})()`, null, { polling: "raf", timeout: 8_000 })
    .then(() => true)
    .catch(() => false);
  if (cleared) return;

  // Still stuck: reload, then fall back to a clean chat.
  if (opts) log(opts, "generation stuck; reloading the page");
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  if (!(await stopPresent())) return;
  if (opts) log(opts, "still stuck; opening a new chat");
  await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
}

type Sink = {
  push: (text: string) => void;
  finish: (text: string) => void;
};

async function ask(page: any, question: string, opts: Options, t0: number, sink?: Sink) {
  // Clear any leftover generation from a previous, abandoned request.
  await ensurePageIdle(page, opts);

  const box = page.getByRole("textbox", { name: "Enter a prompt for Gemini" });
  log(opts, "waiting for composer");
  await box.waitFor({ state: "visible", timeout: 45_000 });
  if ((await box.innerText()).trim().length > 0) await box.fill("");

  const key = questionKey(question);
  // How many turns already match this question (normally 0).
  const baseline = await countMatchingTurns(page, key);

  if (opts.markdown) await ensureMarkdown(page);
  const out = sink ?? makePrinter(opts);
  let firstToken = 0;
  await attachStream(
    page,
    `__geminiEmit${process.pid}_${Math.random().toString(36).slice(2)}`,
    (text: string) => {
      if (!firstToken && text) {
        firstToken = Date.now();
        log(opts, `first tokens after ${firstToken - t0}ms`);
      }
      out.push(text);
    },
    key,
    baseline,
    opts.markdown
  );

  log(opts, "submitting");
  await box.fill(question);
  await box.press("Enter");

  // Confirm the request actually left: our turn exists or Gemini is working.
  const started = await page
    .waitForFunction(
      (key: string) => {
        const el = document.querySelector('[aria-label="Stop response"]');
        if (el) {
          const r = (el as any).getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (!(r.width === 0 && r.height === 0) && cs.display !== "none" && cs.visibility !== "hidden") return true;
        }
        const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        for (const c of document.querySelectorAll("div.conversation-container")) {
          const q = c.querySelector("user-query");
          if (q && norm((q as any).innerText).includes(key)) return true;
        }
        return false;
      },
      key,
      { polling: "raf", timeout: 20_000 }
    )
    .then(() => true)
    .catch(() => false);
  if (!started) throw new Error("Gemini never started answering (submit failed?)");
  log(opts, "request accepted; waiting for the answer");

  const answer = await waitForAnswer(page, opts.timeoutMs, key, baseline, opts.markdown);
  log(opts, `answer complete (${answer.length} chars)`);
  out.finish(answer);
  return { answer, ms: Date.now() - t0 };
}

/** One quiet retry; provider hiccups are common on the free tier. */
async function askWithRetry(page: any, question: string, opts: Options, t0: number, sink?: Sink) {
  let { answer, ms } = await ask(page, question, opts, t0, sink);
  let error = !answer.trim() || isErrorAnswer(answer);
  if (error) {
    log(opts, "provider returned an error (or nothing), retrying once");
    await sleep(500);
    ({ answer, ms } = await ask(page, question, opts, t0, sink));
    error = !answer.trim() || isErrorAnswer(answer);
  }
  return { answer, error, ms };
}

function isErrorAnswer(text: string): boolean {
  // Gemini's canned failures: a short reply that opens with one of them.
  const t = text.trim();
  return t.length < 200 && /^(?:(?:sorry|hmm|oops)[,.!]?\s*)?(?:I seem to be encountering an error|I encountered an error|I'm having a hard time|something went wrong)/i.test(t);
}

const VIEWPORT = { width: 1280, height: 900 };

/** Persistent headless Chromium on the profile, seeded with Google cookies
 *  from Firefox the first time (or on --reseed). */
async function launch(pw: any, opts: Options): Promise<any> {
  const what = opts.headed ? "chromium" : "chromium-headless-shell";
  const launchOpts = {
    headless: !opts.headed,
    executablePath: opts.executable,
    viewport: VIEWPORT,
    // Left alone, the HTTP cache grows to hundreds of MB on disk.
    args: ["--disk-cache-size=67108864"],
  };
  // Headless Chromium does not lock its profile, and two browsers writing one
  // cookie database can corrupt it: if one already runs (the daemon, during
  // --no-server), use a throwaway context instead.
  let context: any;
  if (!browserPidFor(opts.profile)) {
    context = await withBrowserInstalled(what, () => pw.chromium.launchPersistentContext(opts.profile, launchOpts));
  } else {
    log(opts, "profile is in use, using a temporary context");
    const { viewport: _v, ...browserOpts } = launchOpts;
    const browser = await pw.chromium.launch(browserOpts);
    context = await browser.newContext({ viewport: VIEWPORT });
    context.on("close", () => void browser.close().catch(() => {}));
    await seedCookies(context, opts, opts.cookieSource, false);
    return context;
  }
  if (opts.reseed || !existsSync(join(opts.profile, SEED_MARKER))) {
    await seedCookies(context, opts, opts.cookieSource);
  }
  return context;
}

async function startContext(opts: Options, t0: number): Promise<{ context: any; page: any }> {
  ensureProfile(opts);
  log(opts, "loading playwright");
  const pw = await loadPlaywright(opts);
  log(opts, "launching chromium");
  const context = await launch(pw, opts);
  log(opts, `browser ready in ${Date.now() - t0}ms`);
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}

/** --login: sign in to Google in a visible Firefox window (headless Chromium
 *  has none), then import that session into the Chromium profile. */
async function login(opts: Options): Promise<number> {
  await stopServer(opts);
  const { firefox } = await loadPlaywright(opts);
  mkdirSync(LOGIN_PROFILE, { recursive: true, mode: 0o700 });
  const ctx = await withBrowserInstalled("firefox", () =>
    firefox.launchPersistentContext(LOGIN_PROFILE, {
      headless: false,
      executablePath: findFirefoxExecutable(),
      viewport: VIEWPORT,
    })
  );
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    note("Sign in to Google in the opened window; waiting for Gemini...");
    await page.bringToFront().catch(() => {});
    const signedIn = await page
      .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 300_000 })
      .then(() => true)
      .catch(() => false);
    if (!signedIn) throw await loginError(page);
  } finally {
    await ctx.close().catch(() => {});
  }
  ensureProfile(opts);
  const pw = await loadPlaywright(opts);
  const chromium = await launch(pw, { ...opts, headed: false, reseed: true, cookieSource: LOGIN_PROFILE });
  await chromium.close().catch(() => {});
  note("Session saved.");
  return 0;
}

async function requireSignIn(page: any): Promise<void> {
  const signedIn = await page
    .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!signedIn) {
    throw new Error("History and session commands need a signed-in profile. Run: gemini.ts --login");
  }
}

/** Navigate the shared page to the chat requested by a call.
 *  With no --session/--last, a clean chat is the default. */
async function goToRequestedChat(
  page: any,
  req: { session?: string; last?: boolean; fresh?: boolean },
  opts: Options
): Promise<void> {
  // A brand-new page has no sidebar; load Gemini so titles can be resolved.
  if (!String(page.url()).startsWith(ORIGIN)) {
    log(opts, "opening gemini");
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  // Wait for the app (and its sidebar) before trying to resolve a title.
  log(opts, "waiting for composer");
  if (!(await hasComposer(page))) throw await loginError(page);
  let target: string | null = NEW_CHAT_URL;
  if (req.session) {
    target = directSessionUrl(req.session) ?? (await resolveSession(page, req.session, opts)).url;
  } else if (req.last) {
    log(opts, "loading chat list");
    const sessions = await loadSessionsResilient(page, opts);
    if (!sessions.length) throw new Error("No recent chats found");
    target = sessions[0].url;
    log(opts, `using last chat: ${sessions[0].title} (${sessions[0].id})`);
  }
  if (target && target !== page.url()) {
    log(opts, `opening chat ${target}`);
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const id = target.match(/\/app\/([0-9a-z]+)/i)?.[1];
    if (id) await requireChatOpened(page, id);
  }
}

/** Gemini answers an unknown chat id by quietly opening a new chat, where a
 *  question would land in the wrong place: fail instead. */
async function requireChatOpened(page: any, id: string): Promise<void> {
  const state = await page
    .waitForFunction(
      (id: string) => (location.pathname !== `/app/${id}` ? "moved" : document.querySelector("user-query") ? "ok" : false),
      id,
      { timeout: 15_000, polling: 200 }
    )
    .then((h: any) => h.jsonValue())
    .catch(() => "slow");
  if (state === "moved") throw new Error(`chat ${id} was not found (Gemini opened a new chat instead); see --list`);
}

async function runDirect(opts: Options, t0: number): Promise<number> {
  const { context, page } = await startContext(opts, t0);
  let exitCode = 0;
  try {
    const directUrl = opts.session ? directSessionUrl(opts.session) : null;
    log(opts, `opening ${directUrl ?? NEW_CHAT_URL}`);
    await page.goto(directUrl ?? NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    log(opts, `page loaded in ${Date.now() - t0}ms`);

    log(opts, "waiting for composer");
    if (!(await hasComposer(page))) throw await loginError(page);
    log(opts, `composer ready in ${Date.now() - t0}ms`);

    if (opts.list || opts.search || opts.session || opts.last) {
      log(opts, "checking sign-in");
      await requireSignIn(page);
    }

    if (opts.list || opts.search) {
      log(opts, "loading chat list");
      let sessions = await loadSessionsResilient(page, opts);
      if (opts.search) {
        const needle = opts.search.toLowerCase();
        sessions = sessions.filter((s) => s.title.toLowerCase().includes(needle));
        if (!sessions.length && !opts.json) warn(`no recent chat matches "${opts.search}"`);
      }
      printSessions(sessions, opts);
      return 0;
    }

    await goToRequestedChat(page, opts, opts);
    if (!(await hasComposer(page))) throw await loginError(page);

    if (opts.transcript) {
      log(opts, "reading transcript");
      const turns = await readTranscript(page, opts.markdown);
      printTranscript(turns, opts, page.url());
      if (opts.chatFile) writeChatFile(opts, await currentChat(page, 300));
      log(opts, `transcript: ${turns.length} messages`);
      return 0;
    }

    if (!opts.question) {
      if (opts.chatFile) writeChatFile(opts, await currentChat(page, 300));
      // Session switch with no question: report where we landed.
      if (opts.json) console.log(JSON.stringify({ url: page.url() }, null, 2));
      else console.log(page.url());
      return 0;
    }

    const { answer, error } = await askWithRetry(page, opts.question, opts, t0);
    if (opts.chatFile) writeChatFile(opts, await currentChat(page, opts.session || opts.last ? 500 : 3_000));

    if (opts.json) {
      console.log(
        JSON.stringify(
          { ok: !error, question: opts.question, answer, error, ms: Date.now() - t0, chars: answer.length, url: page.url() },
          null,
          2
        )
      );
    }

    if (error) {
      warn("provider returned an error message");
      exitCode = 2;
    }
    log(opts, `done in ${Date.now() - t0}ms total`);
    return exitCode;
  } finally {
    await context.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * Background browser: one headless Firefox shared between invocations
 * over a unix socket, with an idle timeout.
 * ------------------------------------------------------------------ */

type Frame = { t: string; [k: string]: any };

async function openFrames(path: string, onFrame: (f: Frame) => void): Promise<any> {
  let buf = "";
  return Bun.connect({
    unix: path,
    socket: {
      open() {},
      data(_s: any, d: any) {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let f: Frame;
          try {
            f = JSON.parse(line);
          } catch {
            continue;
          }
          onFrame(f);
        }
      },
      close() {
        onFrame({ t: "__closed" });
      },
      error() {
        onFrame({ t: "__closed" });
      },
    },
  });
}

async function canConnect(path: string): Promise<boolean> {
  try {
    const s = await openFrames(path, () => {});
    try {
      s.end();
    } catch {}
    return true;
  } catch {
    return false;
  }
}

async function ensureServer(opts: Options): Promise<void> {
  const path = socketPath(opts.profile);
  if (await canConnect(path)) {
    log(opts, "background browser is already running");
    return;
  }
  log(opts, "starting background browser");

  const args = [
    process.execPath,
    Bun.main,
    "--serve",
    "-p",
    opts.profile,
  ];
  if (opts.serverTimeoutExplicit) args.push("--server-timeout", String(opts.serverTimeoutMs / 1000));
  if (opts.executable) args.push("-e", opts.executable);
  if (opts.verbose) args.push("-v");

  const child = Bun.spawn(args, { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await canConnect(path)) {
      log(opts, "background browser is ready");
      return;
    }
    await sleep(100);
  }
  throw new Error("Background browser did not start; retry with --no-server");
}

async function stopServer(opts: Options): Promise<void> {
  const path = socketPath(opts.profile);
  if (await canConnect(path)) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      openFrames(path, (f) => {
        if (f.t === "bye" || f.t === "__closed") finish();
      })
        .then((s) => {
          try {
            s.write(JSON.stringify({ op: "shutdown" }) + "\n");
          } catch {}
          setTimeout(finish, 5_000);
        })
        .catch(finish);
    });
  }
  // Kill any orphan that still holds the lock (e.g. after a startup race).
  const pid = daemonPidFromLock(path);
  if (pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  releaseDaemonLock(path);
}

/** Returns null when no background browser is available. */
async function runViaServer(opts: Options, t0: number): Promise<number | null> {
  const path = socketPath(opts.profile);
  if (!(await canConnect(path))) return null;
  log(opts, "using background browser");

  const printer = makePrinter(opts);
  let doneFrame: Frame | null = null;
  let resolveResult: (v: any) => void = () => {};
  const result = new Promise<any>((r) => {
    resolveResult = r;
  });

  let sock: any;
  try {
    sock = await openFrames(path, (f) => {
      switch (f.t) {
        case "log":
          if (opts.verbose) errWrite(`${dim("[gemini]")} ${dim(`+${fmtElapsed(Date.now() - t0)}`)} ${f.msg}\n`);
          break;
        case "text":
          printer.push(String(f.v ?? ""));
          break;
        case "sessions":
          resolveResult({ kind: "sessions", sessions: f.sessions ?? [] });
          break;
        case "transcript":
          resolveResult({ kind: "transcript", turns: f.turns ?? [], url: f.url, chat: f.chat });
          break;
        case "done":
          printer.finish(String(f.answer ?? ""));
          doneFrame = f;
          if (!f.chatFollows) resolveResult({ kind: "done", frame: f });
          break;
        case "chat":
          if (doneFrame) resolveResult({ kind: "done", frame: { ...doneFrame, chat: f.chat } });
          break;
        case "fail":
          resolveResult({ kind: "fail", message: f.message });
          break;
        case "__closed":
          resolveResult(doneFrame ? { kind: "done", frame: doneFrame } : { kind: "closed" });
          break;
      }
    });
  } catch {
    return null;
  }

  // Only carry an explicit timeout, so a long one set earlier is not reset.
  const idle = opts.serverTimeoutExplicit ? { idleMs: opts.serverTimeoutMs } : {};
  // Resolve a title from the cached chat list, so the daemon can navigate
  // straight to the chat instead of loading a page just to read the sidebar.
  let sessionRef = opts.session;
  if (opts.session && !directSessionUrl(opts.session)) {
    const hit = matchSessionCache(opts.session);
    if (hit) {
      sessionRef = hit.id;
      log(opts, `matched "${hit.title}" (${hit.id})`);
    }
  }
  const req =
    opts.list || opts.search
      ? { op: opts.search ? "search" : "list", search: opts.search, ...idle }
      : {
          op: "ask",
          question: opts.question,
          session: sessionRef,
          last: opts.last,
          fresh: opts.fresh,
          transcript: opts.transcript,
          markdown: opts.markdown,
          chat: !!opts.chatFile,
          timeoutMs: opts.timeoutMs,
          ...idle,
        };
  try {
    sock.write(JSON.stringify(req) + "\n");
  } catch {
    return null;
  }

  const res = await result;
  try {
    sock.end();
  } catch {}

  if (res.kind === "closed") throw new Error("Background browser closed the connection; retry with --no-server");
  if (res.kind === "fail") throw new Error(res.message);

  if (res.kind === "sessions") {
    if (opts.search && !res.sessions.length && !opts.json) warn(`no recent chat matches "${opts.search}"`);
    printSessions(res.sessions, opts);
    log(opts, `done in ${Date.now() - t0}ms total`);
    return 0;
  }

  if (res.kind === "transcript") {
    printTranscript(res.turns, opts, res.url);
    writeChatFile(opts, res.chat);
    log(opts, `transcript: ${res.turns.length} messages`);
    return 0;
  }

  const f = res.frame;
  writeChatFile(opts, f.chat);
  if (!opts.question) {
    if (opts.json) console.log(JSON.stringify({ url: f.url }, null, 2));
    else console.log(f.url);
    return 0;
  }
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: !f.error,
          question: opts.question,
          answer: f.answer,
          error: !!f.error,
          ms: Date.now() - t0,
          chars: String(f.answer ?? "").length,
          url: f.url,
        },
        null,
        2
      )
    );
  }
  if (f.error) {
    warn("provider returned an error message");
    return 2;
  }
  log(opts, `done in ${Date.now() - t0}ms total`);
  return 0;
}

async function serve(opts: Options): Promise<number> {
  const t0 = Date.now();
  const sockPath = socketPath(opts.profile);
  mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });

  // Another daemon already serves this profile, or is starting up.
  if (await canConnect(sockPath)) return 0;
  if (!acquireDaemonLock(sockPath)) return 0;
  try {
    rmSync(sockPath, { force: true });
  } catch {}

  let context: any = null;
  let page: any = null;
  let server: any = null;
  let idleTimer: any = null;
  let idleDeadline = 0;
  let busy = 0;
  let ready: Promise<void> | null = null;
  let signInChecked = false;
  let dirty = false;
  const startupLogs: string[] = [];
  let queue: Promise<void> = Promise.resolve();

  const shutdown = async (code: number) => {
    if (idleTimer) clearTimeout(idleTimer);
    if (purgeTimer) clearTimeout(purgeTimer);
    try {
      server?.stop(true);
    } catch {}
    try {
      await context?.close();
    } catch {}
    try {
      rmSync(sockPath, { force: true });
    } catch {}
    releaseDaemonLock(sockPath);
    process.exit(code);
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleDeadline = 0;
    if (!opts.serverTimeoutMs) return;
    idleDeadline = Date.now() + opts.serverTimeoutMs;
    idleTimer = setTimeout(() => {
      // Never cut a live request; it re-arms when the request finishes.
      if (busy > 0) return;
      void shutdown(0);
    }, opts.serverTimeoutMs);
  };

  /** Launch the browser only. Navigation happens per request, so the app is
   *  never asked to submit while it is still switching between chats. */
  const boot = async () => {
    ensureProfile(opts);
    startupLogs.push("launching chromium");
    const pw = await loadPlaywright(opts);
    context = await launch(pw, { ...opts, logSink: (msg) => void startupLogs.push(msg) });
    page = context.pages()[0] ?? (await context.newPage());
    startupLogs.push(`browser ready in ${Date.now() - t0}ms`);
  };

  const ensureReady = async (send: (f: Frame) => void) => {
    if (!ready) {
      ready = boot();
      ready.catch(() => {
        ready = null;
      });
    }
    await ready;
    for (const msg of startupLogs.splice(0)) send({ t: "log", msg });
  };

  /** Idle, Gemini's page keeps animating: ~40% of a core and memory swinging
   *  by 150 MB. After a reply, collect garbage and pause animations until the
   *  next request. Runs after the reply is sent, never during a request. */
  let cdp: any = null;
  let purgeTimer: any = null;
  let paused = false;
  const pageCdp = async () => (cdp ??= await context.newCDPSession(page));
  const setAnimations = async (on: boolean) => {
    const s = await pageCdp();
    await s.send("Animation.enable");
    await s.send("Animation.setPlaybackRate", { playbackRate: on ? 1 : 0 });
    paused = !on;
  };
  const resumePage = async () => {
    if (purgeTimer) clearTimeout(purgeTimer);
    purgeTimer = null;
    if (paused) await setAnimations(true).catch(() => void (cdp = null));
  };
  const schedulePurge = () => {
    if (purgeTimer) clearTimeout(purgeTimer);
    purgeTimer = setTimeout(() => {
      purgeTimer = null;
      // Through the queue, so it never overlaps a request.
      queue = queue
        .then(async () => {
          if (!page || busy > 0) return;
          const s = await pageCdp();
          await s.send("HeapProfiler.collectGarbage");
          await s.send("Memory.simulatePressureNotification", { level: "critical" });
          await setAnimations(false);
        })
        .catch(() => {
          cdp = null;
        });
    }, 2_000);
  };

  const checkSignedIn = async (ms: number) =>
    page
      .waitForSelector('a[href*="SignOutOptions"]', { state: "attached", timeout: ms })
      .then(() => true)
      .catch(() => false);

  const onGemini = () => String(page.url()).startsWith(ORIGIN);

  /** Signed-out cookies can go stale; re-import them from Firefox once. */
  const ensureSignedIn = async (send: (f: Frame) => void, navigate: () => Promise<void>) => {
    if (signInChecked) return;
    signInChecked = true;
    send({ t: "log", msg: "checking sign-in" });
    if (await checkSignedIn(20_000)) return;
    send({ t: "log", msg: "profile is signed out; importing Google cookies from Firefox" });
    await seedCookies(context, opts);
    await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    await navigate();
    if (!(await checkSignedIn(20_000))) {
      send({ t: "log", msg: "still signed out; run gemini.ts --login" });
    }
  };

  const handle = async (sock: any, req: any) => {
    const send = (f: Frame) => {
      try {
        sock.write(JSON.stringify(f) + "\n");
      } catch {}
    };
    if (req.op === "status") {
      // Answer without booting anything, and without touching the idle clock:
      // a prompt polling status must not keep the browser alive forever.
      const signedIn = page && !req.quick ? await checkSignedIn(1_500) : null;
      send({
        t: "status",
        info: {
          pid: process.pid,
          uptimeMs: Date.now() - t0,
          idleMs: opts.serverTimeoutMs,
          idleLeftMs: busy > 0 ? null : opts.serverTimeoutMs ? Math.max(0, idleDeadline - Date.now()) : -1,
          busy,
          booted: !!page,
          url: page ? page.url() : null,
          signedIn,
        },
      });
      return;
    }

    busy++;
    if (idleTimer) clearTimeout(idleTimer);
    idleDeadline = 0;

    const reqOpts: Options = {
      ...opts,
      markdown: !!req.markdown,
      timeoutMs: Number(req.timeoutMs) || opts.timeoutMs,
      logSink: (msg) => send({ t: "log", msg }),
    };
    log(reqOpts, `request: ${req.op}${req.transcript ? " (transcript)" : ""}`);
    if (Number.isFinite(Number(req.idleMs)) && Number(req.idleMs) > 0) {
      opts.serverTimeoutMs = Number(req.idleMs);
    }

    try {
      await ensureReady(send);
      await resumePage();

      if (req.op === "shutdown") {
        send({ t: "bye" });
        setTimeout(() => void shutdown(0), 30);
        return;
      }

      if (req.op === "list" || req.op === "search") {
        const nav = async () => {
          if (!onGemini()) {
            log(reqOpts, "opening gemini");
            await page.goto(NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
          }
        };
        await nav();
        log(reqOpts, "waiting for composer");
        if (!(await hasComposer(page))) throw await loginError(page);
        await ensureSignedIn(send, nav);
        log(reqOpts, "checking sign-in");
        await requireSignIn(page);
        log(reqOpts, "loading chat list");
        let sessions = await loadSessionsResilient(page, reqOpts);
        if (req.op === "search") {
          const needle = String(req.search ?? "").toLowerCase();
          sessions = sessions.filter((s) => s.title.toLowerCase().includes(needle));
        }
        send({ t: "sessions", sessions });
        return;
      }

      if (req.op !== "ask") {
        send({ t: "fail", message: `unknown op ${req.op}` });
        return;
      }

      const nav = async () => {
        if (dirty) {
          // A previous request failed; start from a clean load.
          dirty = false;
          const target = req.session && directSessionUrl(req.session) ? directSessionUrl(req.session)! : NEW_CHAT_URL;
          log(reqOpts, `resetting after a failed request (${target})`);
          await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 });
        }
        await goToRequestedChat(page, req, reqOpts);
        if (!(await hasComposer(page))) throw await loginError(page);
      };
      await nav();
      if (req.session || req.last) await ensureSignedIn(send, nav);

      if (req.transcript) {
        log(reqOpts, "reading transcript");
        const turns = await readTranscript(page, reqOpts.markdown);
        const chat = req.chat ? await currentChat(page, 300) : null;
        send({ t: "transcript", turns, url: page.url(), chat });
        return;
      }

      if (!req.question) {
        const chat = req.chat ? await currentChat(page, 300) : null;
        send({ t: "done", answer: "", url: page.url(), error: false, ms: Date.now() - t0, chat });
        return;
      }

      const reqStart = Date.now();
      const sink: Sink = {
        push: (text) => send({ t: "text", v: text }),
        finish: () => {},
      };
      const { answer, error, ms } = await askWithRetry(page, req.question, reqOpts, reqStart, sink);
      send({ t: "done", answer, error, url: page.url(), ms, chatFollows: !!req.chat });
      // The answer is on screen already; a new chat's title may take a moment.
      if (req.chat) send({ t: "chat", chat: await currentChat(page, req.session || req.last ? 500 : 3_000) });
    } catch (err: any) {
      dirty = true;
      send({ t: "fail", message: err?.message ?? String(err) });
    } finally {
      busy--;
      if (busy === 0) {
        armIdle();
        if (req.op !== "shutdown") schedulePurge();
      }
    }
  };

  server = Bun.listen({
    unix: sockPath,
    socket: {
      open() {},
      data(sock: any, data: any) {
        sock.__buf = (sock.__buf || "") + data.toString();
        const i = sock.__buf.indexOf("\n");
        if (i < 0) return;
        const line = sock.__buf.slice(0, i);
        sock.__buf = "";
        let req: any;
        try {
          req = JSON.parse(line);
        } catch {
          return;
        }
        // Status never touches the page, so it skips the queue.
        if (req.op === "status") {
          void handle(sock, req).catch(() => {});
          return;
        }
        // One page, so requests must run one at a time.
        queue = queue.then(() => handle(sock, req)).catch(() => {});
      },
      close() {},
      error() {},
    },
  });
  try {
    chmodSync(sockPath, 0o600);
  } catch {}

  const bye = () => void shutdown(0);
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  process.on("SIGHUP", bye);

  armIdle();
  // Keep the process alive until the idle timer or a shutdown request exits.
  return await new Promise<number>(() => {});
}

async function main(): Promise<number> {
  const t0 = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  initColor(opts.color);

  if (opts.serve) return serve(opts);
  if (opts.login) return login(opts);
  if (opts.stopServer) {
    await stopServer(opts);
    log(opts, "background browser stopped");
    return 0;
  }
  if (opts.clearCache) {
    let removed = 0;
    for (const f of [SESSIONS_CACHE, `${SESSIONS_CACHE}.tmp`]) {
      if (existsSync(f)) {
        rmSync(f, { force: true });
        removed++;
      }
    }
    note(removed ? "cleared the cached chat list" : "no cached chat list to clear");
    return 0;
  }
  if (opts.status) {
    await showStatus(opts);
    return 0;
  }

  // A visible window or a reseed needs the profile to itself.
  if (opts.headed || opts.reseed) await stopServer(opts);
  if (opts.reseed) {
    // The next browser start (daemon or direct) imports the cookies again.
    rmSync(join(opts.profile, SEED_MARKER), { force: true });
    if (!opts.question && !opts.list && !opts.search && !opts.transcript && !opts.session && !opts.last) {
      const source = cookieSource();
      note(`Google cookies will be re-imported from ${source} on the next call`);
      return 0;
    }
  }

  if (!opts.noServer && !opts.headed) {
    if (opts.serverTimeoutMs > 0) await ensureServer(opts);
    const viaServer = await runViaServer(opts, t0);
    if (viaServer !== null) return viaServer;
  }

  return runDirect(opts, t0);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    leaveAltScreen();
    process.stderr.write(`${errorMessage(err?.message ?? String(err))}\n`);
    process.exit(1);
  });
