"use strict";

const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
const test = require("node:test");
test.after(() => ipcFixture.restore());
const assert = require("node:assert/strict");
const { CommandHandler } = require("../../../src/helpers/commands/handler");

test("CommandHandler: blocked utterances show blocked overlay and do not execute", async () => {
  const handler = new CommandHandler();
  let overlayPayload = null;
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-overlay-update") overlayPayload = payload;
          },
        },
      },
    },
  });

  const result = await handler.handleTranscript("system shutdown karo");
  assert.equal(result.blocked, true);
  assert.equal(overlayPayload?.state, "blocked");

  const history = handler.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].status, "blocked");
});

test("CommandHandler: unknown utterances show samajh nahi aaya overlay and do not execute", async () => {
  const handler = new CommandHandler();
  let overlayPayload = null;
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-overlay-update") overlayPayload = payload;
          },
        },
      },
    },
  });

  const result = await handler.handleTranscript("kuch bhi ultra non existent random sentence");
  assert.equal(result.unknown, true);
  assert.equal(overlayPayload?.state, "unknown");

  const history = handler.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].status, "unknown");
});

test("CommandHandler: cancel utterance cancels immediately", async () => {
  const handler = new CommandHandler();
  let overlayPayload = null;
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-overlay-update") overlayPayload = payload;
          },
        },
      },
    },
  });

  const result = await handler.handleTranscript("ruko");
  assert.equal(result.cancelled, true);
  assert.equal(overlayPayload?.state, "cancelled");

  const history = handler.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].status, "cancelled");
});

test("CommandHandler: cancelPending cancels pending consequential action", async () => {
  let executed = 0;
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
  });
  const overlayEvents = [];
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-overlay-update") overlayEvents.push(payload);
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  const promise = handler.handleTranscript("chrome kholo");
  assert.equal(handler.pending !== null, true);
  assert.equal(confirmEvents.length, 1);
  assert.equal(typeof confirmEvents[0].confirmId, "string");
  assert.equal(overlayEvents[0]?.state, "confirming");

  const didCancel = handler.cancelPending();
  assert.equal(didCancel, true);

  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(executed, 0);
});

test("CommandHandler: consequential command waits for confirmPending(true) and executes once approved", async () => {
  const executedCommands = [];
  const handler = new CommandHandler({
    execute: async (action) => {
      executedCommands.push(action);
      return { success: true };
    },
    confirmTimeoutMs: 500,
  });
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  const promise = handler.handleTranscript("tab band karo");
  assert.equal(executedCommands.length, 0);
  assert.equal(confirmEvents.length, 1);
  const { confirmId } = confirmEvents[0];

  // Mismatched confirmId is ignored
  assert.equal(handler.confirmPending(true, "wrong-id"), false);
  assert.equal(executedCommands.length, 0);

  // Affirmative approval executes the command
  assert.equal(handler.confirmPending(true, confirmId), true);
  const result = await promise;
  assert.equal(result.success, true);
  assert.equal(executedCommands.length, 1);
  assert.equal(executedCommands[0].commandId, "close_tab");
});

test("CommandHandler: consequential command supports confirmPending(true) without confirmId and never auto-executes on timeout", async () => {
  let executed = 0;
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
    confirmTimeoutMs: 40,
  });

  const timedOutPromise = handler.handleTranscript("enter dabao");
  const timedOutResult = await timedOutPromise;
  assert.equal(timedOutResult.cancelled, true);
  assert.equal(timedOutResult.timedOut, true);
  assert.equal(executed, 0);
  assert.equal(handler.pending, null);

  const approvedPromise = handler.handleTranscript("chrome kholo");
  assert.equal(handler.confirmPending(true), true);
  const approvedResult = await approvedPromise;
  assert.equal(approvedResult.success, true);
  assert.equal(executed, 1);
});

test("CommandHandler: confirmPending(false, confirmId) cancels cleanly without execution", async () => {
  let executed = 0;
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
  });
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  const promise = handler.handleTranscript("chrome kholo");
  const { confirmId } = confirmEvents[0];
  assert.equal(handler.confirmPending(false, confirmId), true);

  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(executed, 0);
});

test("CommandHandler: safe non-consequential command executes immediately without confirmation", async () => {
  const executedCommands = [];
  const handler = new CommandHandler({
    execute: async (action) => {
      executedCommands.push(action);
      return { success: true };
    },
  });
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  const result = await handler.handleTranscript("next tab");
  assert.equal(result.success, true);
  assert.equal(executedCommands.length, 1);
  assert.equal(executedCommands[0].commandId, "next_tab");
  assert.equal(confirmEvents.length, 0);
  assert.equal(handler.pending, null);
});

test("CommandHandler: sensitiveContext blocks even safe commands", async () => {
  let executed = 0;
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
    getObservation: () => ({ sensitiveContext: true }),
  });
  let overlayPayload = null;
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-overlay-update") overlayPayload = payload;
          },
        },
      },
    },
  });

  const result = await handler.handleTranscript("next tab");
  assert.equal(result.blocked, true);
  assert.equal(executed, 0);
  assert.equal(overlayPayload?.state, "blocked");
});

test("CommandHandler: clearHistory resets history list", async () => {
  const handler = new CommandHandler();
  handler.history = [{ id: 1, text: "foo", status: "executed" }];
  assert.equal(handler.getHistory().length, 1);
  handler.clearHistory();
  assert.equal(handler.getHistory().length, 0);
});

test("CommandHandler: rejects non-boolean approvals and aborts on target window change", async () => {
  let executed = 0;
  let currentObs = { windowTitle: "Notepad", processName: "notepad", hwnd: "100" };
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
    getObservation: () => currentObs,
  });
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  const p1 = handler.handleTranscript("chrome kholo");
  const { confirmId } = confirmEvents[0];
  assert.equal(handler.confirmPending("true", confirmId), false);
  assert.equal(handler.confirmPending(1, confirmId), false);
  assert.equal(executed, 0);

  // Target window changes before affirmative approval
  currentObs = { windowTitle: "PowerShell", processName: "powershell", hwnd: "200" };
  assert.equal(handler.confirmPending(true, confirmId), false);
  const res1 = await p1;
  assert.equal(res1.cancelled, true);
  assert.equal(res1.reason, "target_changed");
  assert.equal(executed, 0);
});

test("CommandHandler: rejects repeated/stale confirmPending replies and runs freshness recheck on allow commands", async () => {
  let executed = 0;
  let obsCalls = 0;
  let currentObs = { windowTitle: "Notepad", processName: "notepad", hwnd: "100" };
  const handler = new CommandHandler({
    execute: async () => {
      executed += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { success: true };
    },
    getObservation: () => {
      obsCalls += 1;
      return currentObs;
    },
  });
  const confirmEvents = [];
  handler.setDependencies({
    windowManager: {
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (channel, payload) => {
            if (channel === "command-confirm-required") confirmEvents.push(payload);
          },
        },
      },
    },
  });

  // 1. Repeated confirmPending replies (with or without confirmId) return false after settlement
  const p1 = handler.handleTranscript("chrome kholo");
  const { confirmId } = confirmEvents[0];
  assert.equal(handler.confirmPending(true, confirmId), true);
  assert.equal(handler.confirmPending(true, confirmId), false);
  assert.equal(handler.confirmPending(true), false);
  const r1 = await p1;
  assert.equal(r1.success, true);
  assert.equal(executed, 1);

  // 2. Routine ("allow") command runs freshness recheck before dispatch and aborts on target_changed
  obsCalls = 0;
  const handlerAllow = new CommandHandler({
    execute: async () => {
      executed += 1;
      return { success: true };
    },
    getObservation: () => {
      obsCalls += 1;
      if (obsCalls === 1) {
        return { windowTitle: "Chrome", processName: "chrome", hwnd: "300" };
      }
      return { windowTitle: "1Password", processName: "1password", hwnd: "400" };
    },
  });

  const allowRes = await handlerAllow.handleTranscript("next tab");
  assert.equal(obsCalls, 2);
  assert.equal(allowRes.cancelled, true);
  assert.equal(allowRes.reason, "target_changed");
  assert.equal(executed, 1);

  // 3. Tutor mode stays read-only and never executes
  const tutorRes = await handlerAllow.handleTranscript("next tab", { agentMode: "tutor" });
  assert.equal(tutorRes.tutorHighlight, true);
  assert.equal(executed, 1);
});
