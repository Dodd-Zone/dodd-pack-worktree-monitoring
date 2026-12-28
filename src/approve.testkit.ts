// For the self-tests: approves what the profiles of a throwaway workspace resolve now, as the owner does on
// Review. Only for a workspace in the temp folder, so that no test can ever approve anything in a real one.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checksOf } from "./pin.ts";
import { context } from "./wt.ts";

interface Group { group: string; current: { digest: string }; approved?: { effectiveDigest: string } | null }
interface Activation {
  readActivation(home: string): { status: string };
  currentSetPreview(home: string): { approve: { group: string; digest: string }[] };
  approveCurrentGroups(home: string, args: { expected: Record<string, string> }): unknown;
  pendingGroups(home: string): { groups: Group[] };
  approveGroup(home: string, args: { group: string; expectedCurrentDigest: string; expectedApprovedDigest: string | null }): unknown;
}

const act = (await import(pathToFileURL(path.join(path.resolve(process.env.DODD_CORE_ROOT!), "packages", "activation", "src", "index.mjs")).href)) as Activation;

export function approveChecks(home: string, env: NodeJS.ProcessEnv): void {
  const real = (dir: string) => fs.realpathSync.native(dir);
  assert(real(home).startsWith(real(os.tmpdir()) + path.sep), `${home} is not a throwaway workspace`);
  checksOf(home, context({ home, env }).profiles.repos, { observe: true });
  if (act.readActivation(home).status !== "ok") {
    act.approveCurrentGroups(home, { expected: Object.fromEntries(act.currentSetPreview(home).approve.map((a) => [a.group, a.digest])) });
    return;
  }
  for (const g of act.pendingGroups(home).groups) {
    if (g.group.startsWith("check:")) act.approveGroup(home, { group: g.group, expectedCurrentDigest: g.current.digest, expectedApprovedDigest: g.approved?.effectiveDigest ?? null });
  }
}
