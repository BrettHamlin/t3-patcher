import { DevRunner, type DevExit } from "@app/dev";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import { run, stepFailed } from "./process.ts";

const encodeArgv = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const isStrippedEnvKey = (key: string): boolean =>
  key === "ELECTRON_RUN_AS_NODE" ||
  key === "T3_PATCHER_PREPULLED" ||
  key === "VITEST_MAX_WORKERS" ||
  key === "pnpm_config_virtual_store_dir" ||
  key === "npm_config_virtual_store_dir" ||
  key === "T3_SERVICE_LAUNCHER_CONTEXT" ||
  key === "T3_BOOT_SERVICE_UNIT";

const mintRunToken = Effect.fn("mintDevRunToken")(function* () {
  const parts: Array<string> = [String(process.pid)];
  for (let i = 0; i < 4; i += 1) {
    const word = yield* Random.nextIntBetween(0, 0x1_0000_0000, { halfOpen: true });
    parts.push(word.toString(16).padStart(8, "0"));
  }
  return parts.join("-");
});

const distinctPath = (raw: string): string =>
  [...new Set(raw.split(":").filter((entry) => entry !== ""))].join(":");

/**
 * Supervises the foreground desktop dev runner on macOS and Linux:
 * - Spawns the runner in its own session (`setsid`) behind a startup gate so `(pid, start_time)` tracking and
 *   `kqueue` (`KQ_NOTE_FORK | KQ_NOTE_EXIT`, macOS) / `/proc` + `PR_SET_CHILD_SUBREAPER` (Linux) are armed before
 *   the runner starts.
 * - Inherits stdout/stderr directly so the dev app stays interactive in the foreground.
 * - On `SIGINT` / `SIGTERM` or parent exit, records all live children before signaling the runner, gives it a brief
 *   moment to react, then terminates the runner and every tracked or `BSTACK_RUN_IDS`-tagged descendant (including
 *   detached ones in their own process group or session) and exits 130 (or 128 + signal).
 * - On normal runner exit, terminates any stray descendants and exits with the runner's exact exit code.
 */
const DEV_SUPERVISOR = [
  "from contextlib import contextmanager",
  "from pathlib import Path",
  "import ctypes, json, os, re, select, signal, struct, subprocess, sys, threading, time",
  "",
  "token, argv_json = sys.argv[1], sys.argv[2]",
  "argv = json.loads(argv_json)",
  "orig_ppid = os.getppid()",
  'ENV_KEY = "BSTACK_RUN_IDS"',
  'ENV_RE = re.compile(r"(?:^|\\s)BSTACK_RUN_IDS=([^\\s]+)")',
  'LIBC = ctypes.CDLL("/usr/lib/libSystem.B.dylib") if sys.platform == "darwin" else None',
  "if LIBC is not None:",
  "  LIBC.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]",
  "  LIBC.proc_listchildpids.restype = ctypes.c_int",
  "SZOMB, PROC_ALL_PIDS, PROC_PIDTBSDINFO, BSDINFO_SIZE = 5, 1, 3, 136",
  "if sys.platform.startswith('linux'):",
  "  try: ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)",
  "  except Exception: pass",
  "",
  "class _ForkProc:",
  "  def __init__(self, pid):",
  "    self.pid = pid",
  "    self.returncode = None",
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
  "def _spawn_gated(gr, gw, cmd):",
  "  pid = os.fork()",
  "  if pid == 0:",
  "    try:",
  "      os.setsid()",
  "      os.close(gw)",
  "      dn = os.open(os.devnull, os.O_RDWR)",
  "      os.dup2(dn, 0)",
  "      if dn > 2: os.close(dn)",
  "      go = os.read(gr, 1); os.close(gr)",
  '      if go != b"1": os._exit(130)',
  "      os.execvp(cmd[0], cmd)",
  "    except BaseException: os._exit(127)",
  "  return _ForkProc(pid)",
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
  "def darwin_children(pid):",
  "  if LIBC is None or pid <= 0: return []",
  "  cap = 64",
  "  while True:",
  "    pids = (ctypes.c_int * cap)()",
  "    n = LIBC.proc_listchildpids(pid, pids, ctypes.sizeof(pids))",
  "    if n <= 0: return []",
  "    if n < cap: return [pids[i] for i in range(n)]",
  "    cap *= 2",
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
  "class Supervisor:",
  "  def __init__(self, proc, tok=token):",
  "    self.proc = proc",
  "    self.leader = proc.pid",
  "    self.tok = tok",
  "    self.last_full = time.monotonic()",
  "    self.lock = SafeLock()",
  "    self.reap_lock = SafeLock()",
  "    self.stop = threading.Event()",
  "    self.armed = threading.Event()",
  "    self.leader_exited = threading.Event()",
  "    self.leader_reaped = False",
  "    self.tracked = {}",
  "    self.active_pids = {self.leader}",
  '    self.kq = select.kqueue() if sys.platform == "darwin" else None',
  "    self.watched = set()",
  '    r0 = darwin_one(self.leader) if sys.platform == "darwin" else linux_one(self.leader)',
  "    if r0 is not None:",
  "      self.tracked[(r0[0], r0[3])] = r0[5]",
  "      self.watch(r0[0])",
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
  "  def record_children(self, roots):",
  "    if LIBC is None: return",
  "    uid = os.getuid()",
  "    queue = [p for p in roots if p > 1]",
  "    seen = set(queue)",
  "    found = []",
  "    while queue:",
  "      parent = queue.pop()",
  "      for child in darwin_children(parent):",
  "        if child <= 1 or child in seen: continue",
  "        seen.add(child)",
  "        r = darwin_one(child, uid)",
  "        if r is not None:",
  "          found.append(r)",
  "          if not r[4]: queue.append(child)",
  "    with self.lock:",
  "      for r in found:",
  "        self.tracked[(r[0], r[3])] = r[5]",
  "        self.watch(r[0])",
  "        if not r[4]: self.active_pids.add(r[0])",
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
  "      self.active_pids = {p for p in live if not table[p][4]}",
  "    return table",
  "  def loop(self):",
  "    self.armed.set()",
  "    while not self.stop.is_set():",
  "      if self.kq is not None:",
  "        forked, exited = [], []",
  "        try:",
  "          evs = self.kq.control(None, 64, 0.01)",
  "          for ev in evs:",
  "            if ev.fflags & select.KQ_NOTE_FORK: forked.append(ev.ident)",
  "            if ev.fflags & select.KQ_NOTE_EXIT:",
  "              exited.append(ev.ident)",
  "              if ev.ident == self.leader: self.leader_exited.set()",
  "        except OSError: time.sleep(0.01)",
  "        if forked: self.record_children(forked)",
  "        with self.lock:",
  "          roots = list(self.active_pids)",
  "          for p in exited: self.active_pids.discard(p)",
  "        if roots: self.record_children(roots)",
  "        now = time.monotonic()",
  "        if now - self.last_full >= 0.1:",
  "          self.last_full = now",
  "          self.record(False)",
  "      else:",
  "        time.sleep(0.01)",
  "        self.record(False)",
  "  def wait_leader(self):",
  "    while not self.leader_exited.wait(0.01):",
  "      if os.getppid() != orig_ppid:",
  "        raise KeyboardInterrupt(signal.SIGINT)",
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
  "    if threading.current_thread() is not self.thread: self.thread.join(0.2)",
  "    if self.kq is not None:",
  "      try:",
  "        evs = self.kq.control(None, 64, 0)",
  "        forked = [ev.ident for ev in evs if ev.fflags & select.KQ_NOTE_FORK]",
  "        with self.lock: roots = list(self.active_pids)",
  "        if forked or roots: self.record_children(forked + roots)",
  "      except OSError: pass",
  "      try: self.kq.close()",
  "      except OSError: pass",
  "      self.kq = None",
  "  def terminate(self, signal_first=None, clean=False):",
  "    with self.lock:",
  "      roots = list(self.active_pids)",
  "      had_children = any(p != self.leader for p, _ in self.tracked)",
  "    if roots: self.record_children(roots)",
  "    if clean and not had_children and all(p == self.leader for p in roots):",
  "      return",
  "    table = self.record(False)",
  "    if clean:",
  "      prot, _ = ancestors(table)",
  "      with self.lock: keys = set(self.tracked)",
  "      if not any(p != self.leader and p not in prot and not r[4] and (p, r[3]) in keys for p, r in table.items()):",
  "        return",
  "    if signal_first is not None and not self.leader_reaped and self.leader > 1 and self.leader != os.getpgrp():",
  "      try: os.killpg(self.leader, signal_first)",
  "      except OSError: pass",
  "      wait_end = time.monotonic() + 0.03",
  "      while time.monotonic() < wait_end:",
  "        if self.proc.poll() is not None: break",
  "        time.sleep(0.005)",
  "    with self.reap_lock:",
  "      if not self.leader_reaped and self.leader > 1 and self.leader != os.getpgrp():",
  "        try: os.killpg(self.leader, signal.SIGKILL)",
  "        except OSError: pass",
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
  "      time.sleep(0.01)",
  "",
  "signal.signal(signal.SIGTERM, on_signal)",
  "signal.signal(signal.SIGINT, on_signal)",
  "gate_r, gate_w = -1, -1",
  "sup = None",
  "proc = None",
  "rc = 1",
  "interrupted = False",
  "try:",
  "  with defer_signals():",
  "    gate_r, gate_w = os.pipe()",
  "    proc = _spawn_gated(gate_r, gate_w, argv)",
  "    os.close(gate_r); gate_r = -1",
  "    sup = Supervisor(proc)",
  '    os.write(gate_w, b"1")',
  "    os.close(gate_w); gate_w = -1",
  "  sup.wait_leader()",
  "  rc = sup.reap_leader()",
  "  sup.halt()",
  "  sup.terminate(clean=True)",
  "except KeyboardInterrupt as exc:",
  "  interrupted = True",
  "  sig = exc.args[0] if exc.args and isinstance(exc.args[0], int) else (_pending_sig or signal.SIGINT)",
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
  "      if interrupted or (proc is not None and proc.returncode is None):",
  "        sup.terminate(signal_first=signal.SIGINT if interrupted else None)",
  "        try: sup.reap_leader()",
  "        except OSError: pass",
  "    elif proc is not None and proc.poll() is None:",
  "      try: os.killpg(proc.pid, signal.SIGKILL)",
  "      except OSError: pass",
  "      try: proc.wait()",
  "      except OSError: pass",
  "sys.exit(rc)",
].join("\n");

const buildDevEnv = Effect.fn("buildDevEnv")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  input: {
    readonly workspace: string;
    readonly home: string;
    readonly targetEnv: Readonly<Record<string, string>>;
    readonly patcherRoot?: string;
    readonly token: string;
  },
) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !isStrippedEnvKey(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(input.targetEnv)) {
    env[key] = value;
  }
  const patcherBin =
    input.patcherRoot === undefined ? undefined : path.join(path.resolve(input.patcherRoot), "node_modules", ".bin");
  const currentEntries = (env["PATH"] ?? "").split(":").filter((entry) => entry !== "" && entry !== patcherBin);
  const workspaceBin = path.join(input.workspace, "node_modules", ".bin");
  const hasWorkspaceBin = yield* fs.exists(workspaceBin).pipe(Effect.orElseSucceed(() => false));
  const pathEntries = hasWorkspaceBin ? [workspaceBin, ...currentEntries] : currentEntries;
  env["PATH"] = distinctPath(pathEntries.join(":"));
  env["T3CODE_HOME"] = input.home;
  const previous = env["BSTACK_RUN_IDS"]?.trim() ?? "";
  env["BSTACK_RUN_IDS"] = previous === "" ? input.token : `${previous},${input.token}`;
  return env;
});

const ensureWorkspaceDeps = Effect.fn("ensureWorkspaceDeps")(function* (
  spawner: ChildProcessSpawner["Service"],
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workspace: string,
  env: Readonly<Record<string, string>>,
) {
  const lockFile = path.join(workspace, "pnpm-lock.yaml");
  if (yield* fs.exists(lockFile).pipe(Effect.orElseSucceed(() => false))) {
    const installedLock = path.join(workspace, "node_modules", ".pnpm", "lock.yaml");
    const vpBin = path.join(workspace, "node_modules", ".bin", "vp");
    const hasVp = yield* fs.exists(vpBin).pipe(Effect.orElseSucceed(() => false));
    const hasInstalledLock = yield* fs.exists(installedLock).pipe(Effect.orElseSucceed(() => false));
    let matches = false;
    if (hasVp && hasInstalledLock) {
      const [wanted, current] = yield* Effect.all([
        fs.readFileString(lockFile).pipe(Effect.orElseSucceed(() => "")),
        fs.readFileString(installedLock).pipe(Effect.orElseSucceed(() => "")),
      ]);
      matches = wanted !== "" && wanted === current;
    }
    if (!matches) {
      const envFile = env["T3_PATCHER_ENV"];
      const hasEnvFile =
        envFile !== undefined && envFile !== "" && (yield* fs.exists(envFile).pipe(Effect.orElseSucceed(() => false)));
      const script = hasEnvFile
        ? 'OLD_PATH="$PATH"; . "$T3_PATCHER_ENV"; export PATH="$PWD/node_modules/.bin:$OLD_PATH:$PATH"; pnpm install --frozen-lockfile'
        : "pnpm install --frozen-lockfile";
      const installed = yield* run(spawner, "/bin/sh", ["-c", script], { cwd: workspace, env });
      if (installed.code !== 0) {
        return yield* stepFailed(
          `couldn't install workspace dependencies (exit ${installed.code}): ${(installed.stderr || installed.stdout).trim()}`,
        );
      }
    }
  }
  const envExample = path.join(workspace, ".env.example");
  const dotEnv = path.join(workspace, ".env");
  if (
    (yield* fs.exists(envExample).pipe(Effect.orElseSucceed(() => false))) &&
    !(yield* fs.exists(dotEnv).pipe(Effect.orElseSucceed(() => false)))
  ) {
    yield* fs.copyFile(envExample, dotEnv).pipe(Effect.ignore);
  }
});

/** Runs T3 Code's desktop dev mode in the foreground inside the workspace, stopping every started process on Ctrl-C. */
export const processDevRunner = (input: {
  readonly targetEnv: Readonly<Record<string, string>>;
  readonly patcherRoot?: string;
  readonly subscribeInterrupt?: (trigger: (signal: NodeJS.Signals) => void) => () => void;
}): Layer.Layer<DevRunner, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(DevRunner)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        run: Effect.fn("DevRunner.run")(function* (launch) {
          const token = yield* mintRunToken();
          const initialEnv = yield* buildDevEnv(fs, path, {
            workspace: launch.workspace,
            home: launch.home,
            targetEnv: input.targetEnv,
            ...(input.patcherRoot === undefined ? {} : { patcherRoot: input.patcherRoot }),
            token,
          });
          yield* ensureWorkspaceDeps(spawner, fs, path, launch.workspace, initialEnv);
          const childEnv = yield* buildDevEnv(fs, path, {
            workspace: launch.workspace,
            home: launch.home,
            targetEnv: input.targetEnv,
            ...(input.patcherRoot === undefined ? {} : { patcherRoot: input.patcherRoot }),
            token,
          });
          const hasDevRunner = yield* fs
            .exists(path.join(launch.workspace, "scripts", "dev-runner.ts"))
            .pipe(Effect.orElseSucceed(() => false));
          const argv: ReadonlyArray<string> = hasDevRunner
            ? [process.execPath, ...launch.args]
            : ["vp", "run", "dev:desktop", "--", "--home-dir", launch.home];
          const encodedArgv = yield* encodeArgv(argv).pipe(
            Effect.mapError((error) => stepFailed(`couldn't encode dev runner arguments: ${error.message}`)),
          );
          let interrupted = false;

          const code = yield* Effect.scoped(
            Effect.gen(function* () {
              const command =
                process.platform === "darwin" || process.platform === "linux"
                  ? ChildProcess.make("python3", ["-c", DEV_SUPERVISOR, token, encodedArgv], {
                      cwd: launch.workspace,
                      env: childEnv,
                      extendEnv: false,
                      stdin: "ignore",
                      stdout: "inherit",
                      stderr: "inherit",
                      detached: true,
                      killSignal: "SIGTERM",
                      forceKillAfter: "2 seconds",
                    })
                  : ChildProcess.make(argv[0] ?? process.execPath, argv.slice(1), {
                      cwd: launch.workspace,
                      env: childEnv,
                      extendEnv: false,
                      stdin: "ignore",
                      stdout: "inherit",
                      stderr: "inherit",
                    });
              const handle = yield* spawner.spawn(command);
              const forwardSignal = (signal: NodeJS.Signals): void => {
                interrupted = true;
                try {
                  process.kill(handle.pid, signal);
                } catch {
                  // Supervisor already exited.
                }
              };
              const subscribe =
                input.subscribeInterrupt ??
                ((trigger: (signal: NodeJS.Signals) => void) => {
                  const onSigint = (): void => trigger("SIGINT");
                  const onSigterm = (): void => trigger("SIGTERM");
                  process.on("SIGINT", onSigint);
                  process.on("SIGTERM", onSigterm);
                  return () => {
                    process.off("SIGINT", onSigint);
                    process.off("SIGTERM", onSigterm);
                  };
                });
              return yield* Effect.acquireUseRelease(
                Effect.sync(() => subscribe(forwardSignal)),
                () => handle.exitCode,
                (unsubscribe) => Effect.sync(unsubscribe),
              );
            }),
          ).pipe(Effect.mapError((error) => stepFailed(`couldn't run dev runner: ${error.message}`)));

          const outcome: DevExit = interrupted ? { kind: "interrupted" } : { kind: "exited", code };
          return outcome;
        }),
      };
    }),
  );
