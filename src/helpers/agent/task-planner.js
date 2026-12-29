/**
 * Decomposes a compound or multi-step goal into sequential pending steps.
 * Supports English/Hinglish connectors ("then", "and then", "aur", "fir"),
 * semicolons (";"), and numbered lists ("1.", "2.", ...).
 *
 * @param {string} goal
 * @returns {Array<{ id: string, index: number, title: string, status: string, attempts: number }>}
 */
function decomposeGoal(goal) {
  if (typeof goal !== "string") {
    return [];
  }

  const trimmed = goal.trim();
  if (!trimmed) {
    return [];
  }

  const splitPattern =
    /\s*;\s*|(?<=^|[\s;])\d+\.\s+|(?:\s*,\s*)?\b(?:and\s+then|then|aur|fir)\b(?:\s*,\s*|\s+|$)/i;

  const rawParts = trimmed
    .split(splitPattern)
    .map((part) => part.replace(/^[\s,;]+|[\s,;]+$/g, "").trim())
    .filter(Boolean);

  const titles = rawParts.length > 0 ? rawParts : [trimmed];

  return titles.map((title, index) => ({
    id: `step-${index + 1}`,
    index,
    title,
    status: "pending",
    attempts: 0,
  }));
}

/**
 * Marks the first "pending" step as "in_progress" and increments its attempts.
 *
 * @param {Array<object>} plan
 * @returns {{ plan: Array<object>, currentStep: object | null }}
 */
function startNextStep(plan) {
  if (!Array.isArray(plan)) {
    return { plan: [], currentStep: null };
  }

  const nextIndex = plan.findIndex((step) => step && step.status === "pending");
  if (nextIndex === -1) {
    return { plan: [...plan], currentStep: null };
  }

  let currentStep = null;
  const nextPlan = plan.map((step, idx) => {
    if (idx !== nextIndex) {
      return step;
    }
    currentStep = {
      ...step,
      status: "in_progress",
      attempts: (Number(step.attempts) || 0) + 1,
    };
    return currentStep;
  });

  return { plan: nextPlan, currentStep };
}

/**
 * Marks the specified step as "done", optionally attaching a completion note.
 *
 * @param {Array<object>} plan
 * @param {string} stepId
 * @param {string} [note]
 * @returns {Array<object>}
 */
function completeStep(plan, stepId, note) {
  if (!Array.isArray(plan)) {
    return [];
  }

  return plan.map((step) => {
    if (!step || step.id !== stepId) {
      return step;
    }
    const updated = {
      ...step,
      status: "done",
    };
    if (note !== undefined) {
      updated.note = note;
    }
    return updated;
  });
}

/**
 * Marks the specified step as "failed" with an error reason.
 *
 * @param {Array<object>} plan
 * @param {string} stepId
 * @param {string} reason
 * @returns {Array<object>}
 */
function failStep(plan, stepId, reason) {
  if (!Array.isArray(plan)) {
    return [];
  }

  return plan.map((step) => {
    if (!step || step.id !== stepId) {
      return step;
    }
    return {
      ...step,
      status: "failed",
      error: reason,
    };
  });
}

/**
 * Summarizes step counts by status for a plan.
 *
 * @param {Array<object>} plan
 * @returns {{ total: number, done: number, pending: number, inProgress: number, failed: number }}
 */
function summarizePlan(plan) {
  const summary = {
    total: 0,
    done: 0,
    pending: 0,
    inProgress: 0,
    failed: 0,
  };

  if (!Array.isArray(plan)) {
    return summary;
  }

  summary.total = plan.length;
  for (const step of plan) {
    if (!step) continue;
    switch (step.status) {
      case "done":
        summary.done += 1;
        break;
      case "pending":
        summary.pending += 1;
        break;
      case "in_progress":
        summary.inProgress += 1;
        break;
      case "failed":
        summary.failed += 1;
        break;
      default:
        break;
    }
  }

  return summary;
}

module.exports = {
  decomposeGoal,
  startNextStep,
  completeStep,
  failStep,
  summarizePlan,
};
