// Patch authoring dev loop: `dev <id>` opens and reuses a workspace with an isolated home, then the author captures the patch.
import { AuthorUi, StackUi } from "@app/contracts";
import { devWorld, editInWorkspace, installedFile, runDevCli } from "@app/fixtures";
import { expect, test } from "vite-plus/test";

import { dataFolder, launch } from "./support/app.ts";

const BEFORE = ["1. notes-one [on] — Add notes"] as const;
const AFTER = ["1. notes-one [on] — Add notes", "2. blue-title [on] — Blue title"] as const;
const AFTER_DISABLE = ["1. notes-one [off] — Add notes", "2. blue-title [on] — Blue title"] as const;

test("dev_works", async () => {
  const data = await dataFolder("dev_works");
  const { realHome, work, recordFile } = await devWorld(data, {
    installed: "1.0.0",
    patches: ["notes-one"],
    resolver: "fixing",
  });
  const first = await launch("dev_works", data);
  await first.waitForText(StackUi.list, BEFORE[0]);
  expect(await first.lines(StackUi.list)).toEqual(BEFORE);
  await first.checkpoint("before-dev");

  const workspace = `${work}/slots/workspace-blue-title`;
  const isolatedHome = `${work}/dev-home/blue-title`;
  const opened = await runDevCli(data, "blue-title", { realHome, recordFile, exitCode: 0 });
  expect({
    exitCode: opened.exitCode,
    stdout: opened.stdout,
    stderr: opened.stderr,
    recorded: opened.recorded,
    sentinel: opened.sentinel,
    installedApp: await installedFile(data, "Contents/Resources/app.txt"),
  }).toEqual({
    exitCode: 0,
    stdout: `workspace: ${workspace}\nhome: ${isolatedHome}\n`,
    stderr: "",
    recorded: {
      cwd: opened.realWorkspace,
      args: ["dev:desktop", "--home-dir", isolatedHome],
      t3CodeHome: isolatedHome,
      notesContent: "one\n",
      appContent: "title: Hello\ncolor: blue\n",
    },
    sentinel: "real-t3-untouched\n",
    installedApp: "title: Hello\ncolor: blue\n",
  });

  await editInWorkspace(workspace, "Contents/Resources/app.txt", "title: Dev Blue\ncolor: blue\n");
  const reused = await runDevCli(data, "blue-title", { realHome, recordFile, exitCode: 9 });
  expect({
    exitCode: reused.exitCode,
    stdout: reused.stdout,
    stderr: reused.stderr,
    recorded: reused.recorded,
    sentinel: reused.sentinel,
    installedApp: await installedFile(data, "Contents/Resources/app.txt"),
  }).toEqual({
    exitCode: 9,
    stdout: `workspace: ${workspace}\nhome: ${isolatedHome}\n`,
    stderr: "",
    recorded: {
      cwd: reused.realWorkspace,
      args: ["dev:desktop", "--home-dir", isolatedHome],
      t3CodeHome: isolatedHome,
      notesContent: "one\n",
      appContent: "title: Dev Blue\ncolor: blue\n",
    },
    sentinel: "real-t3-untouched\n",
    installedApp: "title: Hello\ncolor: blue\n",
  });

  await first.fill(AuthorUi.id, "blue-title");
  await first.fill(AuthorUi.title, "Blue title");
  await first.fill(AuthorUi.summary, "Makes the title blue.");
  await first.click(AuthorUi.capture);
  await first.waitForText(AuthorUi.message, "captured blue-title");
  await first.waitForText(StackUi.list, AFTER[1]);
  expect(await first.lines(StackUi.list)).toEqual(AFTER);
  await first.checkpoint("captured-after-dev");

  await first.fill(StackUi.patch, "notes-one");
  await first.click(StackUi.toggle);
  await first.waitForText(StackUi.list, AFTER_DISABLE[0]);
  expect(await first.lines(StackUi.list)).toEqual(AFTER_DISABLE);
  const refreshed = await runDevCli(data, "blue-title", { realHome, recordFile, exitCode: 0 });
  expect({
    exitCode: refreshed.exitCode,
    stdout: refreshed.stdout,
    stderr: refreshed.stderr,
    recorded: refreshed.recorded,
    sentinel: refreshed.sentinel,
    installedApp: await installedFile(data, "Contents/Resources/app.txt"),
  }).toEqual({
    exitCode: 0,
    stdout: `workspace: ${workspace}\nhome: ${isolatedHome}\n`,
    stderr: "",
    recorded: {
      cwd: refreshed.realWorkspace,
      args: ["dev:desktop", "--home-dir", isolatedHome],
      t3CodeHome: isolatedHome,
      notesContent: "(missing)",
      appContent: "title: Dev Blue\ncolor: blue\n",
    },
    sentinel: "real-t3-untouched\n",
    installedApp: "title: Hello\ncolor: blue\n",
  });
  await first.close();

  const again = await launch("dev_works", data);
  await again.waitForText(StackUi.list, AFTER_DISABLE[1]);
  expect(await again.lines(StackUi.list)).toEqual(AFTER_DISABLE);
  await again.checkpoint("after-relaunch");
  await again.close();
});
