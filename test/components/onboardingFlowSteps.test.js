const assert = require("node:assert/strict");
const test = require("node:test");
global.React = require("react");

test("onboarding flow steps are permissions, local-setup, and dictation-hotkey", async () => {
  const {
    STEP_ORDER,
    getNextOnboardingStep,
    reconcileStepWithRoute,
    getOnboardingProgress,
  } = await import("../../src/components/onboarding/flow.ts");

  assert.deepEqual(STEP_ORDER, ["permissions", "local-setup", "dictation-hotkey"]);

  assert.equal(getNextOnboardingStep("permissions"), "local-setup");
  assert.equal(getNextOnboardingStep("local-setup"), "dictation-hotkey");
  assert.equal(getNextOnboardingStep("dictation-hotkey"), null);

  assert.equal(reconcileStepWithRoute("local-setup"), "local-setup");
  assert.equal(reconcileStepWithRoute("unknown"), "permissions");

  assert.deepEqual(getOnboardingProgress("permissions"), { index: 0, total: 3 });
  assert.deepEqual(getOnboardingProgress("local-setup"), { index: 1, total: 3 });
  assert.deepEqual(getOnboardingProgress("dictation-hotkey"), { index: 2, total: 3 });
});

test("speechLanguages exports supported language options with auto default", async () => {
  const { SPEECH_LANGUAGES } = await import(
    "../../src/components/onboarding/speechLanguages.ts"
  );
  assert.ok(Array.isArray(SPEECH_LANGUAGES));
  assert.equal(SPEECH_LANGUAGES[0].code, "auto");
});
