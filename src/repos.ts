import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expandHome } from "./config.ts";

export interface Repo {
  name: string;
  path: string;
}

/** Git repos one level below each projects folder (and the folder itself if it is one). */
export function findRepos(folders: string[]): Repo[] {
  const seen = new Set<string>();
  const repos: Repo[] = [];
  const add = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    repos.push({ name: basename(path), path });
  };
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    if (isRepo(folder)) add(folder);
    let entries: string[];
    try {
      entries = readdirSync(folder);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const path = join(folder, entry);
      try {
        if (statSync(path).isDirectory() && isRepo(path)) add(path);
      } catch {
        // unreadable entry
      }
    }
  }
  return repos;
}

function isRepo(path: string): boolean {
  return existsSync(join(path, ".git"));
}

/** Repos matching what the user typed after `@`: exact name first, then prefix, then substring. */
export function matchRepos(query: string, repos: Repo[]): Repo[] {
  const q = query.toLowerCase();
  if (!q) return repos;
  const exact = repos.filter(r => r.name.toLowerCase() === q);
  const prefix = repos.filter(r => r.name.toLowerCase().startsWith(q) && !exact.includes(r));
  const inner = repos.filter(r => r.name.toLowerCase().includes(q) && !exact.includes(r) && !prefix.includes(r));
  return [...exact, ...prefix, ...inner];
}

export type Target = { cwd: string; prompt?: string } | { error: string };

/** The first word of a new-chat line. */
function headOf(text: string): { head: string; rest: string } {
  const space = text.search(/\s/);
  return space === -1 ? { head: text, rest: "" } : { head: text.slice(0, space), rest: text.slice(space + 1).trim() };
}

function isPath(head: string): boolean {
  return head === "." || head === ".." || head.startsWith("/") || head.startsWith("./") || head.startsWith("../") || head.startsWith("~");
}

/** Whether a new-chat line names where the chat runs (`@repo` or a path), or is only a message for here. */
export function namesPlace(line: string): boolean {
  const { head } = headOf(line.trim());
  return head.startsWith("@") || isPath(head);
}

/**
 * Read a new-chat line: `@repo [first message]`, a path (`.`, `./x`, `~/x`, `/x`)
 * with an optional message, or just a message for a chat in the current folder.
 */
export function parseTarget(line: string, repos: Repo[], here: string): Target {
  const text = line.trim();
  const { head, rest } = headOf(text);
  const prompt = rest || undefined;
  if (head.startsWith("@")) {
    const name = head.slice(1);
    const hits = matchRepos(name, repos);
    if (hits.length === 0) return { error: `no repo matches @${name}` };
    const first = hits[0]!;
    if (hits.length > 1 && first.name.toLowerCase() !== name.toLowerCase()) {
      return { error: `@${name} matches ${hits.length} repos: ${hits.slice(0, 5).map(r => r.name).join(", ")}` };
    }
    return { cwd: first.path, prompt };
  }
  if (isPath(head)) {
    const cwd = resolve(here, expandHome(head));
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `${head} is not a folder` };
    return { cwd, prompt };
  }
  return { cwd: here, prompt: text || undefined };
}
