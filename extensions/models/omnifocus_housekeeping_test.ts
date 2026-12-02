/**
 * Tests for @puddleworks/omnifocus-housekeeping.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./omnifocus_housekeeping.ts";

/** Values for the required inputs. */
const REQUIRED = {};

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/omnifocus-housekeeping");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), ["staleDays"]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { staleDays: 90 });
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["staleDays", 1.5],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// The behaviour: which projects are stale, how they are read, how they read.
// ---------------------------------------------------------------------------

import { assertRejects } from "jsr:@std/assert@1.0.19";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import {
  type CommandResult,
  type OmniFocusProject,
  READ_SCRIPT,
  readOmniFocusProjects,
  reportText,
  run,
  type StaleProject,
  staleProjects,
} from "./omnifocus_housekeeping.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-02T12:00:00Z");

/** A project last changed `days` days before NOW, on hold unless told otherwise. */
function project(
  id: string,
  days: number,
  status = "on hold status",
  effectiveStatus = status,
): OmniFocusProject {
  return {
    id,
    name: `Project ${id}`,
    status,
    effectiveStatus,
    modified: new Date(NOW.getTime() - days * DAY),
  };
}

Deno.test("AC1: an on-hold project untouched for more than staleDays is reported with name, id and days", () => {
  assertEquals(staleProjects([project("a", 120)], 90, NOW), [
    { name: "Project a", id: "a", daysSinceChange: 120 },
  ]);
});

Deno.test("AC3: a project untouched for exactly staleDays days is not reported", () => {
  assertEquals(staleProjects([project("a", 90)], 90, NOW), []);
});

Deno.test("AC3: a project untouched for staleDays days and one hour is reported, as whole days", () => {
  assertEquals(staleProjects([project("a", 90 + 1 / 24)], 90, NOW), [
    { name: "Project a", id: "a", daysSinceChange: 90 },
  ]);
});

Deno.test("AC3: staleDays decides which projects are stale", () => {
  const projects = [project("a", 20), project("b", 40)];
  assertEquals(staleProjects(projects, 30, NOW).map((p) => p.id), ["b"]);
  assertEquals(staleProjects(projects, 10, NOW).map((p) => p.id), ["b", "a"]);
  assertEquals(staleProjects(projects, 0, NOW).length, 2);
});

Deno.test("AC4: active, completed and dropped projects are never reported", () => {
  const projects = [
    project("active", 400, "active status"),
    project("done", 400, "done status"),
    project("dropped", 400, "dropped status"),
  ];
  assertEquals(staleProjects(projects, 90, NOW), []);
});

Deno.test("AC4: an on-hold project in a dropped folder is effectively dropped and not reported", () => {
  const projects = [
    project("in-dropped-folder", 400, "on hold status", "dropped status"),
  ];
  assertEquals(staleProjects(projects, 90, NOW), []);
});

Deno.test("a project with no modification date is not reported", () => {
  assertEquals(
    staleProjects([{ ...project("a", 400), modified: null }], 90, NOW),
    [],
  );
});

Deno.test("stale projects come most stale first, then by name", () => {
  const projects = [project("b", 100), project("c", 300), project("a", 100)];
  assertEquals(staleProjects(projects, 90, NOW).map((p) => p.id), [
    "c",
    "a",
    "b",
  ]);
});

Deno.test("AC5: with nothing stale the report is empty", () => {
  assertEquals(staleProjects([project("a", 10)], 90, NOW), []);
  assertEquals(reportText([], 90), null);
});

Deno.test("the report names the limit and lists each project on its own line", () => {
  assertEquals(
    reportText([
      { name: "Garden", id: "g1", daysSinceChange: 200 },
      { name: "Taxes", id: "t1", daysSinceChange: 1 },
    ], 90),
    "2 on-hold projects in OmniFocus untouched for more than 90 days:\n" +
      "- Garden (g1): 200 days since last change\n" +
      "- Taxes (t1): 1 day since last change",
  );
  assertEquals(
    reportText([{ name: "Garden", id: "g1", daysSinceChange: 200 }], 1),
    "1 on-hold project in OmniFocus untouched for more than 1 day:\n" +
      "- Garden (g1): 200 days since last change",
  );
});

// --- Reading OmniFocus -------------------------------------------------------

/** What osascript prints for these projects, as READ_SCRIPT writes it. */
function osascriptOutput(projects: OmniFocusProject[]): string {
  const ids = projects.map((p) => p.id);
  return JSON.stringify({
    ids,
    status: projects.map((p) => p.status),
    effectiveStatus: projects.map((p) => p.effectiveStatus),
    name: projects.map((p) => p.name),
    modified: projects.map((p) => p.modified?.toISOString() ?? null),
    idsAfter: ids,
  });
}

function fakeExec(result: Partial<CommandResult>) {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> =
    [];
  const exec = (command: string, args: string[], timeoutMs: number) => {
    calls.push({ command, args, timeoutMs });
    return Promise.resolve({
      code: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      ...result,
    });
  };
  return { exec, calls };
}

Deno.test("reads every project through osascript's JavaScript, with a time limit under the recipe's 10 s", async () => {
  const projects = [project("a", 120), project("b", 5, "active status")];
  const { exec, calls } = fakeExec({
    stdout: osascriptOutput(projects) + "\n",
  });
  assertEquals(await readOmniFocusProjects(exec), projects);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].command, "osascript");
  assertEquals(calls[0].args, ["-l", "JavaScript", "-e", READ_SCRIPT]);
  assertEquals(calls[0].timeoutMs <= 8000, true);
});

Deno.test("a read whose lists differ in length is refused", async () => {
  const out = JSON.parse(osascriptOutput([project("a", 1), project("b", 2)]));
  out.name = ["only one"];
  const { exec } = fakeExec({ stdout: JSON.stringify(out) });
  await assertRejects(
    () => readOmniFocusProjects(exec),
    Error,
    "OmniFocus changed during the read",
  );
});

Deno.test("a read where the projects moved between the first and last list is refused", async () => {
  const out = JSON.parse(osascriptOutput([project("a", 1), project("b", 2)]));
  out.idsAfter = ["b", "a"];
  const { exec } = fakeExec({ stdout: JSON.stringify(out) });
  await assertRejects(
    () => readOmniFocusProjects(exec),
    Error,
    "OmniFocus changed during the read",
  );
});

Deno.test("a failed osascript run is reported with its error", async () => {
  const { exec } = fakeExec({
    code: 1,
    stderr:
      "execution error: Not authorized to send Apple events to OmniFocus. (-1743)",
  });
  await assertRejects(
    () => readOmniFocusProjects(exec),
    Error,
    "Not authorized to send Apple events to OmniFocus",
  );
});

Deno.test("a read that runs out of time says OmniFocus did not answer", async () => {
  const { exec } = fakeExec({ code: 143, timedOut: true });
  await assertRejects(
    () => readOmniFocusProjects(exec),
    Error,
    "OmniFocus did not answer",
  );
});

Deno.test("output that is not the expected JSON is refused", async () => {
  const { exec } = fakeExec({ stdout: "not json" });
  await assertRejects(() => readOmniFocusProjects(exec), Error, "OmniFocus");
});

Deno.test("AC6: the read script only reads project properties and changes nothing", () => {
  const calls = [...READ_SCRIPT.matchAll(/\.(\w+)\(/g)].map((m) => m[1]);
  const allowed = new Set([
    "id",
    "status",
    "effectiveStatus",
    "name",
    "modificationDate",
    "map",
    "toISOString",
    "stringify",
  ]);
  for (const call of calls) {
    assertEquals(allowed.has(call), true, `${call} is not a read`);
  }
  assertEquals(
    /\.\w+\s*=(?!=)/.test(READ_SCRIPT),
    false,
    "the script assigns to a property",
  );
  assertEquals(
    /\b(delete|make|move|set|markComplete|markIncomplete|duplicate|save|sync)\b/i
      .test(READ_SCRIPT),
    false,
  );
});

// --- run ---------------------------------------------------------------------

/** Run the method as swamp does, with the given items from `run`, and return what it wrote. */
async function execute(
  items: StaleProject[],
  staleDays = 90,
): Promise<Record<string, unknown>> {
  using _runStub = stub(behaviour, "run", () => Promise.resolve(items));
  const writes: Array<Record<string, unknown>> = [];
  await model.methods.run.execute({ staleDays }, {
    globalArgs: SETTINGS,
    writeResource: (_specName, name, data) => {
      writes.push(data);
      return Promise.resolve({ name });
    },
  });
  return writes[0];
}

Deno.test("run reads OmniFocus once and returns the stale projects", async () => {
  const projects = [
    project("a", 120),
    project("b", 30),
    project("c", 400, "on hold status", "dropped status"),
  ];
  const { exec, calls } = fakeExec({ stdout: osascriptOutput(projects) });
  const items = await run({ staleDays: 90 }, {}, { exec, now: () => NOW });
  assertEquals(calls.length, 1);
  assertEquals(items, [{ name: "Project a", id: "a", daysSinceChange: 120 }]);
});

Deno.test("the result resource holds the items and the whole report", async () => {
  const written = await execute([{
    name: "Garden",
    id: "g1",
    daysSinceChange: 200,
  }]);
  assertEquals(written.items, [{
    name: "Garden",
    id: "g1",
    daysSinceChange: 200,
  }]);
  assertEquals(written.report, [{
    text:
      "1 on-hold project in OmniFocus untouched for more than 90 days:\n- Garden (g1): 200 days since last change",
  }]);
  assertEquals(ResultSchema.safeParse(written).success, true);
});

Deno.test("with nothing stale the result has no report", async () => {
  const written = await execute([]);
  assertEquals(written.items, []);
  assertEquals(written.report, []);
});

Deno.test("staleDays cannot be negative", () => {
  assertEquals(RunArgsSchema.safeParse({ staleDays: -1 }).success, false);
  assertEquals(RunArgsSchema.safeParse({ staleDays: 0 }).success, true);
});

// --- The recipe and the manifest --------------------------------------------

const root = new URL("../../", import.meta.url);
const recipeWorkflow = parseYaml(
  await Deno.readTextFile(
    new URL("workflows/workflow-omnifocus-housekeeping-recipe.yaml", root),
  ),
) as {
  tags: { puddlerouterRecipe: string };
  inputs: { properties: Record<string, unknown> };
};
const recipe = JSON.parse(recipeWorkflow.tags.puddlerouterRecipe);
const WHEN_EMPTY = "OmniFocus has nothing to tidy.";

/** As @puddleworks/recipes matches a turn: whole turn, any case, spaces collapsed. */
function routerMatches(turn: string): boolean {
  return new RegExp(`^(?:${recipe.pattern})$`, "i").test(
    turn.trim().replace(/\s+/g, " "),
  );
}

/** As @puddleworks/recipes renders a result (its `fill` and `render`). */
function routerRenders(attrs: Record<string, unknown>): string {
  const pick = (v: unknown, path: string) =>
    path.split(".").reduce<unknown>(
      (o, k) => (typeof o === "object" && o !== null
        ? (o as Record<string, unknown>)[k]
        : undefined),
      v,
    );
  const fill = (t: string, data: unknown) =>
    t.replace(/\{([\w.]+)\}/g, (_w, p) => String(pick(data, p) ?? ""));
  const list = pick(attrs, recipe.each.path) as unknown[];
  if (list.length === 0) return recipe.empty;
  const lines = list.slice(0, 20).map((item) => fill(recipe.each.line, item))
    .join("\n");
  return fill(recipe.template, { ...attrs, count: list.length, lines });
}

Deno.test("AC1, AC2: both agreed phrases reach the recipe, as the router matches them", () => {
  for (
    const phrase of [
      "omnifocus housekeeping report",
      "what needs tidying in omnifocus",
      "  OmniFocus   Housekeeping Report ",
      "What needs tidying in OmniFocus?",
    ]
  ) {
    assertEquals(routerMatches(phrase), true, phrase);
  }
  assertEquals(routerMatches("drop my stale omnifocus projects"), false);
});

Deno.test("AC5: with nothing stale the recipe answers exactly the agreed words", () => {
  assertEquals(recipe.empty, WHEN_EMPTY);
  assertEquals(routerRenders({ items: [], report: [] }), WHEN_EMPTY);
});

Deno.test("the recipe answers with the whole report, even past 20 projects", async () => {
  const projects = Array.from(
    { length: 25 },
    (_, i) => project(`p${i}`, 100 + i),
  );
  const { exec } = fakeExec({ stdout: osascriptOutput(projects) });
  const written = await execute(
    await run({ staleDays: 90 }, {}, { exec, now: () => NOW }),
  );
  const answer = routerRenders(written);
  assertEquals(answer, (written.report as Array<{ text: string }>)[0].text);
  assertEquals(answer.split("\n").length, 26);
});

Deno.test("the recipe runs with the default staleDays and asks for nothing", () => {
  assertEquals(recipe.inputs, {});
  assertEquals(recipeWorkflow.inputs.properties, {});
});

Deno.test("the manifest says the recipe only reads", async () => {
  const manifest = parseYaml(
    await Deno.readTextFile(new URL("manifest.yaml", root)),
  ) as { labels: string[] };
  assertEquals(manifest.labels.includes("puddlerouter-recipe"), true);
  assertEquals(manifest.labels.includes("effects-read"), true);
});

Deno.test("the workflow's staleDays input matches the method's", async () => {
  const wf = parseYaml(
    await Deno.readTextFile(
      new URL("workflows/workflow-omnifocus-housekeeping.yaml", root),
    ),
  ) as {
    inputs: {
      properties: { staleDays: { minimum?: number; default: number } };
    };
  };
  assertEquals(wf.inputs.properties.staleDays.minimum, 0);
  assertEquals(wf.inputs.properties.staleDays.default, 90);
});

Deno.test("the app has no settings", () => {
  assertEquals(Object.keys(GlobalArgsSchema.shape), []);
});

Deno.test("run logs the limit it starts with and how many it found", async () => {
  using _runStub = stub(
    behaviour,
    "run",
    () => Promise.resolve([{ name: "Garden", id: "g1", daysSinceChange: 200 }]),
  );
  const logged: Array<[string, Record<string, unknown>]> = [];
  await model.methods.run.execute({ staleDays: 30 }, {
    globalArgs: SETTINGS,
    writeResource: (_specName, name) => Promise.resolve({ name }),
    logger: {
      info: (message: string, values: Record<string, unknown>) => {
        logged.push([message, values]);
      },
    },
  });
  assertEquals(logged, [
    [
      "Reading OmniFocus for on-hold projects untouched for more than {days} days",
      {
        days: 30,
      },
    ],
    ["Found {count} stale on-hold projects", { count: 1 }],
  ]);
});
