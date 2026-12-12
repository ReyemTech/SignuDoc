function noFailures(errors) {
  return Array.isArray(errors) && errors.length === 0;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isRecoveryHealth(health) {
  return (
    health &&
    typeof health === "object" &&
    ["ready", "degraded"].includes(health.status) &&
    ["pending", "running", "succeeded", "needs_attention", "cancelled"].every(
      (state) => isCount(health.counts?.[state]),
    ) &&
    Array.isArray(health.attention) &&
    health.attention.every(
      (item) =>
        item &&
        typeof item.id === "string" &&
        ["email", "finalize_envelope"].includes(item.kind) &&
        (item.code === null || typeof item.code === "string") &&
        isCount(item.attempts),
    ) &&
    health.attention.length <= health.counts.needs_attention &&
    isCount(health.pendingSigningLockAlerts) &&
    health.status ===
      (health.counts.needs_attention > 0 || health.pendingSigningLockAlerts > 0
        ? "degraded"
        : "ready")
  );
}

function isCompletedSummary(path, summary) {
  if (
    !summary ||
    (summary.status !== undefined && summary.status !== "ran") ||
    summary.stoppedEarly === true ||
    summary.schedule?.stoppedEarly === true
  ) {
    return false;
  }

  if (path === "/api/internal/recovery") {
    const health = summary.health;
    return (
      summary.status === "ran" &&
      summary.enabled === true &&
      isCount(summary.processed) &&
      summary.processed <= 20 &&
      summary.failed === 0 &&
      summary.budgetExhausted === false &&
      isRecoveryHealth(health)
    );
  }

  if (path === "/api/internal/backup") {
    return (
      typeof summary.databaseBackup === "string" &&
      summary.databaseBackup.trim().length > 0 &&
      summary.stoppedEarly === false &&
      noFailures(summary.fileFailures)
    );
  }

  return (
    path === "/api/internal/retention" &&
    Number.isFinite(summary.ranAt) &&
    summary.schedule?.stoppedEarly === false &&
    [
      summary.accountPurgeFailures,
      summary.draftDeletionFailures,
      summary.finishedEnvelopeDeletionFailures,
      summary.schedule.expiryNoticeFailures,
      summary.schedule.reminderFailures,
    ].every(noFailures)
  );
}

async function main() {
  const { JOB_URL } = process.env;
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !JOB_URL) {
    console.error("Scheduled request is missing its URL or credentials.");
    process.exitCode = 1;
    return;
  }

  const url = new URL(JOB_URL);
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
    redirect: "manual",
    signal: AbortSignal.timeout(270_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.error(`Scheduled request returned HTTP ${response.status}.`);
    process.exitCode = 1;
    return;
  }

  const summary = await response.json();
  if (!isCompletedSummary(url.pathname, summary)) {
    console.error("Scheduled request did not return a completed run summary.");
    process.exitCode = 1;
  }
}

main().catch(() => {
  console.error("Scheduled request failed.");
  process.exitCode = 1;
});
