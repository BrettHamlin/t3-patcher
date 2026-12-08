// The apply feature's outside world on macOS: git (Source), commands (Shell, Resolver) and the installed app.
export { commandResolver, commandShell } from "./commands.ts";
export { cloneName, gitPublishedPatches, gitSource } from "./git.ts";
export { macInstallation } from "./installation.ts";
