const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  decomposeGoal,
  startNextStep,
  completeStep,
  failStep,
  summarizePlan,
} = require("../../../src/helpers/agent/task-planner");

const {
  resolveTaskStorePath,
  saveTaskSession,
  getTaskSession,
  listTaskSessions,
  clearTaskSessions,
} = require("../../../src/helpers/agent/task-store");

describe("task-planner", () => {
  test("returns empty array for empty or non-string goals", () => {
    assert.deepEqual(decomposeGoal(""), []);
    assert.deepEqual(decomposeGoal("   "), []);
    assert.deepEqual(decomposeGoal(null), []);
    assert.deepEqual(decomposeGoal(undefined), []);
  });

  test("returns at least 1 step for a single non-empty goal", () => {
    const plan = decomposeGoal("Open VS Code");
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0], {
      id: "step-1",
      index: 0,
      title: "Open VS Code",
      status: "pending",
      attempts: 0,
    });
  });

  test("splits compound goals on English/Hinglish connectors, semicolons, and numbered steps", () => {
    const plan1 = decomposeGoal("Open Chrome, then go to github.com and then search dhwaniflow");
    assert.deepEqual(
      plan1.map((s) => s.title),
      ["Open Chrome", "go to github.com", "search dhwaniflow"]
    );
    assert.deepEqual(
      plan1.map((s) => [s.id, s.index, s.status, s.attempts]),
      [
        ["step-1", 0, "pending", 0],
        ["step-2", 1, "pending", 0],
        ["step-3", 2, "pending", 0],
      ]
    );

    const plan2 = decomposeGoal("Terminal kholo aur npm test chalao fir report bhejo");
    assert.deepEqual(
      plan2.map((s) => s.title),
      ["Terminal kholo", "npm test chalao", "report bhejo"]
    );

    const plan3 = decomposeGoal("1. Open editor; 2. Fix bug 3. Run lint");
    assert.deepEqual(
      plan3.map((s) => s.title),
      ["Open editor", "Fix bug", "Run lint"]
    );

    // Must not split inside words like "first" or "aurora"
    const plan4 = decomposeGoal("Open first aurora tab");
    assert.equal(plan4.length, 1);
    assert.equal(plan4[0].title, "Open first aurora tab");
  });

  test("handles step transitions and plan summarization", () => {
    let plan = decomposeGoal("Step one then Step two then Step three");
    assert.deepEqual(summarizePlan(plan), {
      total: 3,
      done: 0,
      pending: 3,
      inProgress: 0,
      failed: 0,
    });

    let started = startNextStep(plan);
    plan = started.plan;
    assert.equal(started.currentStep.id, "step-1");
    assert.equal(started.currentStep.status, "in_progress");
    assert.equal(started.currentStep.attempts, 1);
    assert.deepEqual(summarizePlan(plan), {
      total: 3,
      done: 0,
      pending: 2,
      inProgress: 1,
      failed: 0,
    });

    plan = completeStep(plan, "step-1", "Opened successfully");
    assert.equal(plan[0].status, "done");
    assert.equal(plan[0].note, "Opened successfully");

    started = startNextStep(plan);
    plan = started.plan;
    assert.equal(started.currentStep.id, "step-2");
    assert.equal(started.currentStep.attempts, 1);

    plan = failStep(plan, "step-2", "Element not found");
    assert.equal(plan[1].status, "failed");
    assert.equal(plan[1].error, "Element not found");

    assert.deepEqual(summarizePlan(plan), {
      total: 3,
      done: 1,
      pending: 1,
      inProgress: 0,
      failed: 1,
    });

    // Complete remaining step and verify startNextStep returns null when none pending
    started = startNextStep(plan);
    plan = completeStep(started.plan, started.currentStep.id);
    const exhausted = startNextStep(plan);
    assert.equal(exhausted.currentStep, null);
    assert.deepEqual(summarizePlan(exhausted.plan), {
      total: 3,
      done: 2,
      pending: 0,
      inProgress: 0,
      failed: 1,
    });
  });
});

describe("task-store", () => {
  let tempDir;
  let storeFile;
  let prevEnvFile;

  beforeEach(() => {
    prevEnvFile = process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dhwaniflow-task-store-"));
    storeFile = path.join(tempDir, "nested", "agent-tasks.json");
    process.env.DHWANIFLOW_AGENT_TASKS_FILE = storeFile;
  });

  afterEach(() => {
    if (prevEnvFile === undefined) {
      delete process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    } else {
      process.env.DHWANIFLOW_AGENT_TASKS_FILE = prevEnvFile;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test("resolves DHWANIFLOW_AGENT_TASKS_FILE when unpackaged or in test", () => {
    assert.equal(resolveTaskStorePath({ isPackaged: false }), path.resolve(storeFile));

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const packagedPath = resolveTaskStorePath({
        isPackaged: true,
        getPath: (name) => path.join(tempDir, name),
      });
      assert.equal(packagedPath, path.join(tempDir, "userData", "agent-tasks.json"));
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });

  test("saves, reloads, lists newest first, updates by runId, and clears sessions atomically", () => {
    assert.deepEqual(listTaskSessions(), []);
    assert.equal(getTaskSession("missing"), null);

    saveTaskSession({ runId: "run-1", goal: "First task", steps: decomposeGoal("First task") });
    saveTaskSession({ runId: "run-2", goal: "Second task", steps: decomposeGoal("Second task") });

    // No leftover .tmp files in directory
    const files = fs.readdirSync(path.dirname(storeFile));
    assert.deepEqual(files, ["agent-tasks.json"]);

    const listed = listTaskSessions();
    assert.deepEqual(
      listed.map((s) => s.runId),
      ["run-2", "run-1"]
    );

    // Update existing run-1 moves it to newest and does not duplicate
    saveTaskSession({ runId: "run-1", goal: "First task", status: "done", steps: [] });
    const afterUpdate = listTaskSessions();
    assert.deepEqual(
      afterUpdate.map((s) => s.runId),
      ["run-1", "run-2"]
    );
    assert.equal(getTaskSession("run-1").status, "done");

    // Clear removes all sessions
    clearTaskSessions();
    assert.deepEqual(listTaskSessions(), []);
    assert.equal(getTaskSession("run-1"), null);
  });

  test("caps stored sessions at 50 most recent", () => {
    for (let i = 1; i <= 55; i += 1) {
      saveTaskSession({ runId: `run-${i}`, goal: `Goal ${i}` });
    }

    const all = listTaskSessions(100);
    assert.equal(all.length, 50);
    assert.equal(all[0].runId, "run-55");
    assert.equal(all[49].runId, "run-6");
    assert.equal(getTaskSession("run-1"), null);
    assert.equal(getTaskSession("run-6").goal, "Goal 6");
  });
});
