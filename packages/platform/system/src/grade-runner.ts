import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const ADAPTER_SOURCE: string =
  '// Grading adapter over the applied model-routing patch: dispatches every op to the patch\'s real\n// catalog, profile, options, eval, record, digest, and ledger-service code.\nimport * as NodeChildProcess from "node:child_process";\nimport * as NodeFS from "node:fs";\nimport * as NodeModule from "node:module";\nimport * as NodeOS from "node:os";\nimport * as NodePath from "node:path";\nimport * as NodeURL from "node:url";\n\nconst repoRoot = import.meta.dirname;\nconst serverRequire = NodeModule.createRequire(NodePath.join(repoRoot, "apps/server/package.json"));\nconst loadServerPkg = (spec) => import(NodeURL.pathToFileURL(serverRequire.resolve(spec)).href);\n\nconst NodeServices = await loadServerPkg("@effect/platform-node/NodeServices");\nconst Context = await loadServerPkg("effect/Context");\nconst Duration = await loadServerPkg("effect/Duration");\nconst Effect = await loadServerPkg("effect/Effect");\nconst Exit = await loadServerPkg("effect/Exit");\nconst Layer = await loadServerPkg("effect/Layer");\nconst Option = await loadServerPkg("effect/Option");\nconst Scope = await loadServerPkg("effect/Scope");\nconst TestClock = await loadServerPkg("effect/testing/TestClock");\n\nimport * as ServerConfig from "./apps/server/src/config.ts";\nimport { BUNDLED_MODEL_MANIFEST } from "./apps/server/src/provider/ModelManifest.ts";\nimport {\n  BUILTIN_CANONICAL_CATALOG_ENTRIES,\n  ModelRoutingLedgerService,\n  canonicalJson,\n  computeEvalDigest,\n  computePolicyDigestFromDir,\n  createCanonicalCatalog,\n  encodeRecordPath,\n  layerModelRoutingLedgerService,\n  lookupHarnessProfile,\n  normalizeOptions,\n  resolveRecordConflict,\n  validateCatalogAdditionsFile,\n  validateEvalsFile,\n  validateOverridesFile,\n  validateRecordAtPath,\n} from "./apps/server/src/modelRouting/index.ts";\n\nconst GIT_AUTHOR = [\n  "-c",\n  "user.name=Adapter Peer",\n  "-c",\n  "user.email=peer@t3.local",\n  "-c",\n  "commit.gpgsign=false",\n];\n\nfunction git(args, cwd) {\n  const res = NodeChildProcess.spawnSync("git", args, {\n    cwd,\n    encoding: "utf8",\n    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },\n  });\n  return {\n    code: res.status ?? 1,\n    stdout: (res.stdout ?? "").trim(),\n    stderr: (res.stderr ?? "").trim(),\n  };\n}\n\nfunction gitOk(args, cwd) {\n  const res = git(args, cwd);\n  if (res.code !== 0) {\n    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);\n  }\n  return res.stdout;\n}\n\nfunction readCommittedPolicyForCompare(cloneDir) {\n  const head = git(["rev-parse", "--verify", "HEAD"], cloneDir);\n  if (head.code !== 0) return null;\n  const evalsRaw = git(["show", "HEAD:evals.json"], cloneDir);\n  const overridesRaw = git(["show", "HEAD:overrides.json"], cloneDir);\n  if (evalsRaw.code !== 0 || overridesRaw.code !== 0) return null;\n  const evals = JSON.parse(evalsRaw.stdout);\n  const overrides = JSON.parse(overridesRaw.stdout);\n  const lsRes = git(["ls-tree", "-r", "--name-only", "-z", "HEAD"], cloneDir);\n  const records = {};\n  if (lsRes.code === 0) {\n    for (const rel of lsRes.stdout\n      .split("\\0")\n      .filter((p) => p.startsWith("records/") && p.endsWith(".json"))) {\n      const recRes = git(["show", `HEAD:${rel}`], cloneDir);\n      if (recRes.code !== 0) return null;\n      records[rel] = JSON.parse(recRes.stdout);\n    }\n  }\n  return { evals, bans: overrides.bans, records };\n}\n\nfunction checkBootstrappedOriginValid(originDir) {\n  const evalsRes = git(["--git-dir", originDir, "show", "HEAD:evals.json"]);\n  const overridesRes = git(["--git-dir", originDir, "show", "HEAD:overrides.json"]);\n  const additionsRes = git(["--git-dir", originDir, "show", "HEAD:catalog-additions.json"]);\n  const lsRes = git(["--git-dir", originDir, "ls-tree", "-r", "--name-only", "-z", "HEAD"]);\n  if (\n    evalsRes.code !== 0 ||\n    overridesRes.code !== 0 ||\n    additionsRes.code !== 0 ||\n    lsRes.code !== 0\n  ) {\n    return false;\n  }\n  try {\n    const evals = JSON.parse(evalsRes.stdout);\n    const overrides = JSON.parse(overridesRes.stdout);\n    const additions = JSON.parse(additionsRes.stdout);\n    const evalsOk = canonicalJson(evals) === canonicalJson({ defaultOptionTargets: [], evals: [] });\n    const overridesOk = canonicalJson(overrides) === canonicalJson({ bans: [] });\n    const parsedAdditions = validateCatalogAdditionsFile(additions);\n    const additionsOk =\n      Option.isSome(parsedAdditions) && parsedAdditions.value.additions.length === 0;\n    const recordFiles = lsRes.stdout\n      .split("\\0")\n      .filter((entry) => entry.startsWith("records/") && entry.endsWith(".json"));\n    return evalsOk && overridesOk && additionsOk && recordFiles.length === 0;\n  } catch {\n    return false;\n  }\n}\n\nfunction seedOrigin(sandbox, sampleRecord) {\n  const originDir = NodePath.join(sandbox, "origin.git");\n  const peerDir = NodePath.join(sandbox, "peer");\n  NodeFS.mkdirSync(originDir, { recursive: true });\n  gitOk(["init", "--bare", "-b", "main"], originDir);\n  gitOk(["clone", originDir, peerDir], sandbox);\n\n  const evalId = sampleRecord?.evalId ?? "coding_eval";\n  const evalVersion = sampleRecord?.evalVersion ?? 1;\n\n  NodeFS.mkdirSync(NodePath.join(peerDir, "evals"), { recursive: true });\n  NodeFS.mkdirSync(NodePath.join(peerDir, "records"), { recursive: true });\n  NodeFS.writeFileSync(\n    NodePath.join(peerDir, "evals", "run.mjs"),\n    \'console.log(JSON.stringify({ score: 1, passed: true, sampleCount: 1, runIds: [], summary: "ok" }));\\n\',\n  );\n  NodeFS.writeFileSync(\n    NodePath.join(peerDir, "evals.json"),\n    `${canonicalJson({\n      defaultOptionTargets: [],\n      evals: [\n        {\n          evalId,\n          evalVersion,\n          name: "Seeded Eval",\n          command: ["node", "evals/run.mjs"],\n          inputs: ["evals/run.mjs"],\n          passBar: 0.8,\n          harnessAccess: "read_only",\n          requiresStructuredOutput: false,\n        },\n      ],\n    })}\\n`,\n  );\n  NodeFS.writeFileSync(\n    NodePath.join(peerDir, "catalog-additions.json"),\n    `${canonicalJson({ additions: [] })}\\n`,\n  );\n  NodeFS.writeFileSync(\n    NodePath.join(peerDir, "overrides.json"),\n    `${canonicalJson({ bans: [] })}\\n`,\n  );\n  NodeFS.writeFileSync(NodePath.join(peerDir, "records", ".gitkeep"), "");\n\n  gitOk(["add", "."], peerDir);\n  gitOk([...GIT_AUTHOR, "commit", "-m", "Seed ledger"], peerDir);\n  gitOk(["push", "-u", "origin", "HEAD:main"], peerDir);\n\n  return { originDir, peerDir };\n}\n\nfunction writeConfig(homeDir, config) {\n  const rootDir = NodePath.join(homeDir, "userdata", "patches", "model-routing");\n  NodeFS.mkdirSync(rootDir, { recursive: true });\n  NodeFS.writeFileSync(NodePath.join(rootDir, "config.json"), `${JSON.stringify(config)}\\n`);\n}\n\nfunction peerCommitBan(peerDir, ban, message) {\n  gitOk(["pull", "--ff-only", "origin", "main"], peerDir);\n  NodeFS.writeFileSync(\n    NodePath.join(peerDir, "overrides.json"),\n    `${canonicalJson({ bans: [ban] })}\\n`,\n  );\n  gitOk(["add", "--", "overrides.json"], peerDir);\n  gitOk([...GIT_AUTHOR, "commit", "-m", message], peerDir);\n  gitOk(["push", "origin", "HEAD:main"], peerDir);\n}\n\nfunction peerCommitRecord(peerDir, record) {\n  gitOk(["pull", "--ff-only", "origin", "main"], peerDir);\n  const recPath = encodeRecordPath(record);\n  const fullPath = NodePath.join(peerDir, ...recPath.split("/"));\n  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });\n  NodeFS.writeFileSync(fullPath, `${canonicalJson(record)}\\n`);\n  gitOk(["add", "--", recPath], peerDir);\n  gitOk([...GIT_AUTHOR, "commit", "-m", `Peer record ${recPath}`], peerDir);\n  gitOk(["push", "origin", "HEAD:main"], peerDir);\n  return recPath;\n}\n\nfunction setPushBlocked(originDir, blocked) {\n  const hookPath = NodePath.join(originDir, "hooks", "pre-receive");\n  if (blocked) {\n    NodeFS.mkdirSync(NodePath.dirname(hookPath), { recursive: true });\n    NodeFS.writeFileSync(hookPath, "#!/bin/sh\\nexit 1\\n", { mode: 0o755 });\n  } else {\n    NodeFS.rmSync(hookPath, { force: true });\n  }\n}\n\nasync function runLedgerScenario(input) {\n  const sandbox = NodeFS.mkdtempSync(NodePath.join((process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir()), "t3-mr-grade-"));\n  const homeDir = NodePath.join(sandbox, "t3-home");\n  NodeFS.mkdirSync(homeDir, { recursive: true });\n\n  try {\n    return await Effect.runPromise(\n      Effect.gen(function* () {\n        yield* TestClock.setTime(1_794_000_000_000);\n\n        const startService = Effect.fn("gradeAdapter.startService")(function* () {\n          const scope = yield* Scope.make();\n          const layer = layerModelRoutingLedgerService.pipe(\n            Layer.provide(ServerConfig.layerTest(sandbox, homeDir)),\n          );\n          const ctx = yield* Layer.buildWithScope(layer, scope);\n          const service = Context.get(ctx, ModelRoutingLedgerService);\n          yield* service.start;\n          return {\n            service,\n            close: Scope.close(scope, Exit.void),\n          };\n        });\n\n        const withRealEvalDigest = Effect.fn("gradeAdapter.withRealEvalDigest")(\n          function* (peerDir, record) {\n            if (!record) return undefined;\n            const digest = yield* computeEvalDigest(peerDir, {\n              command: ["node", "evals/run.mjs"],\n              inputs: ["evals/run.mjs"],\n            });\n            return { ...record, evalDigest: digest };\n          },\n        );\n\n        const observe = Effect.fn("gradeAdapter.observe")(function* (opts) {\n          const { service, originDir, targetRecordPath, skipAborted, mask } = opts;\n          const status = yield* service.getStatus;\n          const activeSnap = yield* service.getActiveSnapshot;\n          const cloneExists = NodeFS.existsSync(service.ledgerDir);\n\n          let headMatchesOrigin = null;\n          if (mask.headMatchesOrigin && originDir && cloneExists) {\n            const cloneHead = git(["rev-parse", "--verify", "HEAD"], service.ledgerDir);\n            const originHead = git(["--git-dir", originDir, "rev-parse", "--verify", "HEAD"]);\n            headMatchesOrigin =\n              cloneHead.code === 0 &&\n              originHead.code === 0 &&\n              cloneHead.stdout === originHead.stdout;\n          }\n\n          let autocrlfIsFalse = null;\n          if (mask.autocrlfIsFalse && cloneExists) {\n            const res = git(["config", "core.autocrlf"], service.ledgerDir);\n            autocrlfIsFalse = res.code === 0 && res.stdout === "false";\n          }\n\n          let targetRecordStatus = null;\n          if (mask.targetRecordStatus && targetRecordPath && cloneExists) {\n            const show = git(["show", `HEAD:${targetRecordPath}`], service.ledgerDir);\n            if (show.code === 0) {\n              try {\n                targetRecordStatus = JSON.parse(show.stdout).status ?? null;\n              } catch {\n                targetRecordStatus = null;\n              }\n            }\n          }\n\n          let activeSnapshotMatchesCommittedHead = null;\n          if (mask.activeSnapshotMatchesCommittedHead && cloneExists) {\n            const committed = readCommittedPolicyForCompare(service.ledgerDir);\n            if (committed && activeSnap) {\n              activeSnapshotMatchesCommittedHead =\n                canonicalJson(committed) ===\n                canonicalJson({\n                  evals: activeSnap.evals,\n                  bans: activeSnap.overrides.bans,\n                  records: activeSnap.records,\n                });\n            } else {\n              activeSnapshotMatchesCommittedHead = false;\n            }\n          }\n\n          let bootstrappedEmptyFilesValid = null;\n          if (mask.bootstrappedEmptyFilesValid && originDir) {\n            bootstrappedEmptyFilesValid = checkBootstrappedOriginValid(originDir);\n          }\n\n          return {\n            ok: true,\n            ledgerNotConfigured: status.setupStatus === "ledger_not_configured",\n            ledgerDirExists: mask.ledgerDirExists ? cloneExists : null,\n            policyAvailable: status.policyAvailable,\n            headMatchesOrigin,\n            autocrlfIsFalse,\n            unpushedCount: mask.unpushedCount ? status.unpushedCount : null,\n            hasLastSyncError: status.lastSyncError !== null,\n            policyStale: mask.policyStale ? status.policyStale : null,\n            hasLastPulledAt: mask.hasLastPulledAt ? status.lastPulledAt !== null : null,\n            skipAborted: mask.skipAborted ? skipAborted : null,\n            targetRecordStatus,\n            activeSnapshotMatchesCommittedHead,\n            bootstrappedEmptyFilesValid,\n          };\n        });\n\n        const scenario = input.scenario;\n\n        if (scenario === "not_configured") {\n          const inst = yield* startService();\n          yield* inst.service.sync;\n          const out = yield* observe({\n            service: inst.service,\n            mask: {\n              ledgerDirExists: true,\n              hasLastPulledAt: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "unreachable_remote_before_first_pull") {\n          writeConfig(homeDir, { ledgerRemoteUrl: NodePath.join(sandbox, "missing-origin.git") });\n          const inst = yield* startService();\n          const out = yield* observe({\n            service: inst.service,\n            mask: {\n              hasLastPulledAt: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "bootstrap_empty_remote") {\n          const originDir = NodePath.join(sandbox, "empty-origin.git");\n          NodeFS.mkdirSync(originDir, { recursive: true });\n          gitOk(["init", "--bare", "-b", "main"], originDir);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              activeSnapshotMatchesCommittedHead: true,\n              bootstrappedEmptyFilesValid: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "existing_clone_origin_fallback") {\n          const { originDir, peerDir } = seedOrigin(sandbox);\n          const rootDir = NodePath.join(homeDir, "userdata", "patches", "model-routing");\n          NodeFS.mkdirSync(rootDir, { recursive: true });\n          gitOk(["clone", originDir, NodePath.join(rootDir, "ledger")], sandbox);\n          peerCommitBan(\n            peerDir,\n            {\n              canonicalModel: "claude-opus-5-5",\n              reason: "fallback-ban",\n              since: "2026-11-10T00:00:00.000Z",\n            },\n            "Add fallback ban",\n          );\n          const inst = yield* startService();\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "divergent_record_merge") {\n          const { originDir, peerDir } = seedOrigin(\n            sandbox,\n            input.localRecord ?? input.remoteRecord,\n          );\n          const localRecord = yield* withRealEvalDigest(peerDir, input.localRecord);\n          const remoteRecord = yield* withRealEvalDigest(peerDir, input.remoteRecord);\n          const recPath = encodeRecordPath(localRecord);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          setPushBlocked(originDir, true);\n          let skipAborted = null;\n          if (localRecord.status === "skipped") {\n            const res = yield* inst.service.skipRecord(localRecord);\n            skipAborted = res.status === "aborted";\n          } else {\n            yield* inst.service.writeRecord(localRecord);\n          }\n          setPushBlocked(originDir, false);\n          peerCommitRecord(peerDir, remoteRecord);\n          yield* inst.service.sync;\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            targetRecordPath: recPath,\n            skipAborted,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              skipAborted: localRecord.status === "skipped",\n              targetRecordStatus: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "offline_retry_queue") {\n          const { originDir, peerDir } = seedOrigin(sandbox, input.localRecord);\n          const localRecord = yield* withRealEvalDigest(peerDir, input.localRecord);\n          const recPath = encodeRecordPath(localRecord);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          let inst = yield* startService();\n          const parkedOrigin = NodePath.join(sandbox, "origin-parked.git");\n          NodeFS.renameSync(originDir, parkedOrigin);\n          yield* inst.service.writeRecord(localRecord);\n\n          if (input.observeAt === "while_offline") {\n            const out = yield* observe({\n              service: inst.service,\n              originDir: parkedOrigin,\n              targetRecordPath: recPath,\n              mask: {\n                ledgerDirExists: true,\n                headMatchesOrigin: true,\n                autocrlfIsFalse: true,\n                unpushedCount: true,\n                policyStale: true,\n                hasLastPulledAt: true,\n                targetRecordStatus: true,\n                activeSnapshotMatchesCommittedHead: true,\n              },\n            });\n            yield* inst.close;\n            return out;\n          }\n\n          yield* inst.close;\n          NodeFS.renameSync(parkedOrigin, originDir);\n          inst = yield* startService();\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            targetRecordPath: recPath,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              targetRecordStatus: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "pre_skip_abort") {\n          const { originDir, peerDir } = seedOrigin(\n            sandbox,\n            input.localRecord ?? input.remoteRecord,\n          );\n          const localRecord = yield* withRealEvalDigest(peerDir, input.localRecord);\n          const remoteRecord = yield* withRealEvalDigest(peerDir, input.remoteRecord);\n          const recPath = encodeRecordPath(localRecord);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          peerCommitRecord(peerDir, remoteRecord);\n          const skipRes = yield* inst.service.skipRecord(localRecord);\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            targetRecordPath: recPath,\n            skipAborted: skipRes.status === "aborted",\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              skipAborted: true,\n              targetRecordStatus: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "skip_without_outcome") {\n          const { originDir, peerDir } = seedOrigin(sandbox, input.localRecord);\n          const localRecord = yield* withRealEvalDigest(peerDir, input.localRecord);\n          const recPath = encodeRecordPath(localRecord);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          const skipRes = yield* inst.service.skipRecord(localRecord);\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            targetRecordPath: recPath,\n            skipAborted: skipRes.status === "aborted",\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              skipAborted: true,\n              targetRecordStatus: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "staleness_reported_only") {\n          const { originDir } = seedOrigin(sandbox);\n          writeConfig(homeDir, {\n            ledgerRemoteUrl: originDir,\n            maxOfflinePolicyAgeMs: input.maxOfflinePolicyAgeMs,\n          });\n          const inst = yield* startService();\n          const parkedOrigin = NodePath.join(sandbox, "origin-parked.git");\n          NodeFS.renameSync(originDir, parkedOrigin);\n          yield* TestClock.adjust(Duration.millis(input.elapsedMsSincePull));\n          yield* inst.service.sync;\n          const out = yield* observe({\n            service: inst.service,\n            originDir: parkedOrigin,\n            mask: {\n              ledgerDirExists: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "uncommitted_policy_edit_ignored") {\n          const { originDir } = seedOrigin(sandbox);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          NodeFS.writeFileSync(\n            NodePath.join(inst.service.ledgerDir, "overrides.json"),\n            `${canonicalJson({\n              bans: [\n                {\n                  canonicalModel: "claude-opus-5-5",\n                  reason: "uncommitted-ban",\n                  since: "2026-11-12T00:00:00.000Z",\n                },\n              ],\n            })}\\n`,\n          );\n          yield* inst.service.sync;\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "unresolvable_policy_conflict") {\n          const { originDir, peerDir } = seedOrigin(sandbox);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          NodeFS.writeFileSync(\n            NodePath.join(inst.service.ledgerDir, "overrides.json"),\n            `${canonicalJson({\n              bans: [\n                {\n                  canonicalModel: "model-x",\n                  reason: "local-ban-x",\n                  since: "2026-11-12T00:00:00.000Z",\n                },\n              ],\n            })}\\n`,\n          );\n          gitOk(["add", "--", "overrides.json"], inst.service.ledgerDir);\n          gitOk([...GIT_AUTHOR, "commit", "-m", "User local ban X"], inst.service.ledgerDir);\n          peerCommitBan(\n            peerDir,\n            {\n              canonicalModel: "model-y",\n              reason: "remote-ban-y",\n              since: "2026-11-12T00:00:01.000Z",\n            },\n            "Peer ban Y",\n          );\n          yield* inst.service.sync;\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        if (scenario === "periodic_pull") {\n          const { originDir, peerDir } = seedOrigin(sandbox);\n          writeConfig(homeDir, { ledgerRemoteUrl: originDir });\n          const inst = yield* startService();\n          peerCommitBan(\n            peerDir,\n            {\n              canonicalModel: "claude-opus-5-5",\n              reason: "periodic-ban",\n              since: "2026-11-15T00:00:00.000Z",\n            },\n            "Peer periodic ban",\n          );\n          yield* TestClock.adjust(Duration.millis(input.advanceMs));\n          yield* inst.service.awaitIdle;\n          const out = yield* observe({\n            service: inst.service,\n            originDir,\n            mask: {\n              ledgerDirExists: true,\n              headMatchesOrigin: true,\n              autocrlfIsFalse: true,\n              unpushedCount: true,\n              policyStale: true,\n              hasLastPulledAt: true,\n              activeSnapshotMatchesCommittedHead: true,\n            },\n          });\n          yield* inst.close;\n          return out;\n        }\n\n        throw new Error(`Unknown ledger_sync_scenario: ${String(scenario)}`);\n      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),\n    );\n  } finally {\n    NodeFS.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });\n  }\n}\n\nexport async function modelRoutingPolicyAndLedger(input) {\n  switch (input.op) {\n    case "catalog_builtin_coverage": {\n      const catalog = createCanonicalCatalog();\n      const coversDrivers = {};\n      for (const driver of ["claudeAgent", "codex", "antigravity"]) {\n        const offered = new Set([\n          ...(BUNDLED_MODEL_MANIFEST.providers?.[driver]?.models.map((m) => m.slug) ?? []),\n          ...(BUNDLED_MODEL_MANIFEST.currentModels[driver] ?? []),\n        ]);\n        coversDrivers[driver] =\n          offered.size > 0 &&\n          [...offered].every((slug) => {\n            const res = catalog.resolveProviderModel(driver, slug);\n            return (\n              res.mapped &&\n              res.canonicalModel.length > 0 &&\n              res.family.length > 0 &&\n              res.family !== "unknown"\n            );\n          });\n      }\n      const allExplicitFamilies = BUILTIN_CANONICAL_CATALOG_ENTRIES.every(\n        (entry) => entry.family.length > 0 && entry.family !== "unknown",\n      );\n      const validAccess = new Set(["read_only", "worktree_write"]);\n      const allAccessModesValid = BUILTIN_CANONICAL_CATALOG_ENTRIES.every(\n        (entry) =>\n          typeof entry.harnessCapabilities.structuredOutput === "boolean" &&\n          Array.isArray(entry.harnessCapabilities.access) &&\n          new Set(entry.harnessCapabilities.access).size ===\n            entry.harnessCapabilities.access.length &&\n          entry.harnessCapabilities.access.every((mode) => validAccess.has(mode)),\n      );\n      return {\n        ok: true,\n        coversDrivers,\n        allExplicitFamilies,\n        allAccessModesValid,\n      };\n    }\n\n    case "catalog_resolve_provider_model": {\n      let queryProviderModelId = input.providerModelId;\n      let additions = input.additions ?? [];\n      if (input.overrideFirstBuiltinForDriver) {\n        const firstBuiltin = BUILTIN_CANONICAL_CATALOG_ENTRIES.find(\n          (entry) => entry.driverKind === input.driverKind,\n        );\n        if (!firstBuiltin) {\n          throw new Error(`No built-in entry for driver ${input.driverKind}`);\n        }\n        queryProviderModelId = firstBuiltin.providerModelId;\n        additions = additions.map((entry) =>\n          entry.driverKind === input.driverKind && entry.providerModelId === "__first_builtin__"\n            ? { ...entry, providerModelId: firstBuiltin.providerModelId }\n            : entry,\n        );\n      }\n      const catalog = createCanonicalCatalog(additions);\n      const resolved = catalog.resolveProviderModel(input.driverKind, queryProviderModelId);\n      if (!resolved.mapped) {\n        return {\n          ok: true,\n          mapped: false,\n          canonicalModel: resolved.canonicalModel,\n          family: resolved.family,\n        };\n      }\n      return {\n        ok: true,\n        mapped: true,\n        canonicalModel: resolved.canonicalModel,\n        family: resolved.family,\n        harnessCapabilities: resolved.harnessCapabilities,\n      };\n    }\n\n    case "catalog_resolve_served_model": {\n      const catalog = createCanonicalCatalog(input.additions ?? []);\n      const resolved = catalog.resolveServedModel(input.rawModelId);\n      return {\n        ok: true,\n        mapped: resolved.mapped,\n        canonicalModel: resolved.canonicalModel,\n        family: resolved.family,\n      };\n    }\n\n    case "harness_profile_lookup": {\n      const profile = lookupHarnessProfile(input.harnessProfileVersion);\n      if (!profile) {\n        return { ok: true, found: false };\n      }\n      return {\n        ok: true,\n        found: true,\n        harnessProfileVersion: profile.harnessProfileVersion,\n        evidenceComplete: profile.evidenceComplete,\n        hasToolset: Array.isArray(profile.toolset) && profile.toolset.length > 0,\n        hasStructuredOutputContract:\n          typeof profile.structuredOutputContract.supported === "boolean" &&\n          profile.structuredOutputContract.mechanism.length > 0,\n        hasSubagentPinningContract:\n          typeof profile.subagentPinningContract.supported === "boolean" &&\n          profile.subagentPinningContract.rule.length > 0,\n        supportsSubagentPinning: profile.subagentPinningContract.supported,\n        hasAuxiliaryAllowlist: Array.isArray(profile.auxiliaryAllowlist),\n      };\n    }\n\n    case "options_normalize": {\n      const descriptors = Object.entries(input.schemaDefaults).map(([key, defaultVal]) => {\n        if (typeof defaultVal === "boolean") {\n          return {\n            id: key,\n            label: key,\n            type: "boolean",\n            currentValue: defaultVal,\n          };\n        }\n        const suppliedVal = input.options?.[key];\n        const choices = new Set([defaultVal]);\n        if (typeof suppliedVal === "string") choices.add(suppliedVal);\n        return {\n          id: key,\n          label: key,\n          type: "select",\n          options: [...choices].map((choice) => ({\n            id: choice,\n            label: choice,\n            ...(choice === defaultVal ? { isDefault: true } : {}),\n          })),\n        };\n      });\n      const result = normalizeOptions(descriptors, input.options);\n      return {\n        ok: true,\n        normalizedOptions: result.normalizedOptions,\n        canonicalJson: result.canonicalJson,\n        optionsHash: result.optionsHash,\n      };\n    }\n\n    case "config_schema_validate": {\n      const valid =\n        input.kind === "evals"\n          ? Option.isSome(validateEvalsFile(input.payload))\n          : Option.isSome(validateOverridesFile(input.payload));\n      return { ok: true, valid };\n    }\n\n    case "eval_digest": {\n      const parent = NodeFS.mkdtempSync(NodePath.join((process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir()), "t3-mr-eval-digest-"));\n      const ledgerDir = NodePath.join(parent, "ledger");\n      NodeFS.mkdirSync(ledgerDir, { recursive: true });\n      try {\n        for (const [relPath, text] of Object.entries(input.ledgerFiles ?? {})) {\n          const target = NodePath.join(ledgerDir, ...relPath.split("/"));\n          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });\n          NodeFS.writeFileSync(target, Buffer.from(text, "utf8"));\n        }\n        for (const [relPath, text] of Object.entries(input.outsideFiles ?? {})) {\n          const target = NodePath.join(parent, ...relPath.split("/"));\n          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });\n          NodeFS.writeFileSync(target, Buffer.from(text, "utf8"));\n        }\n        for (const [relPath, linkTarget] of Object.entries(input.symlinks ?? {})) {\n          const target = NodePath.join(ledgerDir, ...relPath.split("/"));\n          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });\n          NodeFS.symlinkSync(linkTarget, target);\n        }\n        const exit = await Effect.runPromiseExit(\n          computeEvalDigest(ledgerDir, {\n            command: input.command,\n            inputs: input.inputs,\n          }).pipe(Effect.provide(NodeServices.layer)),\n        );\n        if (Exit.isFailure(exit)) {\n          return { ok: false };\n        }\n        return { ok: true, evalDigest: exit.value };\n      } finally {\n        NodeFS.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });\n      }\n    }\n\n    case "record_path_encode": {\n      return {\n        ok: true,\n        path: encodeRecordPath({\n          driverKind: input.driverKind,\n          harnessProfileVersion: input.harnessProfileVersion,\n          canonicalModel: input.canonicalModel,\n          optionsHash: input.optionsHash,\n          evalId: input.evalId,\n          evalVersion: input.evalVersion,\n        }),\n      };\n    }\n\n    case "record_validate": {\n      return {\n        ok: true,\n        valid: Option.isSome(validateRecordAtPath(input.path, input.record)),\n      };\n    }\n\n    case "record_resolve_conflict": {\n      return {\n        ok: true,\n        winner: resolveRecordConflict(input.left, input.right),\n      };\n    }\n\n    case "policy_digest_compare": {\n      const parent = NodeFS.mkdtempSync(NodePath.join((process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir()), "t3-mr-policy-digest-"));\n      const materialize = (name, state) => {\n        const dir = NodePath.join(parent, name);\n        NodeFS.mkdirSync(NodePath.join(dir, "records"), { recursive: true });\n        NodeFS.writeFileSync(NodePath.join(dir, "evals.json"), JSON.stringify(state.evals));\n        NodeFS.writeFileSync(\n          NodePath.join(dir, "catalog-additions.json"),\n          JSON.stringify({ additions: state.catalogAdditions }),\n        );\n        NodeFS.writeFileSync(NodePath.join(dir, "overrides.json"), JSON.stringify(state.overrides));\n        for (const [recPath, record] of Object.entries(state.records ?? {})) {\n          const target = NodePath.join(dir, ...recPath.split("/"));\n          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });\n          NodeFS.writeFileSync(target, JSON.stringify(record));\n        }\n        for (const [otherPath, text] of Object.entries(state.otherFiles ?? {})) {\n          const target = NodePath.join(dir, ...otherPath.split("/"));\n          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });\n          NodeFS.writeFileSync(target, Buffer.from(text, "utf8"));\n        }\n        return dir;\n      };\n      try {\n        const dirA = materialize("a", input.stateA);\n        const dirB = materialize("b", input.stateB);\n        const digestA = await Effect.runPromise(\n          computePolicyDigestFromDir(dirA).pipe(Effect.provide(NodeServices.layer)),\n        );\n        const digestB = await Effect.runPromise(\n          computePolicyDigestFromDir(dirB).pipe(Effect.provide(NodeServices.layer)),\n        );\n        const hexRe = /^[0-9a-f]{64}$/;\n        return {\n          ok: true,\n          digestAValidSha256: hexRe.test(digestA),\n          digestBValidSha256: hexRe.test(digestB),\n          equal: digestA === digestB,\n        };\n      } finally {\n        NodeFS.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });\n      }\n    }\n\n    case "ledger_sync_scenario": {\n      return await runLedgerScenario(input);\n    }\n\n    default:\n      throw new Error(`Unsupported op: ${String(input.op)}`);\n  }\n}\n\nif (import.meta.main) {\n  const payload = JSON.parse(NodeFS.readFileSync(0, "utf8"));\n  const results = [];\n  for (const entry of payload.cases) {\n    const value = await modelRoutingPolicyAndLedger(entry.input);\n    results.push({ ok: true, value });\n  }\n  process.stdout.write(`${JSON.stringify({ status: "ok", results })}\\n`);\n}\n';

const UPSTREAM_BASE_COMMIT = "bc0f04da94f64b5e487c598761a43b4cf06b2ac9";

class GradeRunnerError extends Schema.TaggedError<GradeRunnerError>()("GradeRunnerError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const PatcherSettingsWork = Schema.Struct({
  work: Schema.String,
});
const decodeSettingsWork = Schema.decodeUnknownEffect(Schema.fromJsonString(PatcherSettingsWork));

const SingleCaseEnvelope = Schema.Struct({
  cases: Schema.Array(
    Schema.Struct({
      layer: Schema.String,
      input: Schema.Unknown,
    }),
  ),
});
const encodeSingleCaseEnvelope = Schema.encodeEffect(Schema.fromJsonString(SingleCaseEnvelope));

const AdapterResponse = Schema.Struct({
  status: Schema.Literal("ok"),
  results: Schema.Array(
    Schema.Struct({
      ok: Schema.Boolean,
      value: Schema.Unknown,
    }),
  ),
});
const decodeAdapterResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(AdapterResponse));

const collectUtf8 = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<string, PlatformError.PlatformError> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      return text + decoder.decode();
    }),
  );

const runCommand = Effect.fn("gradeRunner.runCommand")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdinText?: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(input.command, [...input.args], {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.env !== undefined ? { env: input.env, extendEnv: true } : {}),
        stdin:
          input.stdinText !== undefined
            ? Stream.succeed(new TextEncoder().encode(input.stdinText))
            : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const handle = yield* spawner.spawn(proc);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectUtf8(handle.stdout), collectUtf8(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        code: Number(exitCode),
        stdout,
        stderr,
      };
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new GradeRunnerError({
          detail: `${input.command} failed to run: ${String(cause)}`,
        }),
    ),
  );
});

const resolveWorkDir = Effect.fn("gradeRunner.resolveWorkDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.option(Config.String("HOME")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(home) && home.value.length > 0) {
    const settingsPath = path.join(home.value, ".t3", "userdata", "patcher", "settings.json");
    if (yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false))) {
      const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
      if (Option.isSome(raw)) {
        const parsed = yield* decodeSettingsWork(raw.value).pipe(Effect.option);
        if (Option.isSome(parsed) && parsed.value.work.length > 0) {
          return parsed.value.work;
        }
      }
    }
  }
  const cacheDir = yield* Config.option(Config.String("BSTACK_CACHE_DIR")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(cacheDir) && cacheDir.value.length > 0) {
    return path.join(cacheDir.value, "t3-patcher");
  }
  if (Option.isSome(home) && home.value.length > 0) {
    const configPath = path.join(home.value, ".config", "b-stack", "config.toml");
    if (yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))) {
      const raw = yield* fs.readFileString(configPath).pipe(Effect.option);
      if (Option.isSome(raw)) {
        const match = /^\s*cache_dir\s*=\s*"([^"]+)"/m.exec(raw.value);
        if (match?.[1] !== undefined && match[1].length > 0) {
          return path.join(match[1], "t3-patcher");
        }
      }
    }
  }
  return yield* new GradeRunnerError({
    detail:
      "Could not resolve t3-patcher work directory from settings.json, BSTACK_CACHE_DIR, or ~/.config/b-stack/config.toml.",
  });
});

const withCheckoutLock = Effect.fn("gradeRunner.withCheckoutLock")(function* <A, E, R>(
  lockDir: string,
  effect: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  let acquired = false;
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const created = yield* fs.makeDirectory(lockDir, { recursive: false }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (created) {
      acquired = true;
      break;
    }
    const stat = yield* fs.stat(lockDir).pipe(Effect.option);
    if (Option.isSome(stat) && Option.isSome(stat.value.mtime)) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs - stat.value.mtime.value.getTime() > 300_000) {
        yield* fs.remove(lockDir, { recursive: true, force: true }).pipe(Effect.ignore);
        continue;
      }
    }
    yield* Effect.sleep(Duration.millis(100));
  }
  if (!acquired) {
    return yield* new GradeRunnerError({
      detail: `Timed out waiting for grade checkout lock at ${lockDir}`,
    });
  }
  return yield* effect.pipe(
    Effect.ensuring(fs.remove(lockDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

const readTrimmedFile = Effect.fn("gradeRunner.readTrimmedFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const content = yield* fs.readFileString(filePath).pipe(Effect.option);
  return Option.isSome(content) ? content.value.trim() : null;
});

const ensureAppliedCheckout = Effect.fn("gradeRunner.ensureAppliedCheckout")(function* (
  tmpDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dirname, "../../../..");
  const patchPath = path.join(repoRoot, "patches", "model-routing", "changes.patch");
  const workDir = yield* resolveWorkDir();
  const upstreamGit = path.join(workDir, "upstream.git");
  const buildEnvSh = path.join(workDir, "build-env", "env.sh");

  const [patchHashRes, adapterHashRes] = yield* Effect.all([
    runCommand({
      command: "git",
      args: ["hash-object", patchPath],
    }),
    runCommand({
      command: "git",
      args: ["hash-object", "--stdin"],
      stdinText: ADAPTER_SOURCE,
    }),
  ]);
  if (patchHashRes.code !== 0 || patchHashRes.stdout.trim().length === 0) {
    return yield* new GradeRunnerError({
      detail: `Failed to hash ${patchPath}: ${patchHashRes.stderr}`,
    });
  }
  if (adapterHashRes.code !== 0 || adapterHashRes.stdout.trim().length === 0) {
    return yield* new GradeRunnerError({
      detail: `Failed to hash embedded grade adapter: ${adapterHashRes.stderr}`,
    });
  }
  const desiredStamp = `${patchHashRes.stdout.trim()}:${adapterHashRes.stdout.trim()}`;

  const cacheBase = path.join(workDir, "grade-runner");
  const checkoutDir = path.join(cacheBase, "model-routing-checkout");
  const baseReadyFile = path.join(checkoutDir, ".base-ready");
  const patchStampFile = path.join(checkoutDir, ".patch-hash");
  const adapterPath = path.join(checkoutDir, ".grade-adapter.mjs");

  const isUpToDate = Effect.gen(function* () {
    const [baseReady, currentStamp, adapterExists] = yield* Effect.all([
      readTrimmedFile(baseReadyFile),
      readTrimmedFile(patchStampFile),
      fs.exists(adapterPath).pipe(Effect.orElseSucceed(() => false)),
    ]);
    return baseReady === UPSTREAM_BASE_COMMIT && currentStamp === desiredStamp && adapterExists;
  });

  if (yield* isUpToDate) {
    return { checkoutDir, adapterPath };
  }

  yield* fs
    .makeDirectory(cacheBase, { recursive: true })
    .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));

  const lockDir = path.join(cacheBase, ".model-routing-checkout.lock");
  yield* withCheckoutLock(
    lockDir,
    Effect.gen(function* () {
      if (yield* isUpToDate) {
        return;
      }

      const initGitWithAlternates = Effect.fn("gradeRunner.initGitWithAlternates")(function* (
        dir: string,
      ) {
        yield* fs
          .remove(path.join(dir, ".git"), { recursive: true, force: true })
          .pipe(Effect.ignore);
        const initRes = yield* runCommand({
          command: "git",
          args: ["init", "-q"],
          cwd: dir,
        });
        if (initRes.code !== 0) {
          return yield* new GradeRunnerError({ detail: `git init failed: ${initRes.stderr}` });
        }
        const alternatesPath = path.join(dir, ".git", "objects", "info", "alternates");
        yield* fs
          .makeDirectory(path.dirname(alternatesPath), { recursive: true })
          .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
        yield* fs
          .writeFileString(alternatesPath, `${path.join(upstreamGit, "objects")}\n`)
          .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));

        const checkoutRes = yield* runCommand({
          command: "git",
          args: ["checkout", "-f", "-B", "base", UPSTREAM_BASE_COMMIT],
          cwd: dir,
        });
        if (checkoutRes.code !== 0) {
          return yield* new GradeRunnerError({
            detail: `git checkout upstream base failed: ${checkoutRes.stderr}`,
          });
        }
      });

      const runPnpmInstall = Effect.fn("gradeRunner.runPnpmInstall")(function* (dir: string) {
        const installCmd = `. "${buildEnvSh}" && pnpm install --frozen-lockfile --offline`;
        const installRes = yield* runCommand({
          command: "sh",
          args: ["-c", installCmd],
          cwd: dir,
          env: { TMPDIR: tmpDir, T3_PATCHER_TMP: tmpDir },
        });
        if (installRes.code !== 0) {
          return yield* new GradeRunnerError({
            detail: `pnpm install in grade checkout failed: ${installRes.stderr || installRes.stdout}`,
          });
        }
      });

      const currentBaseReady = yield* readTrimmedFile(baseReadyFile);
      const hasNodeModules = yield* fs
        .exists(path.join(checkoutDir, "node_modules"))
        .pipe(Effect.orElseSucceed(() => false));

      if (currentBaseReady !== UPSTREAM_BASE_COMMIT || !hasNodeModules) {
        const nowMs = yield* Clock.currentTimeMillis;
        const stagingDir = path.join(cacheBase, `.staging-model-routing-${String(nowMs)}`);
        yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore);

        let adoptedExistingNodeModules = false;
        const emptyEntries: ReadonlyArray<string> = [];
        const entries = yield* fs
          .readDirectory(cacheBase)
          .pipe(Effect.orElseSucceed(() => emptyEntries));
        for (const entry of entries) {
          if (!/^model-routing-[0-9a-f]{16}$/.test(entry)) continue;
          const candidateDir = path.join(cacheBase, entry);
          const [hasReady, hasMods] = yield* Effect.all([
            fs.exists(path.join(candidateDir, ".ready")).pipe(Effect.orElseSucceed(() => false)),
            fs
              .exists(path.join(candidateDir, "node_modules"))
              .pipe(Effect.orElseSucceed(() => false)),
          ]);
          if (!hasReady || !hasMods) continue;
          const moved = yield* fs.rename(candidateDir, stagingDir).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (moved) {
            adoptedExistingNodeModules = true;
            break;
          }
        }

        if (!adoptedExistingNodeModules) {
          yield* fs
            .makeDirectory(stagingDir, { recursive: true })
            .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
        }

        yield* Effect.gen(function* () {
          yield* initGitWithAlternates(stagingDir);
          const cleanRes = yield* runCommand({
            command: "git",
            args: ["clean", "-fd"],
            cwd: stagingDir,
          });
          if (cleanRes.code !== 0) {
            return yield* new GradeRunnerError({ detail: `git clean failed: ${cleanRes.stderr}` });
          }
          if (!adoptedExistingNodeModules) {
            yield* runPnpmInstall(stagingDir);
          }
          yield* fs
            .writeFileString(path.join(stagingDir, ".base-ready"), `${UPSTREAM_BASE_COMMIT}\n`)
            .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
          yield* fs.remove(checkoutDir, { recursive: true, force: true }).pipe(Effect.ignore);
          yield* fs
            .rename(stagingDir, checkoutDir)
            .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
        }).pipe(
          Effect.onError(() =>
            fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      }

      yield* fs.remove(patchStampFile, { force: true }).pipe(Effect.ignore);
      const resetRes = yield* runCommand({
        command: "git",
        args: ["reset", "--hard", UPSTREAM_BASE_COMMIT],
        cwd: checkoutDir,
      });
      if (resetRes.code !== 0) {
        return yield* new GradeRunnerError({ detail: `git reset failed: ${resetRes.stderr}` });
      }
      const cleanRes = yield* runCommand({
        command: "git",
        args: ["clean", "-fd", "-e", ".base-ready"],
        cwd: checkoutDir,
      });
      if (cleanRes.code !== 0) {
        return yield* new GradeRunnerError({ detail: `git clean failed: ${cleanRes.stderr}` });
      }

      const applyRes = yield* runCommand({
        command: "git",
        args: ["apply", patchPath],
        cwd: checkoutDir,
      });
      if (applyRes.code !== 0) {
        return yield* new GradeRunnerError({
          detail: `git apply model-routing patch failed: ${applyRes.stderr}`,
        });
      }

      const statusRes = yield* runCommand({
        command: "git",
        args: ["status", "--porcelain"],
        cwd: checkoutDir,
      });
      const needsInstall = statusRes.stdout
        .split("\n")
        .some((line) => /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/.test(line.trim()));
      if (needsInstall) {
        yield* runPnpmInstall(checkoutDir);
      }

      yield* fs
        .writeFileString(adapterPath, ADAPTER_SOURCE)
        .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
      yield* fs
        .writeFileString(patchStampFile, `${desiredStamp}\n`)
        .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
    }),
  );

  return { checkoutDir, adapterPath };
});

const runAdapterBatch = Effect.fn("gradeRunner.runAdapterBatch")(function* (stdinJson: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workDir = yield* resolveWorkDir();
  const tmpDir = path.join(workDir, "tmp");
  yield* fs
    .makeDirectory(tmpDir, { recursive: true })
    .pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
  const { checkoutDir, adapterPath } = yield* ensureAppliedCheckout(tmpDir);
  const res = yield* runCommand({
    command: process.execPath,
    args: [adapterPath],
    cwd: checkoutDir,
    env: { TMPDIR: tmpDir, T3_PATCHER_TMP: tmpDir },
    stdinText: stdinJson,
  });
  if (res.code !== 0) {
    return yield* new GradeRunnerError({
      detail: `model-routing adapter exited ${String(res.code)}: ${res.stderr || res.stdout}`,
    });
  }
  return res.stdout;
});

export const modelRoutingPolicyAndLedger = async (input: unknown): Promise<unknown> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const requestJson = yield* encodeSingleCaseEnvelope({
        cases: [{ layer: "direct", input }],
      }).pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
      const responseJson = yield* runAdapterBatch(requestJson);
      const parsed = yield* decodeAdapterResponse(responseJson).pipe(
        Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
      );
      const first = parsed.results[0];
      if (first === undefined) {
        return yield* new GradeRunnerError({ detail: "Adapter returned no result." });
      }
      return first.value;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const stdinText = yield* collectUtf8(stdio.stdin).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );
  const stdoutText = yield* runAdapterBatch(stdinText);
  const output = stdoutText.endsWith("\n") ? stdoutText : `${stdoutText}\n`;
  yield* Stream.run(Stream.succeed(output), stdio.stdout()).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );
  return 0;
}).pipe(
  Effect.catch((error) =>
    Effect.gen(function* () {
      const stdio = yield* Stdio.Stdio;
      yield* Stream.run(Stream.succeed(`${error.message}\n`), stdio.stderr()).pipe(Effect.ignore);
      return 1;
    }),
  ),
  Effect.provide(NodeServices.layer),
);

if (import.meta.main) {
  Effect.runPromise(main).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
