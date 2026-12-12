import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

/** User settings, read from config.json (see paths.ts) with environment overrides. */
export interface Config {
  /** The program that runs one chat. Default `omp`; a wrapper script around omp goes here. */
  command: string[];
  /** Folders whose immediate child git repos are offered as `@repo` targets. */
  projects: string[];
}

type Env = Record<string, string | undefined>;

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

/** Split a command string on whitespace, honouring single and double quotes. */
export function splitCommand(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote) throw new Error(`unclosed ${quote} in command: ${input}`);
  if (started || cur) out.push(cur);
  return out;
}

function asStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return field === "command" ? splitCommand(value) : [value];
  if (Array.isArray(value) && value.every(v => typeof v === "string")) return value as string[];
  throw new Error(`config field "${field}" must be a string or a list of strings`);
}

export function loadConfig(configFile: string, env: Env = process.env): Config {
  let raw: Record<string, unknown> = {};
  if (existsSync(configFile)) {
    const parsed: unknown = JSON.parse(readFileSync(configFile, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${configFile} must hold a JSON object`);
    }
    raw = parsed as Record<string, unknown>;
  }
  const fromEnv = env.OMP_AGENTS_COMMAND ? splitCommand(env.OMP_AGENTS_COMMAND) : undefined;
  const command = fromEnv ?? asStringArray(raw.command, "command") ?? ["omp"];
  if (command.length === 0 || !command[0]) throw new Error("the chat command is empty");
  const projects = (asStringArray(raw.projects, "projects") ?? []).map(expandHome);
  return { command, projects };
}
