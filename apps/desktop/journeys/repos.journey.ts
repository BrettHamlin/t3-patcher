// Patch repositories: the default one on, others added, any turned off or removed, kept in settings.
import { ReposUi } from "@app/contracts";
import { patcherWorld } from "@app/fixtures";
import { expect, test } from "vite-plus/test";

import { dataFolder, launch, type Screen } from "./support/app.ts";

const MINE = "https://github.com/BrettHamlin/t3-patcher.git";
const ALICE = "https://github.com/alice/patches.git";

const shown = async (screen: Screen, line: string): Promise<ReadonlyArray<string>> => {
  await screen.waitForText(ReposUi.list, line);
  return screen.lines(ReposUi.list);
};

const pick = async (screen: Screen, url: string, button: typeof ReposUi.add): Promise<void> => {
  await screen.fill(ReposUi.url, url);
  await screen.click(button);
};

test("repos_changes_are_saved", async () => {
  const data = await dataFolder("repos_changes_are_saved");
  await patcherWorld(data, { installed: "1.0.0", patches: ["notes-one"], resolver: "fixing" });
  const first = await launch("repos_changes_are_saved", data);
  expect(await shown(first, `1. ${MINE} (main) [on]`)).toEqual([`1. ${MINE} (main) [on]`]);
  await first.checkpoint("default");

  await first.fill(ReposUi.branch, "dev");
  await pick(first, ALICE, ReposUi.add);
  expect(await shown(first, `2. ${ALICE} (dev) [on]`)).toEqual([`1. ${MINE} (main) [on]`, `2. ${ALICE} (dev) [on]`]);
  await pick(first, ALICE, ReposUi.add);
  await first.waitForText(ReposUi.message, `repository already configured: ${ALICE}`);

  await pick(first, MINE, ReposUi.toggle);
  expect(await shown(first, `1. ${MINE} (main) [off]`)).toEqual([`1. ${MINE} (main) [off]`, `2. ${ALICE} (dev) [on]`]);
  await first.checkpoint("added-and-off");

  await pick(first, MINE, ReposUi.remove);
  expect(await shown(first, `1. ${ALICE} (dev) [on]`)).toEqual([`1. ${ALICE} (dev) [on]`]);
  await first.checkpoint("default-removed");
  await first.close();

  const again = await launch("repos_changes_are_saved", data);
  expect(await shown(again, `1. ${ALICE} (dev) [on]`)).toEqual([`1. ${ALICE} (dev) [on]`]);
  await again.checkpoint("after-relaunch");
  await again.close();
});
