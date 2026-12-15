// Project scope for the pack's MCP tools (src/mcp.ts). The core's dispatcher runs each tool call in
// its own process and passes the project keys of the pack's task.get grant; the handler sets them
// here before anything reads profiles. wt.ts builds its context through scopeProfiles, so git and gh
// run only on the granted projects' repos, and contract.ts reads only their tasks. The CLI, the jobs
// and the dashboard never set a scope and see every project.

import type { Profiles } from "./profiles.ts";

let scope: ReadonlySet<string> | null = null;

/** Limit this process to these project keys; null lifts the limit. An empty list allows nothing. */
export function setProjectScope(projects: readonly string[] | null): void {
  scope = projects ? new Set(projects) : null;
}

export function projectScope(): ReadonlySet<string> | null {
  return scope;
}

/** Whether a project key is inside the scope (always, when no scope is set). */
export function inProjectScope(project: string | null | undefined): boolean {
  return !scope || (typeof project === "string" && scope.has(project));
}

/** The profiles with only the repos of in-scope projects. */
export function scopeProfiles(profiles: Profiles): Profiles {
  return scope ? { ...profiles, repos: profiles.repos.filter((r) => inProjectScope(r.project)) } : profiles;
}
