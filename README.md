# T3 Patcher

T3 Patcher applies a stack of feature patches to the T3 Code app you have installed, checks them, builds the result and, if you ask, installs it.

A run:

1. Reads the installed app's version and checks out a fresh copy of T3 Code's source at that version's tag.
2. Applies each patch that is on, in stack order. A patch that doesn't apply cleanly is merged three ways. If conflicts are left, the resolver (an agent command) is asked to fix them. If any are still left, the run stops.
3. Runs the target's checks and each patch's checks.
4. Builds the app.
5. Runs each patch's journeys against the built app.
6. Saves every patch whose diff changed, rebased onto this version, so the patches follow T3 Code's releases.
7. If install was chosen, replaces the installed app and keeps a backup of the old one, and writes the installed record.
8. After an install that passed, runs the [companion upgrades](#companion-upgrades) in settings, if any.

The run stops at the first step that fails and skips the rest. The last run's report is kept and is shown when the app opens again.

## Install on a new machine

These steps take a Mac with T3 Code installed but no patcher and leave it running the patched app. An agent can follow them as written.

Requirements: macOS 15.6 or later on Apple Silicon (the pinned Node.js and pnpm and the default desktop build are `arm64`, and this floor covers Playwright's Chromium too), Xcode 26 or its Command Line Tools with the macOS 26 SDK (`xcode-select --install`, for `git`, the system C/C++ toolchain, and T3 Code's Apple Speech helper targeting `macos26.0`), Rust / `cargo` on `PATH` (with the `aarch64-apple-darwin` target, for T3 Code's desktop build), Python 3.11.4 or later as `python3` on `PATH` (macOS's `/usr/bin/python3` is 3.9), T3 Code installed at `/Applications/T3 Code (Beta).app`, and the `claude` CLI on `PATH` and signed in if you keep the default conflict resolver (patches that don't apply cleanly to your T3 Code version are resolved with `claude -p`, which fails without a login, so run `claude` once and sign in from the terminal or runner that will run step 3). Node.js and pnpm don't need to be installed: the scripts download pinned copies.

1. Clone the repository somewhere permanent, because the installed app runs updates from this checkout later:

   ```sh
   git clone https://github.com/BrettHamlin/t3-patcher.git ~/Code/t3-patcher
   cd ~/Code/t3-patcher
   ```

2. Write the settings. `init` needs a work folder for source checkouts and builds (several GB). Pass one with `--work`, or set `$BSTACK_CACHE_DIR` or `cache_dir` in `~/.config/b-stack/config.toml` to the absolute path of an existing folder (create it first; no leading `~`, and in the file use double quotes, as in `cache_dir = "/Users/you/.cache"`) and leave `--work` out:

   ```sh
   python3 scripts/patcher.py init --work ~/.cache/t3-patcher
   ```

   `init` snapshots your `PATH` into `<work>/build-env/env.sh`, so `cargo` should be on `PATH` before you run it (or add it to that file afterward). The first command downloads the pinned tools and builds the patcher, so it takes a few minutes.

3. Quit T3 Code, then apply the stack and install it. The install refuses to replace a running app, and quitting T3 Code stops every agent running inside it, so an agent hosted by that app must hand this step and step 4 to a terminal or runner that keeps going after T3 Code exits:

   ```sh
   python3 scripts/patcher.py apply --install
   ```

   Every patch in `patches/` is on by default. Run `python3 scripts/patcher.py status` first and `python3 scripts/patcher.py disable <id>` for any you don't want. The run checks out T3 Code's source at the installed version, applies the patches, installs dependencies and runs the checks, builds the app, runs each patch's journeys, and replaces the app, keeping a backup of the old one under `<work>/backups`.

4. Open T3 Code. With `patch-updates` enabled (the default), it reads `~/.t3/userdata/patcher/installed.json` and offers patch updates from then on.

If a step fails, the command exits 1 and names the failed step. `python3 scripts/patcher.py status` shows the last run, and its logs are under `<work>/logs`.

## Where things live

- `patches/<id>/` in this repository: the patches.
- `presets/` in this repository: shared T3 Code keybindings (`presets/keybindings.json`) and custom CSS theme (`presets/themes/sidebar-status-colors.json`).
- `~/.t3/userdata/patcher/`: the patcher's user data. It holds `settings.json`, the stack (order, and which patches are on), the last run's report and `installed.json`. It sits outside the app, so it survives T3 Code upgrades. Pass `--userdata <folder>` to use another folder.
- `~/.t3/userdata/patches/<id>/`: runtime configuration for a patched feature, kept by that feature.
- The work folder (`work` in settings): source checkouts, logs, journey evidence and backups of replaced apps. `init` puts it at `<cache folder>/t3-patcher`. The cache folder comes from `$BSTACK_CACHE_DIR`, or `cache_dir` in `~/.config/b-stack/config.toml`.

## Command line

Every operation in the window except managing patch repositories (in the window, or `repos` in settings.json) is also a command, for agents and scripts:

```sh
python3 scripts/patcher.py <command> [--userdata <folder>]
```

The script installs the pinned tools, builds the app if its sources changed, and runs `node apps/desktop/dist/cli.cjs` with the same arguments.

| Command | What it does |
| --- | --- |
| `init [--patches <folder>] [--work <folder>] [--force]` | Writes default settings. Patches default to this repository's `patches/`. Existing settings are kept unless `--force` is given. Writes the build environment (every cache, the Playwright browsers included, under `<work>/build-env`) and links `~/Library/Caches/electron` there, because electron-builder downloads Electron to that folder whatever the environment says. |
| `status` | Shows the settings path, the installed version, the stack in order (on/off and titles), the last run (with its companions) and the companions in settings. |
| `apply [--install]` | Runs the stack and prints each step as it changes (`[status] kind name — note`), then, after an install that passed, each companion (see [Companion upgrades](#companion-upgrades)). Exits 1 if a step failed; companions never change the exit code. |
| `update [--t3 <version>] [--relaunch <pid>]` | Brings the published patches up to date: a clone of each patch repository that's on (see below), at `<work>/repos/<name>`, cloned the first time, then fast-forwarded to its branch (or reset to it, as it's a cache nothing else edits), so the checkout you author patches in is never touched. Patches new there join the stack on. Then applies the stack with the published patches of every repository that's on and installs it; where two repositories have a patch of the same name, the first's is used. `--t3` builds that T3 Code version instead of the installed one; patches rebased onto it aren't saved (publish them from a workspace). `--relaunch` quits the app with that pid before replacing it and opens it again after. Each report is saved as the last run as it changes; it starts with a `pull` step for each repository and says what's updated. Nothing is installed unless every step passes. |
| `index [--patches <folder>]` | Writes `index.json`, the feed, in the patches folder (this repository's by default). |
| `workspace <id>` | Opens a workspace for patch `<id>` (new or existing) and prints its folder. The workspace is a checkout of the installed version with the patches before `<id>` applied. |
| `dev <id>` | Opens (or reuses, keeping uncaptured edits) the workspace for patch `<id>`, prints the workspace folder and an isolated `--home-dir` under `<work>`, and runs T3 Code's desktop dev mode (`node scripts/dev-runner.ts dev:desktop`, equivalent to `vp run dev:desktop`) in the foreground without touching `~/.t3` or the installed app. Exits with the dev runner's exit code (or 130 on Ctrl-C after stopping every process it started). |
| `capture <id> --title <t> --summary <s>` | Saves the workspace's uncommitted changes as patch `<id>`. |
| `enable <id>`, `disable <id>` | Turns a patch on or off. |
| `move <id> up\|down` | Moves a patch one place earlier or later in the stack. |
| `companions list` | Lists the companions in settings, in order: on or off, folder, command and timeout. |
| `companions run [--id <id>]` | Runs the companions that are on, in order, or just `<id>` (even when it's off), the same way an install does, and records them in the last run. Exits 1 if one didn't pass. |

On an error, a command prints one line and exits with a non-zero code.

## Patch format

`patches/<id>/changes.patch` is a git diff (`git diff --binary --full-index`) of the patch's changes.

`patches/<id>/patch.json` describes it:

| Field | Meaning |
| --- | --- |
| `id` | The patch's name: lowercase letters, digits and `-`, up to 48 characters. It matches the folder's name. |
| `title`, `summary` | What the patch does, as shown in the stack. |
| `version` | A whole number from 1; 1 when missing. Raise it with each change you publish: that's how the patched app sees an update. `capture` keeps it. |
| `base` | `{ "version", "commit" }`: the T3 Code version and upstream commit the diff was last made against. |
| `checks` | `[{ "name", "run" }]`: shell commands run in the source folder after every patch is applied. |
| `journeys` | `[{ "name", "proves", "run" }]`: at least one. Each is a shell command that drives the built app (run in the source folder after the build), with what it proves. |

## Updates

Patch updates are published from this repository's `main` branch: merging a pull request is a release. `patches/index.json` lists every patch's `id`, `title`, `summary` and `version`, sorted by id; run `python3 scripts/patcher.py index` after changing a patch (a test fails when it's stale). The app reads it from `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/patches/index.json`.

The repositories `update` pulls are the `repos` in settings, managed under Repositories in the window: each a git URL (https, ssh, file or a local path) and branch, with its patches in `patches/`, on or off, in order, and optionally the URL of its feed (worked out for GitHub and GitLab). Settings start with this repository's `main`, on; any repository can be added, turned off and on, or removed, this one included. The patcher updates itself only from its own repository (the origin of the checkout it runs from), when that repository is on and has `scripts/patcher.py`; never from another patch repository. `<userdata>/feeds.json` lists the feeds of the repositories that are on (`""` for one with none), saved whenever they change and at each install.

After an install that passed, `<userdata>/installed.json` records `t3Version`, each installed patch's `{ id, version }`, `installedAt`, `feeds` (the feed of each repository that's on at the install, in order) and `feed` (the first of them, or empty, for patched apps from before `feeds`), and `update`: `{ command, cwd, path }`, the absolute command that runs `update` with this user data folder and the PATH the patcher ran with, which the app runs it with (each folder once). `update` is left out when the checkout holding the patches folder has no `scripts/patcher.py` (e.g. an install from the packaged window); the app then says to update from the command line. The install step writes the record as soon as the app is replaced, before it's opened again. A patched T3 Code reads it and, on each check, the feeds in `feeds.json` (else the record's `feeds`, else `feed`) in order: a repository's patch wins over a later one's of the same name, and a feed it can't read (or a repository with none) leaves out the later ones too, since their versions of its patches wouldn't be installed. It uses them to offer new patch versions, newly published patches (unless disabled in `stack.json`) and new T3 Code versions, and runs that command to install them.

## Companion upgrades

A machine that only gets updates through the patcher can keep other tools current too: `companions` in `settings.json` lists their upgrade commands, which run after every install that passes, from `apply --install`, `update` (what a patched T3 Code runs) or the window.

```json
"companions": [
  { "id": "ai-insight", "cwd": "/Users/<you>/Code/ai-insight-mcp", "command": ["deploy/upgrade.sh", "--json"] }
]
```

| Field | Meaning |
| --- | --- |
| `id` | The companion's name: lowercase letters, digits and `-`, up to 48 characters, each one different. |
| `cwd` | The absolute path of the folder the command runs in. |
| `command` | The program and its arguments, run without a shell. A relative program path (`deploy/upgrade.sh`) is taken from `cwd`. |
| `enabled` | `true` when missing. One that's off only runs when named with `companions run --id`. |
| `timeoutSeconds` | 3600 when missing, 604800 (a week) at most. A command still running then is stopped (SIGTERM to its process group, SIGKILL 10 seconds later) and recorded as timed out. |

The contract for a companion's command:

- Exit 0 means it's ok (warnings allowed); any other exit means it failed.
- Its last non-empty stdout line may be a one-line JSON summary, kept in the result.
- Its logs go to stderr.
- It runs with the patcher's environment: an update from the app has the PATH recorded in `installed.json`, but the window opened from Finder has macOS's minimal PATH, so name the program by its path (or as a script that sets its own PATH, like ai-insight's `deploy/upgrade.sh`), not just `node` or `uv`.
- It finishes its work before it exits: anything it leaves running in its process group is stopped. Services it restarts belong to launchd or systemd.

They run in list order, one at a time, once the install step has replaced the app and, for an update from the app, opened it again, so T3 Code is never kept waiting on them. A companion that fails or times out doesn't stop the next one, and never undoes the install or changes the run's result or exit code. Each one's result (`id`, `status`: `passed`, `failed` or `timed-out`, `exitCode`, `durationMs`, `lastLine` and its JSON as `summary`, `stderrTail`, and `log`) is added to the last run's report (`<userdata>/last-run.json`, as `companions`) as it goes, and shown under the run in the window and by `status`. Each one's output goes to `<work>/logs/companions/<id>.log`, replaced by its next run. A companion killed by a signal fails with no exit code, keeping what it wrote; one a stopped patcher left unfinished shows as failed, interrupted. The run holds the work folder's lock until the last companion finishes, so a run started meanwhile (another update from the app, an apply, a stack change) is refused as busy until they're done. `companions run` records each companion in place of its earlier result, keeping the others'.

## Presets (Keybindings & Custom CSS Theme)

This repository also publishes shared T3 Code hotkeys and custom CSS theme files under `presets/`:

- **Keybindings:** `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/presets/keybindings.json`
- **Theme (`sidebar-status-colors`):** `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/presets/themes/sidebar-status-colors.json`

### Instructions for a T3 Code agent

When asked to apply the presets from this README on a T3 Code instance, do both of the following:

1. **Install the custom keybindings**
   - Locate T3 Code's userdata directory (default `~/.t3/userdata`; check `t3_theme_read`'s `themesDir` parent if unsure).
   - If `<userdata>/keybindings.json` already exists, back it up first (e.g., `keybindings.backup-<timestamp>.json`).
   - Download `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/presets/keybindings.json` and write it to `<userdata>/keybindings.json` (verify it is valid JSON before replacing).

2. **Install and activate the `sidebar-status-colors` CSS theme**
   - Call `t3_theme_read` first to inspect the current theme state and `themesDir`.
   - Download `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/presets/themes/sidebar-status-colors.json` and parse it as JSON.
   - Call `t3_theme_set` with:
     - `themeId`: `"sidebar-status-colors"`
     - `theme`: the exact parsed JSON object from `sidebar-status-colors.json`
   - If `t3_theme_set` is unavailable in the environment, write the JSON file to `<themesDir>/sidebar-status-colors.json` (typically `~/.t3/userdata/themes/sidebar-status-colors.json`) and set `"defaultTheme": "sidebar-status-colors"` in `<userdata>/settings.json`.

3. **Verify and report back**
   - Confirm `<userdata>/keybindings.json` is in place and valid JSON, and `t3_theme_read` reports `"current": "sidebar-status-colors"`.
   - Mention if T3 Code needs a reload/restart for keybindings to take effect.

## Model Routing & Evals

The `model-routing` patch adds eval-driven, quota-aware model routing (`t3_resolve_models`), the **Settings → Model Routing** UI, and the eval runner. It is **100% Git-backed** (no ClickHouse or external database required): benchmarks, catalog mappings, and eval records live in a Git ledger cloned to `<userdata>/patches/model-routing/ledger/` and configured in `<userdata>/patches/model-routing/config.json`.

On a fresh install, `model-routing` starts in unconfigured mode (no ledger directory created and no evals shown) until a ledger remote is configured. (Note: the patcher install steps above target Apple Silicon macOS; the steps below assume T3 Code is already running with the `model-routing` patch installed.)

### Instructions for a T3 Code agent

When asked to set up Model Routing and Evals on a T3 Code instance, do the following:

1. **Verify the installed `model-routing` patch is up to date**
   - Compare the installed `model-routing` version in `<userdata>/patcher/installed.json` (default `~/.t3/userdata/patcher/installed.json`) against the latest version in `https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/patches/index.json` (or `patches/index.json` in the local `t3-patcher` checkout after `git pull`).
   - If `model-routing` is missing or behind the published version, stop and have the user update the patched app first (via the **Patch Updates** prompt in T3 Code, or by quitting T3 Code and running `python3 scripts/patcher.py update` in the `t3-patcher` checkout). Older versions lack the live eval-turn bridge and will fail closed with `gate_failed`.

2. **Check current status**
   - Call `t3_model_routing_status` (discover it via `tool_search` if deferred) to see whether a ledger remote is already configured and which provider models are discovered on this machine.

3. **Configure the ledger remote**
   - Decide which Git repository to use as the eval ledger (ask the user if not specified):
     - **Shared ledger:** `https://github.com/BrettHamlin/t3-eval-ledger.git` (shares all benchmark definitions and recorded model scores across machines; requires Git access to that private repo).
     - **Isolated / work ledger:** Create a new private Git repository with:
       - `overrides.json` containing `{"bans":[]}` (required schema; `{}` is rejected).
       - `catalog-additions.json` containing `{"additions":[]}` (required schema; or copied from an existing ledger).
       - Either copy `evals.json` and `evals/` from an existing ledger checkout you have access to, **or** start with `evals.json` containing `{"defaultOptionTargets":[{}],"evals":[]}` and register benchmarks afterward via `t3_model_routing_save_benchmark`.
       - Commit and push to `main`, then use that repo's URL.
   - Call `t3_model_routing_update_config` with `{ "ledgerRemoteUrl": "<repo-url>" }`.

4. **Sync the ledger**
   - Call `t3_model_routing_sync` to clone (or pull) the ledger into `<userdata>/patches/model-routing/ledger/`.

5. **Check routes, catalog mappings, and unevaluated models**
   - Call `t3_model_routing_status` again.
   - Verify prerequisites before running any evals: the target providers must be signed in on this machine, benchmark runtimes (e.g. `node` for `node evals/.../run.mjs`) must be on `PATH`, and any proxy-backed routes must be attested via `t3_model_routing_set_route_trust` (official direct drivers are trusted automatically).
   - If any discovered provider model IDs are uncataloged, map them with `t3_model_routing_map_catalog`.
   - If `unevaluatedModels` is non-empty for the models the user wants routed on this machine, offer to run evals via `t3_model_routing_run_eval` (pass `wait: false` for long runs and check progress with `t3_model_routing_status`), or skip unwanted models with `t3_model_routing_skip_eval`.

6. **Verify live routing**
   - Pick an `evalId` that exists in the synced ledger (from `t3_model_routing_status`'s `evals` list, e.g. `"code-review"`) and has at least one passing record for an available route, then call `t3_resolve_models` with a full slot request:
     ```json
     {
       "slots": [
         {
           "slot": "reviewer",
           "access": "read_only",
           "structuredOutput": false,
           "weight": "heavy",
           "requiresEvals": ["code-review"]
         }
       ]
     }
     ```
   - Confirm it returns `status: "ok"` with an assignment (if the ledger is brand new and has no passing records yet, run at least one eval first).
   - Note for `tstack` skills: `sol-loop` calls `t3_resolve_models` automatically; `full-send` enables dynamic routing when `FULLSEND_DYNAMIC_ROUTING=1` is set in the environment.



