/**
 * Which build is running (Node only — not exported from the package index, so browsers never load it).
 * Package builds stamp this in at build time; a server run from the git checkout reads it live,
 * so after `git pull` + restart the screen shows the new commit.
 */
import { execFileSync } from 'node:child_process';

export interface BuildInfo {
  /** Short git commit, e.g. "73e09f2"; null when not built from git. */
  commit: string | null;
  /** When that commit was made (ISO). */
  committedAt: string | null;
  /** The checkout has changes that are not committed (development only). */
  dirty: boolean;
}

export function gitBuild(cwd: string): BuildInfo {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  try {
    return {
      commit: git('rev-parse', '--short=7', 'HEAD') || null,
      committedAt: git('log', '-1', '--format=%cI') || null,
      dirty: git('status', '--porcelain', '--untracked-files=no') !== '',
    };
  } catch {
    return { commit: null, committedAt: null, dirty: false };
  }
}
