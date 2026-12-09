// The window's operations without a window, for agents. Usage: node apps/desktop/dist/cli.cjs <command> [--userdata <folder>]
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { command } from "./cliProgram.ts";

const program = command(process.argv.slice(2)).pipe(
  Effect.catch((failure) => Console.error(`t3-patcher: ${failure.message}`).pipe(Effect.as(1))),
  Effect.catchDefect((defect) => Console.error(`t3-patcher: unexpected failure: ${String(defect)}`).pipe(Effect.as(2))),
  Effect.provide(NodeServices.layer),
);

Effect.runPromise(program).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 2;
  },
);
