// How to add a worktree folder to the session working on it (docs/worktrees.md,
// "Add the folder to the session"). `wt create` prints it and `wt_create`
// returns it, so an agent can ask the user or call its directory-request tool.
// An agent cannot add a folder by itself: the user approves it in the harness.

export interface AddFolderHint {
  /** The folder to add (the worktree). */
  path: string;
  /** Claude desktop app. */
  desktop: string;
  /** Claude Code CLI. */
  cli: string;
  /** Codex. */
  codex: string;
  /** What loads from an added folder, and what does not. */
  note: string;
}

/** Quote a path for a command line when it has spaces or quotes. */
function q(p: string): string {
  return /[\s"']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p;
}

export const ADD_FOLDER_ENV = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD";

export function addFolderHint(folder: string): AddFolderHint {
  const p = q(folder);
  return {
    path: folder,
    desktop: `"+" > "Add folder" and pick ${folder}, or the session's directory-request tool with that path (the user approves it).`,
    cli: `/add-dir ${p} in a running session, or start with claude --add-dir ${p} (pipe the prompt on stdin: --add-dir takes several values and swallows a trailing prompt).`,
    codex: `codex --add-dir ${p} only makes the folder writable; for the repo's AGENTS.md start a Codex session in it: codex -C ${p}.`,
    note:
      `From an added folder its skills load. Its CLAUDE.md loads only when ${ADD_FOLDER_ENV}=1 is set; its AGENTS.md never does. ` +
      "Its hooks do not run, and its settings and path-scoped rules did not load in the trial. Read the repo's CLAUDE.md and AGENTS.md yourself.",
  };
}

/** The block `wt create` prints after the paths. */
export function addFolderLines(h: AddFolderHint): string[] {
  return [
    "Add the folder to the session working on it (the user approves):",
    `  Claude desktop: ${h.desktop}`,
    `  Claude CLI:     ${h.cli}`,
    `  Codex:          ${h.codex}`,
    `  Note: ${h.note}`,
  ];
}
