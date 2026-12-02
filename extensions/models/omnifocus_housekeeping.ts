/**
 * @puddleworks/omnifocus-housekeeping — OmniFocus housekeeping CLI
 *
 * Report the on-hold OmniFocus projects untouched for more than a number of days, without changing anything.
 *
 * Output: A list of the stale on-hold projects, each with its name, OmniFocus ID and days since it last changed. With none, the answer is exactly "OmniFocus has nothing to tidy."
 *
 * Out of scope:
 * - Empty projects, finished projects, duplicate tasks and open-task counts
 * - Dropping, deleting or changing anything in OmniFocus
 * - Merging, renaming or moving tasks
 * - Other todo systems, and triaging new todos (request #7)
 *
 * It reads OmniFocus through `osascript` (JavaScript for Automation) and never
 * writes to it.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  staleDays: z.number().int().min(0).default(90).describe(
    "An on-hold project untouched for more than this many days (24-hour periods) is reported as stale.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** One stale on-hold project. */
export const StaleProjectSchema = z.object({
  name: z.string(),
  id: z.string(),
  daysSinceChange: z.number().int(),
});
/** One stale on-hold project, as reported. */
export type StaleProject = z.infer<typeof StaleProjectSchema>;

/**
 * One run's result. A list of the stale on-hold projects, each with its name, OmniFocus ID and days since it last changed. With none, the answer is exactly "OmniFocus has nothing to tidy."
 *
 * `report` holds the whole answer as one text, or nothing when no project is
 * stale, so the recipe shows every project rather than the first 20 lines.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(StaleProjectSchema),
  report: z.array(z.object({ text: z.string() })).max(1),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** A project as OmniFocus reports it. */
export interface OmniFocusProject {
  id: string;
  name: string;
  /** The project's own status, e.g. "on hold status". */
  status: string;
  /** The status after its folders: "dropped status" inside a dropped folder. */
  effectiveStatus: string;
  /** When OmniFocus last changed the project, a task in it included. */
  modified: Date | null;
}

const ON_HOLD = "on hold status";
const DAY_MS = 86_400_000;

/**
 * The on-hold projects untouched for more than `staleDays` days (24-hour
 * periods) before `now`, most stale first. A project counts as on hold only
 * when its folders leave it on hold too.
 */
export function staleProjects(
  projects: OmniFocusProject[],
  staleDays: number,
  now: Date,
): StaleProject[] {
  return projects
    .filter((p) => p.status === ON_HOLD && p.effectiveStatus === ON_HOLD)
    .flatMap((p) => {
      if (p.modified === null) return [];
      const elapsed = now.getTime() - p.modified.getTime();
      return elapsed > staleDays * DAY_MS ? [{ project: p, elapsed }] : [];
    })
    .sort((a, b) =>
      b.elapsed - a.elapsed || a.project.name.localeCompare(b.project.name)
    )
    .map(({ project, elapsed }) => ({
      name: project.name,
      id: project.id,
      daysSinceChange: Math.floor(elapsed / DAY_MS),
    }));
}

function days(n: number): string {
  return `${n} ${n === 1 ? "day" : "days"}`;
}

/** The whole answer for these stale projects, or null when there are none. */
export function reportText(
  items: StaleProject[],
  staleDays: number,
): string | null {
  if (items.length === 0) return null;
  const head =
    `${items.length} on-hold ${items.length === 1 ? "project" : "projects"}` +
    ` in OmniFocus untouched for more than ${days(staleDays)}:`;
  const lines = items.map((p) =>
    `- ${p.name} (${p.id}): ${days(p.daysSinceChange)} since last change`
  );
  return [head, ...lines].join("\n");
}

/**
 * Read by osascript's JavaScript. It only reads: five bulk property reads of
 * every project, and the ids once more to catch a change mid-read.
 */
export const READ_SCRIPT = [
  "const p = Application('OmniFocus').defaultDocument.flattenedProjects;",
  "const ids = p.id();",
  "const status = p.status();",
  "const effectiveStatus = p.effectiveStatus();",
  "const name = p.name();",
  "const modified = p.modificationDate().map((d) => (d ? d.toISOString() : null));",
  "const idsAfter = p.id();",
  "JSON.stringify({ ids, status, effectiveStatus, name, modified, idsAfter });",
].join("\n");

const ReadSchema = z.object({
  ids: z.array(z.string()),
  status: z.array(z.string()),
  effectiveStatus: z.array(z.string()),
  name: z.array(z.string()),
  modified: z.array(z.iso.datetime().nullable()),
  idsAfter: z.array(z.string()),
});

/** What running a command gave. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the time limit stopped it. */
  timedOut: boolean;
}

/** Runs a command with a time limit. */
export type Exec = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<CommandResult>;

/** Under the recipe's 10 s, leaving room for swamp around it. */
const READ_TIMEOUT_MS = 8000;

/** Runs a command for real, stopping it after `timeoutMs`. */
export async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  // swamp-quality-ignore deno-command: osascript is the only way to read OmniFocus
  const out = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal,
  })
    .output();
  const text = new TextDecoder();
  return {
    code: out.code,
    stdout: text.decode(out.stdout),
    stderr: text.decode(out.stderr),
    timedOut: signal.aborted,
  };
}

/** Every project in OmniFocus's default document. Changes nothing. */
export async function readOmniFocusProjects(
  exec: Exec,
): Promise<OmniFocusProject[]> {
  const out = await exec(
    "osascript",
    ["-l", "JavaScript", "-e", READ_SCRIPT],
    READ_TIMEOUT_MS,
  );
  if (out.timedOut) {
    throw new Error(
      `OmniFocus did not answer within ${
        READ_TIMEOUT_MS / 1000
      } s. Open OmniFocus, and allow ` +
        "this process to control it (System Settings > Privacy & Security > Automation), then try again.",
    );
  }
  if (out.code !== 0) {
    throw new Error(
      `Could not read OmniFocus: ${
        out.stderr.trim() || `osascript exited ${out.code}`
      }`,
    );
  }
  let read: z.infer<typeof ReadSchema>;
  try {
    read = ReadSchema.parse(JSON.parse(out.stdout));
  } catch (e) {
    throw new Error(
      `OmniFocus answered with something unexpected: ${(e as Error).message}`,
    );
  }
  const n = read.ids.length;
  const lists = [
    read.status,
    read.effectiveStatus,
    read.name,
    read.modified,
    read.idsAfter,
  ];
  if (
    lists.some((l) => l.length !== n) ||
    read.idsAfter.some((id, i) => id !== read.ids[i])
  ) {
    throw new Error("OmniFocus changed during the read, try again.");
  }
  return read.ids.map((id, i) => ({
    id,
    name: read.name[i],
    status: read.status[i],
    effectiveStatus: read.effectiveStatus[i],
    modified: read.modified[i] === null ? null : new Date(read.modified[i]!),
  }));
}

/** What run reaches outside itself. Tests pass their own. */
export interface Deps {
  exec: Exec;
  now: () => Date;
}

const LIVE: Deps = { exec: runCommand, now: () => new Date() };

/**
 * Report the on-hold OmniFocus projects untouched for more than a number of days, without changing anything.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
  deps: Deps = LIVE,
): Promise<StaleProject[]> {
  const projects = await readOmniFocusProjects(deps.exec);
  return staleProjects(projects, args.staleDays, deps.now());
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  /** swamp always passes one; optional so a bare test context still runs. */
  logger?: {
    info: (message: string, values: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/omnifocus-housekeeping` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/omnifocus-housekeeping",
  version: "2026.12.02.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        'A list of the stale on-hold projects, each with its name, OmniFocus ID and days since it last changed. With none, the answer is exactly "OmniFocus has nothing to tidy."',
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "Report the on-hold OmniFocus projects untouched for more than a number of days, without changing anything.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info(
          "Reading OmniFocus for on-hold projects untouched for more than {days} days",
          { days: args.staleDays },
        );
        const items = await behaviour.run(args, context.globalArgs);
        context.logger?.info("Found {count} stale on-hold projects", {
          count: items.length,
        });
        const text = reportText(items, args.staleDays);
        const result: Result = {
          args,
          items,
          report: text === null ? [] : [{ text }],
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
