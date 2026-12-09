// The apply feature's outside world on macOS: git (Source), commands (Shell, Resolver), host load and the installed app.
export { commandResolver, commandShell } from "./commands.ts";
export { cloneName, gitPublishedPatches, gitSource } from "./git.ts";
export { macInstallation } from "./installation.ts";
export { hostLoad } from "./load.ts";
