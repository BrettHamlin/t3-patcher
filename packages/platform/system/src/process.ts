import { StepFailed } from "@app/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";

export type Spawner = ChildProcessSpawner["Service"];

export const stepFailed = (reason: string): StepFailed => new StepFailed({ reason });

/** The last `count` lines of `text`, without trailing blank lines. */
export const lastLines = (text: string, count = 20): string => text.trimEnd().split("\n").slice(-count).join("\n");

const stripAnsi = (line: string): string => {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) === 0x1b && line[i + 1] === "[") {
      i += 2;
      while (i < line.length && !/[A-Za-z]/.test(line[i] ?? "")) i += 1;
      continue;
    }
    out += line[i] ?? "";
  }
  return out;
};

/**
 * Extracts failing sub-check sections (e.g. `> vp format  FAIL  0.2s` from `check:changed`) plus any trailing summary,
 * falling back to `lastLines` when no structured sub-check headers are present.
 */
export const failureSummary = (text: string, count = 20): string => {
  const lines = text.trimEnd().split("\n");
  const failing: Array<string> = [];
  let inFailing = false;
  let sectionLines = 0;
  let summaryIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const plain = stripAnsi(raw);
    if (plain.startsWith("check:changed summary")) {
      summaryIndex = i;
      inFailing = false;
      continue;
    }
    if (plain.startsWith("> ")) {
      if (/\bFAIL\b/.test(plain)) {
        inFailing = true;
        sectionLines = 1;
        failing.push(raw);
      } else {
        inFailing = false;
      }
      continue;
    }
    if (inFailing && sectionLines < count) {
      failing.push(raw);
      sectionLines += 1;
    }
  }

  if (failing.length === 0) return lastLines(text, count);
  const summary = summaryIndex === -1 ? [] : lines.slice(summaryIndex);
  return [...failing, ...summary].join("\n").trimEnd();
};

export interface Output {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const text = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  Stream.mkString(Stream.decodeText(stream));

/** Runs `command` with `args` to the end and returns its exit code and output. Fails only if it can't be run. */
export const run = (
  spawner: Spawner,
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdin?: string } = {},
): Effect.Effect<Output, StepFailed> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd: options.cwd,
          env: { ...options.env },
          extendEnv: true,
          stdin: options.stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(options.stdin)),
        }),
      );
      const [stdout, stderr, code] = yield* Effect.all([text(handle.stdout), text(handle.stderr), handle.exitCode], {
        concurrency: "unbounded",
      });
      return { code, stdout, stderr };
    }),
  ).pipe(Effect.mapError((error) => stepFailed(`couldn't run ${command}: ${error.message}`)));

const shellEnv = (
  extra: Readonly<Record<string, string>>,
  runToken: string,
  defaults: Readonly<Record<string, string>> = {},
): Record<string, string> => {
  const env: Record<string, string> = { ...defaults };
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key !== "ELECTRON_RUN_AS_NODE" &&
      key !== "T3_PATCHER_PREPULLED" &&
      key !== "VITEST_MAX_WORKERS" &&
      value !== undefined
    ) {
      env[key] = value;
    }
  }
  const merged: Record<string, string> = { ...env, ...extra };
  merged["GOMAXPROCS"] ??= "2";
  const previous = merged["BSTACK_RUN_IDS"]?.trim() ?? "";
  merged["BSTACK_RUN_IDS"] = previous === "" ? runToken : `${previous},${runToken}`;
  return merged;
};

/**
 * Supervises `/bin/sh -c <script>` on macOS and Linux (compatible with macOS system Python 3.9+):
 * - Lock-free `SIGINT`/`SIGTERM` deferral across spawn, lock-holding critical sections (`SafeLock`), and `finally`
 *   teardown so an arriving `SIGTERM` never deadlocks on a lock the main thread already holds.
 * - Pauses the child on a startup pipe requiring an explicit `'1'` byte (EOF exits 130) until `(pid, start_time)`
 *   tracking and `kqueue` (`KQ_NOTE_FORK | KQ_NOTE_EXIT`, macOS) / `/proc` polling + `PR_SET_CHILD_SUBREAPER` (Linux)
 *   are armed, then `execv`s `/bin/sh`.
 * - macOS XNU boundary: unprivileged `KQ_NOTE_TRACK` returns `ENOTSUP`, XNU redacts `KERN_PROCARGS2` environment
 *   variables on SIP-protected system binaries (`/bin/*`, `/usr/bin/*`), and `responsibility_spawnattrs_setdisclaim`
 *   breaks Electron/Chromium Mach port rendezvous. Non-SIP binaries (`node`, `pnpm`, `Electron`, `Chromium`,
 *   `chrome_crashpad_handler`, `tsgo`, `esbuild`) retain `BSTACK_RUN_IDS` in `ps -E` across `setsid()` + `PPID = 1`.
 * - Validates effective backing directories (`cwd`, `$T3_PATCHER_ENV` parent, `$BSTACK_CACHE_DIR` / `config.toml`
 *   `cache_dir`, `$BSTACK_TOOLS_DIR`, `$BSTACK_WATCH_PATH`) before spawning and monitors their `st_dev` every 250ms,
 *   immediately `SIGKILL`ing the tree and recording `[volume-lost]` if an external volume unmounts or remounts.
 */
export const POSIX_SUPERVISOR = [
  "from contextlib import contextmanager",
  "from pathlib import Path",
  "import ctypes, json, os, re, select, signal, struct, subprocess, sys, threading, time",
  "",
  "leak_file, vol_file, token, script = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
  'ENV_KEY = "BSTACK_RUN_IDS"',
  'ENV_RE = re.compile(r"(?:^|\\s)BSTACK_RUN_IDS=([^\\s]+)")',
  'LIBC = ctypes.CDLL("/usr/lib/libSystem.B.dylib") if sys.platform == "darwin" else None',
  "SZOMB, PROC_ALL_PIDS, PROC_PIDTBSDINFO, BSDINFO_SIZE = 5, 1, 3, 136",
  "if sys.platform.startswith('linux'):",
  "  try: ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)",
  "  except Exception: pass",
  "",
  "class _ForkProc:",
  "  def __init__(self, pid, out_r=None):",
  "    self.pid = pid",
  "    self.returncode = None",
  '    self.stdout = os.fdopen(out_r, "r", encoding="utf-8", errors="replace") if out_r is not None else None',
  "  def _decode(self, st):",
  "    if os.WIFEXITED(st): return os.WEXITSTATUS(st)",
  "    if os.WIFSIGNALED(st): return 128 + os.WTERMSIG(st)",
  "    return 1",
  "  def poll(self):",
  "    if self.returncode is not None: return self.returncode",
  "    try: wpid, st = os.waitpid(self.pid, os.WNOHANG)",
  "    except ChildProcessError: self.returncode = 0; return 0",
  "    if wpid == 0: return None",
  "    self.returncode = self._decode(st); return self.returncode",
  "  def wait(self):",
  "    if self.returncode is not None: return self.returncode",
  "    while True:",
  "      try:",
  "        _, st = os.waitpid(self.pid, 0)",
  "        self.returncode = self._decode(st); return self.returncode",
  "      except InterruptedError: continue",
  "      except ChildProcessError: self.returncode = 0; return 0",
  "",
  "def _spawn_gated(gr, gw, argv, cwd=None, env=None, capture_out=False):",
  "  out_r, out_w = os.pipe() if capture_out else (None, None)",
  "  pid = os.fork()",
  "  if pid == 0:",
  "    try:",
  "      os.setsid()",
  "      os.close(gw)",
  "      dn = os.open(os.devnull, os.O_RDWR)",
  "      os.dup2(dn, 0)",
  "      if capture_out:",
  "        os.dup2(out_w, 1); os.dup2(dn, 2); os.close(out_r); os.close(out_w)",
  "      if dn > 2: os.close(dn)",
  "      if cwd is not None: os.chdir(cwd)",
  "      go = os.read(gr, 1); os.close(gr)",
  '      if go != b"1": os._exit(130)',
  "      if env is not None: os.execvpe(argv[0], argv, env)",
  "      else: os.execvp(argv[0], argv)",
  "    except BaseException: os._exit(127)",
  "  if out_w is not None: os.close(out_w)",
  "  return _ForkProc(pid, out_r)",
  "",
  "_defer_depth = 0",
  "_pending_sig = None",
  "_latched = False",
  "",
  "def _enter_defer():",
  "  global _defer_depth",
  "  if threading.current_thread() is threading.main_thread(): _defer_depth += 1",
  "",
  "def _exit_defer(reraise=True):",
  "  global _defer_depth, _pending_sig, _latched",
  "  sig = None",
  "  if threading.current_thread() is threading.main_thread():",
  "    _defer_depth -= 1",
  "    if _defer_depth == 0 and _pending_sig is not None and reraise and not _latched:",
  "      sig = _pending_sig; _pending_sig = None; _latched = True",
  "  if sig is not None: raise KeyboardInterrupt(sig)",
  "",
  "@contextmanager",
  "def defer_signals(reraise=True):",
  "  _enter_defer()",
  "  try: yield",
  "  finally: _exit_defer(reraise)",
  "",
  "class SafeLock:",
  "  def __init__(self): self._lk = threading.Lock()",
  "  def __enter__(self): _enter_defer(); self._lk.acquire()",
  "  def __exit__(self, *_a): self._lk.release(); _exit_defer(True)",
  "",
  "def on_signal(signum, _frame):",
  "  global _pending_sig, _latched",
  "  if _defer_depth > 0 or _latched:",
  "    if _pending_sig is None: _pending_sig = signum",
  "    return",
  "  _latched = True; _pending_sig = signum",
  "  raise KeyboardInterrupt(signum)",
  "",
  "def darwin_one(pid, uid=None):",
  "  if LIBC is None or pid <= 0: return None",
  "  buf = ctypes.create_string_buffer(BSDINFO_SIZE)",
  "  if LIBC.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, buf, BSDINFO_SIZE) != BSDINFO_SIZE: return None",
  "  raw = buf.raw",
  '  status = struct.unpack_from("<I", raw, 4)[0]',
  '  p_pid, p_ppid, p_uid = struct.unpack_from("<III", raw, 12)',
  "  if uid is not None and p_uid != uid: return None",
  '  pgid = struct.unpack_from("<I", raw, 100)[0]',
  '  start = struct.unpack_from("<QQ", raw, 120)',
  '  nb = raw[64:96].split(b"\\0", 1)[0] or raw[48:64].split(b"\\0", 1)[0]',
  '  return (p_pid, p_ppid, pgid, start, status == SZOMB, nb.decode("utf-8", "replace") or str(p_pid))',
  "",
  "def darwin_table():",
  "  if LIBC is None: return {}",
  "  uid, cap = os.getuid(), 4096",
  "  while True:",
  "    pids = (ctypes.c_int * cap)()",
  "    n = LIBC.proc_listpids(PROC_ALL_PIDS, 0, pids, ctypes.sizeof(pids))",
  "    if n <= 0: return {}",
  "    count = n // ctypes.sizeof(ctypes.c_int)",
  "    if count < cap: break",
  "    cap *= 2",
  "  out = {}",
  "  for i in range(count):",
  "    r = darwin_one(pids[i], uid)",
  "    if r is not None: out[r[0]] = r",
  "  return out",
  "",
  "def darwin_env_pids(tok):",
  "  clean = {k: v for k, v in os.environ.items() if k != ENV_KEY}",
  '  r = subprocess.run(["/bin/ps", "-E", "-u", str(os.getuid()), "-ww", "-o", "pid=,command="], env=clean, capture_output=True, text=True)',
  "  if r.returncode != 0: return set()",
  "  found = set()",
  "  for line in r.stdout.splitlines():",
  "    parts = line.strip().split(None, 1)",
  "    if len(parts) < 2 or not parts[0].isdigit(): continue",
  '    ids = {x for m in ENV_RE.finditer(parts[1]) for x in m.group(1).split(",")}',
  "    if tok in ids: found.add(int(parts[0]))",
  "  return found",
  "",
  "def linux_one(pid, uid=None):",
  '  entry = Path(f"/proc/{pid}")',
  "  try:",
  "    if uid is not None and entry.stat().st_uid != uid: return None",
  '    raw = (entry / "stat").read_text()',
  '    end = raw.rfind(")")',
  '    comm = raw[raw.find("(") + 1:end]',
  "    f = raw[end + 2:].split()",
  "    st, ppid, pgid, start = f[0], int(f[1]), int(f[2]), f[19]",
  "  except Exception: return None",
  '  return (pid, ppid, pgid, start, st == "Z", comm)',
  "",
  "def linux_table(with_env, tok):",
  '  root = Path("/proc")',
  "  if not root.is_dir(): return {}, set()",
  '  uid, prefix = os.getuid(), (ENV_KEY + "=").encode()',
  "  out, env_pids = {}, set()",
  "  for entry in root.iterdir():",
  "    if not entry.name.isdigit(): continue",
  "    pid = int(entry.name)",
  "    r = linux_one(pid, uid)",
  "    if r is None: continue",
  "    out[pid] = r",
  "    if with_env and not r[4]:",
  "      try:",
  '        for kv in (entry / "environ").read_bytes().split(b"\\0"):',
  '          if kv.startswith(prefix) and tok in kv[len(prefix):].decode("utf-8", "ignore").split(","):',
  "            env_pids.add(pid); break",
  "      except Exception: pass",
  "  return out, env_pids",
  "",
  "def snapshot(with_env, tok):",
  '  if sys.platform == "darwin": return darwin_table(), (darwin_env_pids(tok) if with_env else set())',
  '  if sys.platform.startswith("linux"): return linux_table(with_env, tok)',
  "  return {}, set()",
  "",
  "def ancestors(table):",
  "  self_pid = os.getpid()",
  "  prot = {0, 1, self_pid}",
  "  cur = self_pid",
  "  while cur in table and table[cur][1] not in prot:",
  "    prot.add(table[cur][1]); cur = table[cur][1]",
  "  pgids = {0, 1, os.getpgrp(), *(table[p][2] for p in prot if p in table)}",
  "  return prot, pgids",
  "",
  'CACHE_KEYS = ("TMPDIR", "XDG_CACHE_HOME", "ELECTRON_CACHE", "ELECTRON_BUILDER_CACHE", "pnpm_config_store_dir", "pnpm_config_cache_dir", "pnpm_config_virtual_store_dir", "CARGO_HOME", "npm_config_cache", "COREPACK_HOME", "electron_config_cache", "PLAYWRIGHT_BROWSERS_PATH")',
  'TOML_BARE_RE = re.compile(r"^[A-Za-z0-9_-]+")',
  'TOML_HEX_RE = re.compile(r"^[0-9a-fA-F]+$")',
  'TOML_ESC = {"b": "\\b", "t": "\\t", "n": "\\n", "f": "\\f", "r": "\\r", \'"\': \'"\', "\\\\": "\\\\"}',
  "",
  "def _in_cwd(cwd, raw, home):",
  '  if raw == "~" or raw.startswith("~/"): exp = Path(home + raw[1:])',
  "  else: exp = Path(raw).expanduser()",
  "  return exp if exp.is_absolute() else cwd / exp",
  "",
  "def _toml_dec(body, ml):",
  "  out, i, n = [], 0, len(body)",
  "  while i < n:",
  '    if body[i] != "\\\\": out.append(body[i]); i += 1; continue',
  "    if i + 1 >= n: return None",
  "    esc = body[i + 1]",
  '    if ml and esc in (" ", "\\t", "\\r", "\\n"):',
  "      k, nl = i + 1, False",
  '      while k < n and body[k] in (" ", "\\t", "\\r", "\\n"):',
  '        if body[k] == "\\n": nl = True',
  "        k += 1",
  "      if not nl: return None",
  "      i = k; continue",
  "    if esc in TOML_ESC: out.append(TOML_ESC[esc]); i += 2; continue",
  '    if esc in ("u", "U"):',
  '      ln = 4 if esc == "u" else 8',
  "      hx = body[i + 2:i + 2 + ln]",
  "      if len(hx) != ln or not TOML_HEX_RE.match(hx): return None",
  "      cp = int(hx, 16)",
  "      if 0xD800 <= cp <= 0xDFFF or cp > 0x10FFFF: return None",
  "      out.append(chr(cp)); i += 2 + ln; continue",
  "    return None",
  '  return "".join(out)',
  "",
  "def _toml_skip(s, i):",
  "  d, n = 0, len(s)",
  "  while i < n:",
  "    if s.startswith('\"\"\"', i):",
  "      i += 3",
  "      while i < n:",
  '        if s[i] == "\\\\": i += 2; continue',
  "        if s.startswith('\"\"\"', i):",
  "          q = 0",
  '          while q < 5 and i + q < n and s[i + q] == \'"\': q += 1',
  "          i += q; break",
  "        i += 1",
  '    elif s.startswith("\'\'\'", i):',
  "      i += 3",
  '      while i < n and not s.startswith("\'\'\'", i): i += 1',
  "      q = 0",
  "      while q < 5 and i + q < n and s[i + q] == \"'\": q += 1",
  "      i += q",
  '    elif s[i] == \'"\':',
  "      i += 1",
  '      while i < n and s[i] != \'"\': i += 2 if s[i] == "\\\\" else 1',
  "      i += 1",
  "    elif s[i] == \"'\":",
  "      i += 1",
  "      while i < n and s[i] != \"'\": i += 1",
  "      i += 1",
  '    elif s[i] == "#":',
  '      while i < n and s[i] != "\\n": i += 1',
  '    elif s[i] in ("[", "{"): d += 1; i += 1',
  '    elif s[i] in ("]", "}"):',
  "      d -= 1; i += 1",
  "      if d <= 0: return i",
  "    else: i += 1",
  "  return i",
  "",
  "def _toml_key(s, i):",
  "  n = len(s)",
  '  if i < n and s[i] == \'"\':',
  "    i += 1; st = i",
  '    while i < n and s[i] not in (\'"\', "\\n", "\\r"): i += 2 if s[i] == "\\\\" else 1',
  '    if i >= n or s[i] != \'"\': return None',
  "    dec = _toml_dec(s[st:i], False)",
  "    return None if dec is None else (dec, i + 1)",
  "  if i < n and s[i] == \"'\":",
  "    i += 1; st = i",
  '    while i < n and s[i] not in ("\'", "\\n", "\\r"): i += 1',
  "    return None if i >= n or s[i] != \"'\" else (s[st:i], i + 1)",
  "  m = TOML_BARE_RE.match(s[i:])",
  "  return (m.group(0), i + len(m.group(0))) if m else None",
  "",
  "def _toml_cache_dir(src):",
  '  i = 1 if src.startswith("\\ufeff") else 0',
  "  n, seen, res = len(src), False, None",
  "  while i < n:",
  "    while i < n:",
  '      if src[i] in (" ", "\\t", "\\r", "\\n"): i += 1',
  '      elif src[i] == "#":',
  '        while i < n and src[i] != "\\n": i += 1',
  "      else: break",
  '    if i >= n or src[i] == "[": break',
  "    fk = _toml_key(src, i)",
  "    if fk is None: return None",
  "    key, i = fk",
  '    while i < n and src[i] in (" ", "\\t"): i += 1',
  "    dotted = False",
  '    while i < n and src[i] == ".":',
  "      dotted = True; i += 1",
  '      while i < n and src[i] in (" ", "\\t"): i += 1',
  "      sk = _toml_key(src, i)",
  "      if sk is None: return None",
  "      i = sk[1]",
  '      while i < n and src[i] in (" ", "\\t"): i += 1',
  '    if i >= n or src[i] != "=": return None',
  "    i += 1",
  '    while i < n and src[i] in (" ", "\\t"): i += 1',
  '    tgt = (not dotted and key == "cache_dir")',
  "    if tgt:",
  "      if seen: return None",
  "      seen = True",
  "    val = None",
  "    if src.startswith('\"\"\"', i):",
  "      i += 3",
  '      if src.startswith("\\r\\n", i): i += 2',
  '      elif i < n and src[i] == "\\n": i += 1',
  "      st, closed = i, False",
  "      while i < n:",
  '        if src[i] == "\\\\": i += 3 if src.startswith("\\r\\n", i + 1) else 2; continue',
  "        if s_end := src.startswith('\"\"\"', i):",
  "          _ = s_end; q = 0",
  '          while q < 6 and i + q < n and src[i + q] == \'"\': q += 1',
  "          if q == 6: return None",
  "          val = _toml_dec(src[st:i + q - 3], True); i += q; closed = True; break",
  "        i += 1",
  "      if not closed: return None",
  '    elif src.startswith("\'\'\'", i):',
  "      i += 3",
  '      if src.startswith("\\r\\n", i): i += 2',
  '      elif i < n and src[i] == "\\n": i += 1',
  "      st = i",
  '      while i < n and not src.startswith("\'\'\'", i): i += 1',
  '      if not src.startswith("\'\'\'", i): return None',
  "      q = 0",
  "      while q < 6 and i + q < n and src[i + q] == \"'\": q += 1",
  "      if q == 6: return None",
  "      val = src[st:i + q - 3]; i += q",
  '    elif i < n and src[i] == \'"\':',
  "      i += 1; st = i",
  '      while i < n and src[i] not in (\'"\', "\\n", "\\r"): i += 2 if src[i] == "\\\\" else 1',
  '      if i >= n or src[i] != \'"\': return None',
  "      val = _toml_dec(src[st:i], False); i += 1",
  "    elif i < n and src[i] == \"'\":",
  "      i += 1; st = i",
  '      while i < n and src[i] not in ("\'", "\\n", "\\r"): i += 1',
  "      if i >= n or src[i] != \"'\": return None",
  "      val = src[st:i]; i += 1",
  '    elif i < n and src[i] in ("[", "{"):',
  "      if tgt: return None",
  "      i = _toml_skip(src, i)",
  "    else:",
  "      if tgt: return None",
  '      while i < n and src[i] not in ("#", "\\r", "\\n"): i += 1',
  '    while i < n and src[i] in (" ", "\\t"): i += 1',
  '    if i < n and src[i] == "#":',
  '      while i < n and src[i] != "\\n": i += 1',
  '    if i < n and src[i] not in ("\\r", "\\n"): return None',
  "    if tgt:",
  "      if val is None: return None",
  '      res = val if val != "" else None',
  "  return res",
  "",
  "def _pseudo_mounts():",
  "  pseudo = set()",
  '  mi = Path("/proc/self/mountinfo")',
  "  if mi.is_file():",
  "    try:",
  '      for line in mi.read_text(encoding="utf-8", errors="replace").splitlines():',
  '        if " - " not in line: continue',
  '        left, right = line.split(" - ", 1)',
  "        lf, rf = left.split(), right.split()",
  "        if len(lf) >= 5 and rf:",
  '          mp = lf[4].replace("\\\\040", " ").replace("\\\\011", "\\t").replace("\\\\134", "\\\\")',
  '          if rf[0] in ("autofs", "devfs", "devtmpfs", "proc", "sysfs"): pseudo.add(Path(mp))',
  "    except OSError: pass",
  '  elif sys.platform == "darwin":',
  "    try:",
  '      r = subprocess.run(["/sbin/mount"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2)',
  "      for line in r.stdout.splitlines():",
  '        if " on " in line and line.endswith(")"):',
  '          rest = line.split(" on ", 1)[1]',
  '          idx = rest.rfind(" (")',
  "          if idx != -1:",
  "            mp, opts = rest[:idx], rest[idx + 2:-1]",
  '            fst = opts.split(",", 1)[0].strip()',
  '            if fst in ("autofs", "devfs") or "automounted" in opts: pseudo.add(Path(mp))',
  "    except Exception: pass",
  "  return pseudo",
  "",
  "def _is_dangling_symlink(p):",
  "  try: return p.is_symlink() and not p.exists()",
  "  except OSError: return True",
  "",
  "def _resolve_cache_probe(cand, pseudo_cache):",
  "  for p in (cand, *cand.parents):",
  "    if _is_dangling_symlink(p): return None, None",
  "  try: target = cand.resolve()",
  "  except (OSError, RuntimeError): return None, None",
  "  if target.exists():",
  "    return (target, None) if target.is_dir() else (None, None)",
  "  for anc in target.parents:",
  "    if not anc.exists(): continue",
  "    try: ra = anc.resolve()",
  "    except (OSError, RuntimeError): return None, None",
  '    if ra == Path("/") or not ra.is_dir(): return None, None',
  "    try:",
  '      if hasattr(os, "statvfs") and (os.statvfs(ra).f_flag & getattr(os, "ST_RDONLY", 1)): return None, None',
  "    except OSError: return None, None",
  "    if not os.access(ra, os.W_OK | os.X_OK): return None, None",
  '    if pseudo_cache[0] is None: pseudo_cache[0] = _pseudo_mounts()',
  "    if ra in pseudo_cache[0]: return None, None",
  "    return ra, target",
  "  return None, None",
  "",
  "def _probe_effective_env(cwd, base_env, env_file):",
  "  base = {str(k): str(v) for k, v in base_env.items()}",
  "  if env_file is None or not env_file.is_file(): return base, None",
  '  ptok = f"{token}-env"',
  '  prev = base.get(ENV_KEY, "").strip()',
  '  penv = {**base, ENV_KEY: f"{prev},{ptok}" if prev else ptok}',
  '  ppy = "import json, os; print(json.dumps(dict(os.environ)))"',
  '  psh = \'mkdir() { :; }; . "$1" >/dev/null 2>&1 || true; shift; exec "$@"\'',
  "  gr, gw = -1, -1",
  "  p, psup, chunks, reader, timed_out = None, None, [], None, False",
  "  def _read_out(pipe):",
  "    try: chunks.append(pipe.read())",
  "    finally: pipe.close()",
  "  try:",
  "    with defer_signals():",
  "      gr, gw = os.pipe()",
  '      p = _spawn_gated(gr, gw, ["/bin/sh", "-c", psh, "sh", str(env_file), sys.executable, "-c", ppy], cwd=cwd, env=penv, capture_out=True)',
  "      os.close(gr); gr = -1",
  "      psup = Supervisor(p, {}, set(), ptok)",
  "      reader = threading.Thread(target=_read_out, args=(p.stdout,), daemon=True)",
  "      reader.start()",
  '      os.write(gw, b"1")',
  "      os.close(gw); gw = -1",
  "    dl = time.monotonic() + 2.0",
  "    while not psup.leader_exited.wait(0.01):",
  '      r = darwin_one(psup.leader) if sys.platform == "darwin" else linux_one(psup.leader)',
  "      if r is None or r[4]: break",
  "      if time.monotonic() >= dl:",
  "        timed_out = True; break",
  "    if not timed_out and reader is not None: reader.join(0.5)",
  '    raw = "".join(chunks).strip() if not timed_out else ""',
  "    if raw:",
  "      parsed = json.loads(raw.splitlines()[-1])",
  "      if isinstance(parsed, dict):",
  "        res = {str(k): str(v) for k, v in parsed.items() if k != ENV_KEY}",
  "        if ENV_KEY in base: res[ENV_KEY] = base[ENV_KEY]",
  "        return res, None",
  "  except Exception: pass",
  "  finally:",
  "    with defer_signals(reraise=False):",
  "      if gr >= 0:",
  "        try: os.close(gr)",
  "        except OSError: pass",
  "      if gw >= 0:",
  "        try: os.close(gw)",
  "        except OSError: pass",
  "      if psup is not None:",
  "        psup.halt(); psup.terminate()",
  "        if p is not None and p.returncode is None:",
  "          try: psup.reap_leader()",
  "          except OSError: pass",
  "      elif p is not None and p.poll() is None:",
  "        try: os.killpg(p.pid, signal.SIGKILL)",
  "        except OSError: pass",
  "        try: p.wait()",
  "        except OSError: pass",
  "    if reader is not None: reader.join(0.2)",
  '  if timed_out: return None, f"evaluating $T3_PATCHER_ENV {env_file} timed out"',
  '  return None, f"could not evaluate $T3_PATCHER_ENV {env_file}"',
  "",
  "def watched_mounts():",
  "  cwd = Path.cwd().resolve()",
  '  home = os.environ.get("HOME") or str(Path.home())',
  "  mounts, pending = {}, set()",
  "  try:",
  '    if not cwd.exists(): return {}, set(), f"required working directory {cwd} is not available"',
  "    mounts[cwd] = os.stat(cwd).st_dev",
  '  except OSError: return {}, set(), f"required working directory {cwd} is not available"',
  "  env_path = None",
  '  raw_pe = os.environ.get("T3_PATCHER_ENV", "").strip()',
  "  if raw_pe:",
  "    env_cand = _in_cwd(cwd, raw_pe, home)",
  "    for p in (env_cand, *env_cand.parents):",
  '      if _is_dangling_symlink(p): return {}, set(), f"required $T3_PATCHER_ENV directory {env_cand.parent} is not available"',
  "    try:",
  "      env_path = env_cand.resolve()",
  "      probe = env_path.parent",
  '      if not probe.exists(): return {}, set(), f"required $T3_PATCHER_ENV directory {env_cand.parent} is not available"',
  "      mounts[probe] = os.stat(probe).st_dev",
  '    except (OSError, RuntimeError): return {}, set(), f"required $T3_PATCHER_ENV directory {env_cand.parent} is not available"',
  "  eff, probe_err = _probe_effective_env(cwd, os.environ, env_path)",
  "  if probe_err is not None or eff is None: return {}, set(), probe_err",
  '  eff_home = eff.get("HOME") or home',
  "  dirs = []",
  '  raw_cd = eff.get("BSTACK_CACHE_DIR", "").strip()',
  '  if raw_cd: dirs.append(("$BSTACK_CACHE_DIR", _in_cwd(cwd, raw_cd, eff_home)))',
  "  else:",
  '    cfg = Path(eff_home) / ".config/b-stack/config.toml"',
  "    if cfg.is_file():",
  "      try:",
  '        cd = _toml_cache_dir(cfg.read_text(encoding="utf-8", errors="replace"))',
  '        if cd: dirs.append((f"cache_dir ({cfg})", _in_cwd(cwd, cd, eff_home)))',
  "      except OSError: pass",
  '  raw_wp = eff.get("BSTACK_WATCH_PATH", "").strip()',
  '  if raw_wp: dirs.append(("$BSTACK_WATCH_PATH", _in_cwd(cwd, raw_wp, eff_home)))',
  "  for label, cand in dirs:",
  "    for p in (cand, *cand.parents):",
  '      if _is_dangling_symlink(p): return {}, set(), f"required {label} {cand} is not available"',
  "    try:",
  "      res = cand.resolve()",
  '      if not res.exists(): return {}, set(), f"required {label} {cand} is not available"',
  "      mounts[res] = os.stat(res).st_dev",
  '    except (OSError, RuntimeError): return {}, set(), f"required {label} {cand} is not available"',
  "  caches = []",
  '  raw_td = eff.get("BSTACK_TOOLS_DIR", "").strip()',
  '  if raw_td: caches.append(("$BSTACK_TOOLS_DIR", _in_cwd(cwd, raw_td, eff_home)))',
  "  for k in CACHE_KEYS:",
  '    v = eff.get(k, "").strip()',
  '    if v: caches.append((f"${k}", _in_cwd(cwd, v, eff_home)))',
  "  if caches:",
  "    pseudo_cache = [None]",
  "    for label, cand in caches:",
  "      try:",
  "        rt, pend = _resolve_cache_probe(cand, pseudo_cache)",
  '        if rt is None or not rt.exists(): return {}, set(), f"required {label} {cand} is not available"',
  "        mounts[rt] = os.stat(rt).st_dev",
  "        if pend is not None: pending.add(pend)",
  '      except OSError: return {}, set(), f"required {label} {cand} is not available"',
  "  return mounts, pending, None",
  "",
  "def promote_pending(mounts, pending):",
  "  for leaf in list(pending):",
  "    try:",
  "      if leaf.exists():",
  "        lr = leaf.resolve()",
  "        mounts[lr] = os.stat(lr).st_dev",
  "        pending.discard(leaf)",
  "    except OSError: pass",
  "",
  "def lost_mount(mounts, pending):",
  "  promote_pending(mounts, pending)",
  "  for p, dev in list(mounts.items()):",
  "    try: cur = os.stat(p).st_dev",
  '    except OSError: return f"backing path {p} became unavailable (volume unmounted)"',
  '    if cur != dev: return f"backing volume for {p} remounted (device {dev} -> {cur})"',
  "  return None",
  "",
  "class Supervisor:",
  "  def __init__(self, proc, mounts, pending, tok=token):",
  "    self.proc = proc",
  "    self.leader = proc.pid",
  "    self.tok = tok",
  "    self.mounts = mounts",
  "    self.pending = set(pending)",
  "    self.last_mount = time.monotonic()",
  "    self.volume_error = None",
  "    self.lock = SafeLock()",
  "    self.reap_lock = SafeLock()",
  "    self.mount_lock = SafeLock()",
  "    self.stop = threading.Event()",
  "    self.armed = threading.Event()",
  "    self.leader_exited = threading.Event()",
  "    self.leader_reaped = False",
  "    self.tracked = {}",
  '    self.kq = select.kqueue() if sys.platform == "darwin" else None',
  "    self.watched = set()",
  "    self.record(False)",
  "    self.thread = threading.Thread(target=self.loop, daemon=True)",
  "    self.thread.start()",
  "    self.armed.wait(1.0)",
  "  def watch(self, pid):",
  "    if self.kq is None or pid in self.watched or pid <= 1: return",
  "    self.watched.add(pid)",
  "    try:",
  "      ev = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ENABLE | select.KQ_EV_CLEAR, fflags=select.KQ_NOTE_FORK | select.KQ_NOTE_EXIT)",
  "      self.kq.control([ev], 0, 0)",
  "    except OSError:",
  "      if pid == self.leader: self.leader_exited.set()",
  "  def record(self, with_env):",
  "    table, env_pids = snapshot(with_env, self.tok)",
  "    self_pid = os.getpid()",
  "    prot, prot_pgids = ancestors(table)",
  "    with self.lock:",
  "      if self.leader in table and not self.tracked:",
  "        r = table[self.leader]; self.tracked[(r[0], r[3])] = r[5]; self.watch(r[0])",
  "      if self.leader not in table or table[self.leader][4]:",
  "        self.leader_exited.set()",
  "      live = {p for p, r in table.items() if p not in prot and ((p, r[3]) in self.tracked or p in env_pids or r[1] == self_pid)}",
  "      for p in live:",
  "        r = table[p]; self.tracked[(p, r[3])] = r[5]; self.watch(p)",
  "      pgids = {table[p][2] for p in live if table[p][2] not in prot_pgids}",
  "      if not self.leader_reaped and self.leader not in prot_pgids:",
  "        pgids.add(self.leader)",
  "      changed = True",
  "      while changed:",
  "        changed = False",
  "        for p, r in table.items():",
  "          if p in prot or p in live: continue",
  "          if r[1] in live or r[2] in pgids:",
  "            live.add(p); self.tracked[(p, r[3])] = r[5]; self.watch(p)",
  "            if r[2] not in prot_pgids: pgids.add(r[2])",
  "            changed = True",
  "    return table",
  "  def loop(self):",
  "    self.armed.set()",
  "    while not self.stop.is_set():",
  "      if self.kq is not None:",
  "        try:",
  "          evs = self.kq.control(None, 64, 0.01)",
  "          for ev in evs:",
  "            if ev.ident == self.leader and (ev.fflags & select.KQ_NOTE_EXIT): self.leader_exited.set()",
  "        except OSError: time.sleep(0.01)",
  "      else: time.sleep(0.01)",
  "      self.record(False)",
  "      self.promote_mounts()",
  "      now = time.monotonic()",
  "      if now - self.last_mount >= 0.25:",
  "        self.last_mount = now",
  "        if lost := self.check_mounts():",
  '          self.volume_error = f"{lost}; terminated child process tree immediately so revoked-vnode processes cannot spin CPU."',
  "          self.terminate()",
  "          self.leader_exited.set()",
  "          return",
  "  def promote_mounts(self):",
  "    with self.mount_lock:",
  "      if self.pending: promote_pending(self.mounts, self.pending)",
  "  def check_mounts(self):",
  "    with self.mount_lock:",
  "      if not self.mounts: return None",
  "      return lost_mount(self.mounts, self.pending)",
  "  def wait_leader(self):",
  "    while not self.leader_exited.wait(0.01):",
  '      r = darwin_one(self.leader) if sys.platform == "darwin" else linux_one(self.leader)',
  "      if r is None or r[4]:",
  "        self.leader_exited.set(); break",
  "  def reap_leader(self):",
  "    with self.reap_lock:",
  "      rc = self.proc.wait()",
  "      self.leader_reaped = True",
  "      return rc",
  "  def halt(self):",
  "    self.stop.set()",
  "    if threading.current_thread() is not self.thread: self.thread.join(1.0)",
  "    if self.kq is not None:",
  "      try: self.kq.close()",
  "      except OSError: pass",
  "      self.kq = None",
  "  def survivors(self):",
  "    found = self.current_survivors(True)",
  "    if not found: return []",
  "    deadline = time.monotonic() + 0.75",
  "    while found and self.volume_error is None and time.monotonic() < deadline:",
  "      time.sleep(0.05)",
  "      found = self.current_survivors(True)",
  "    return found if self.volume_error is None else []",
  "  def current_survivors(self, with_env):",
  "    table = self.record(with_env)",
  "    prot, _ = ancestors(table)",
  "    with self.lock: keys = set(self.tracked)",
  "    return sorted((p, r[5]) for p, r in table.items() if p != self.leader and p not in prot and not r[4] and (p, r[3]) in keys)",
  "  def terminate(self, clean=False):",
  "    with self.reap_lock:",
  "      if not self.leader_reaped and self.leader > 1 and self.leader != os.getpgrp():",
  "        try: os.killpg(self.leader, signal.SIGKILL)",
  "        except OSError: pass",
  "    if clean: return",
  "    deadline = time.monotonic() + 1.0",
  "    while True:",
  "      table = self.record(True)",
  "      prot, prot_pgids = ancestors(table)",
  "      with self.lock: keys = set(self.tracked)",
  "      live = [r for p, r in table.items() if p not in prot and not r[4] and (p, r[3]) in keys]",
  "      if not live: break",
  "      for pgid in {r[2] for r in live if r[2] not in prot_pgids and r[2] != self.leader}:",
  "        try: os.killpg(pgid, signal.SIGKILL)",
  "        except OSError: pass",
  "      for r in live:",
  '        cur = darwin_one(r[0]) if sys.platform == "darwin" else linux_one(r[0])',
  "        if cur is not None and cur[3] == r[3] and not cur[4]:",
  "          try: os.kill(r[0], signal.SIGKILL)",
  "          except OSError: pass",
  "      if time.monotonic() >= deadline: break",
  "      time.sleep(0.02)",
  "",
  "def resolve_names(items):",
  '  if sys.platform != "darwin" or not items: return items',
  '  pids = ",".join(str(p) for p, _ in items)',
  '  r = subprocess.run(["/bin/ps", "-p", pids, "-ww", "-o", "pid=,comm="], env={k: v for k, v in os.environ.items() if k != ENV_KEY}, capture_output=True, text=True)',
  "  by_pid = {}",
  "  if r.returncode == 0:",
  "    for line in r.stdout.splitlines():",
  '      m = re.match(r"^\\s*(\\d+)\\s+(.*\\S)\\s*$", line)',
  "      if m:",
  '        raw = m.group(2).strip(); slash = raw.rfind("/")',
  "        by_pid[int(m.group(1))] = raw if slash == -1 else raw[slash + 1:]",
  "  return [(p, by_pid.get(p) or name.rsplit('/', 1)[-1]) for p, name in items]",
  "",
  "signal.signal(signal.SIGTERM, on_signal)",
  "signal.signal(signal.SIGINT, on_signal)",
  "mounts, pending_mounts, mount_err = watched_mounts()",
  "if mount_err is not None:",
  '  Path(vol_file).write_text(mount_err, encoding="utf-8")',
  "  sys.exit(1)",
  "gate_r, gate_w = -1, -1",
  "sup = None",
  "proc = None",
  "rc = 1",
  "try:",
  "  with defer_signals():",
  "    gate_r, gate_w = os.pipe()",
  '    proc = _spawn_gated(gate_r, gate_w, ["/bin/sh", "-c", script])',
  "    os.close(gate_r); gate_r = -1",
  "    sup = Supervisor(proc, mounts, pending_mounts)",
  '    os.write(gate_w, b"1")',
  "    os.close(gate_w); gate_w = -1",
  "  sup.wait_leader()",
  "  found = sup.survivors() if sup.volume_error is None else []",
  "  sup.halt()",
  "  if sup.volume_error is None:",
  "    if lost := sup.check_mounts():",
  '      sup.volume_error = f"{lost}; terminated child process tree immediately so revoked-vnode processes cannot spin CPU."',
  "  if sup.volume_error is not None:",
  "    found = []",
  "  sup.terminate(clean=(not found and sup.volume_error is None))",
  "  rc = sup.reap_leader()",
  "  if sup.volume_error is not None:",
  "    rc = 1",
  '    Path(vol_file).write_text(sup.volume_error, encoding="utf-8")',
  "  elif rc == 0 and found:",
  "    named = resolve_names(found)",
  '    Path(leak_file).write_text(", ".join(f"{n} (pid {p})" for p, n in named), encoding="utf-8")',
  "except KeyboardInterrupt as exc:",
  "  sig = exc.args[0] if exc.args and isinstance(exc.args[0], int) else (_pending_sig or signal.SIGTERM)",
  "  rc = 128 + sig",
  "finally:",
  "  with defer_signals(reraise=False):",
  "    if gate_r >= 0:",
  "      try: os.close(gate_r)",
  "      except OSError: pass",
  "    if gate_w >= 0:",
  "      try: os.close(gate_w)",
  "      except OSError: pass",
  "    if sup is not None:",
  "      sup.halt()",
  "      if proc is not None and proc.returncode is None:",
  "        sup.terminate()",
  "        try: sup.reap_leader()",
  "        except OSError: pass",
  "    elif proc is not None and proc.poll() is None:",
  "      try: os.killpg(proc.pid, signal.SIGKILL)",
  "      except OSError: pass",
  "      try: proc.wait()",
  "      except OSError: pass",
  "sys.exit(rc)",
].join("\n");

const mintRunToken = Effect.fn("mintRunToken")(function* () {
  const parts: Array<string> = [String(process.pid)];
  for (let i = 0; i < 4; i += 1) {
    const word = yield* Random.nextIntBetween(0, 0x1_0000_0000, { halfOpen: true });
    parts.push(word.toString(16).padStart(8, "0"));
  }
  return parts.join("-");
});

type RunOutcome =
  | { readonly kind: "completed"; readonly code: number; readonly output: string }
  | { readonly kind: "leaked"; readonly summary: string }
  | { readonly kind: "volume-lost"; readonly summary: string };

/**
 * Runs `script` with /bin/sh in `folder`. Its output (stdout and stderr together) goes to `log` as it comes and is
 * returned with the exit code. Supervises the descendant tree from before the first fork (combining live `(pid, start)`
 * tracking with `BSTACK_RUN_IDS` lineage and a 250ms backing-volume `st_dev` watchdog) so every child and detached
 * daemon is reaped when the scope closes or a volume drops, and fails with `[no-concurrency-escapes]` if an exiting
 * step (`code === 0`) leaves live processes behind.
 */
export const runLogged = (
  spawner: Spawner,
  fs: FileSystem.FileSystem,
  input: {
    readonly folder: string;
    readonly script: string;
    readonly env: Readonly<Record<string, string>>;
    readonly defaults?: Readonly<Record<string, string>>;
    readonly log: string;
  },
): Effect.Effect<{ readonly code: number; readonly output: string }, StepFailed> =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = yield* mintRunToken();
      const childEnv = shellEnv(input.env, token, input.defaults);
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-run-" });
      const leakFile = `${tempDir}/leaked.txt`;
      const volFile = `${tempDir}/volume.txt`;
      const command =
        process.platform === "darwin" || process.platform === "linux"
          ? ChildProcess.make(
              "python3",
              ["-c", POSIX_SUPERVISOR, leakFile, volFile, token, input.script],
              {
                cwd: input.folder,
                env: childEnv,
                extendEnv: false,
                stdin: "ignore",
                detached: true,
                killSignal: "SIGTERM",
                forceKillAfter: "2 seconds",
              },
            )
          : ChildProcess.make("/bin/sh", ["-c", input.script], {
              cwd: input.folder,
              env: childEnv,
              extendEnv: false,
              stdin: "ignore",
            });
      const handle = yield* spawner.spawn(command);
      const kept: Array<string> = [];
      const drain = yield* handle.all.pipe(
        Stream.decodeText,
        Stream.tap((chunk) => Effect.sync(() => kept.push(chunk))),
        Stream.encodeText,
        Stream.run(fs.sink(input.log)),
        Effect.forkScoped,
      );
      const code = yield* handle.exitCode;
      yield* Fiber.join(drain).pipe(Effect.timeoutOption("2 seconds"));
      if (yield* fs.exists(volFile)) {
        const summary = (yield* fs.readFileString(volFile)).trim();
        if (summary !== "") {
          const volumeLost: RunOutcome = { kind: "volume-lost", summary };
          return volumeLost;
        }
      }
      if (code === 0 && (yield* fs.exists(leakFile))) {
        const summary = (yield* fs.readFileString(leakFile)).trim();
        if (summary !== "") {
          const leaked: RunOutcome = { kind: "leaked", summary };
          return leaked;
        }
      }
      const completed: RunOutcome = { kind: "completed", code, output: kept.join("") };
      return completed;
    }),
  ).pipe(
    Effect.mapError((error) => stepFailed(`couldn't run ${input.script}: ${error.message}`)),
    Effect.flatMap((outcome) => {
      switch (outcome.kind) {
        case "volume-lost":
          return Effect.fail(stepFailed(`[volume-lost] ${outcome.summary}`));
        case "leaked":
          return Effect.fail(stepFailed(`[no-concurrency-escapes] step left live process(es) running: ${outcome.summary}`));
        case "completed":
          return Effect.succeed({ code: outcome.code, output: outcome.output });
      }
    }),
  );

/** A StepFailed saying what couldn't be done, for `Effect.mapError`. */
export const couldnt = (what: string) => (): StepFailed => stepFailed(`couldn't ${what}`);
