// Companion upgrades: after an install passes, each companion that's on runs in order. One failing never changes the
// run's own outcome; each one's result shows under the run, and again after a relaunch. Lines are "<status> companion
// <id>"; how each ended shows under it on screen but isn't part of the line's text.
import { RunUi } from "@app/contracts";
import { companionRuns, installedFile, patcherWorld } from "@app/fixtures";
import { expect, test } from "vite-plus/test";

import { dataFolder, launch, type Screen } from "./support/app.ts";

const STEPS = [
  "passed source Fixture source",
  "passed patch notes-one",
  "passed check plist",
  "passed check notes-one: check",
  "passed build copy",
  "passed journey notes-one: built",
  "passed save save patches",
] as const;

const COMPANIONS = ["failed companion breaks", "passed companion upgrades"] as const;

const companions = async (screen: Screen, last: string): Promise<ReadonlyArray<string>> => {
  await screen.waitForText(RunUi.companions, last);
  return screen.lines(RunUi.companions);
};

test("companions_run_after_install", async () => {
  const data = await dataFolder("companions_run_after_install");
  await patcherWorld(data, {
    installed: "1.0.0",
    patches: ["notes-one"],
    resolver: "fixing",
    companions: ["breaks", "off", "upgrades"],
  });
  const first = await launch("companions_run_after_install", data);
  await first.click(RunUi.install);
  await first.click(RunUi.apply);
  expect(await companions(first, "passed companion upgrades")).toEqual(COMPANIONS);
  await first.waitForText(RunUi.outcome, "passed");
  expect(await first.lines(RunUi.steps)).toEqual([...STEPS, "passed install install"]);
  // The companions show below the steps: clicking the list brings it into view for the evidence.
  await first.click(RunUi.companions);
  await first.checkpoint("companions-ran");
  expect({
    installed: await installedFile(data, "Contents/Resources/notes.txt"),
    breaks: await companionRuns(data, "breaks"),
    off: await companionRuns(data, "off"),
    upgrades: await companionRuns(data, "upgrades"),
  }).toEqual({
    installed: "one\n",
    breaks: "--json|two words|\n",
    off: "(never run)",
    upgrades: "--json|two words|\n",
  });
  await first.close();

  const again = await launch("companions_run_after_install", data);
  expect(await companions(again, "passed companion upgrades")).toEqual(COMPANIONS);
  await again.waitForText(RunUi.outcome, "passed");
  await again.click(RunUi.companions);
  await again.checkpoint("companions-after-relaunch");
  await again.close();
});

test("companions_wait_for_an_install", async () => {
  const data = await dataFolder("companions_wait_for_an_install");
  await patcherWorld(data, { installed: "1.0.0", patches: ["notes-one"], resolver: "fixing", companions: ["upgrades"] });
  const app = await launch("companions_wait_for_an_install", data);
  await app.click(RunUi.apply);
  await app.waitForText(RunUi.outcome, "passed");
  expect({
    steps: await app.lines(RunUi.steps),
    companions: await app.lines(RunUi.companions),
    upgrades: await companionRuns(data, "upgrades"),
    installed: await installedFile(data, "Contents/Resources/notes.txt"),
  }).toEqual({ steps: STEPS, companions: [], upgrades: "(never run)", installed: "(missing)" });
  await app.checkpoint("applied-without-install");
  await app.close();
});
