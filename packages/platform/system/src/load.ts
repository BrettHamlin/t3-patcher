import { HostLoad } from "@app/apply";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as os from "node:os";

/** Reports the host's logical CPU core count and 1-minute load average. */
export const hostLoad: Layer.Layer<HostLoad> = Layer.succeed(HostLoad)({
  snapshot: Effect.sync(() => {
    const cores = Math.max(1, os.cpus().length);
    const load = os.loadavg()[0] ?? 0;
    return { cores, load };
  }),
});
