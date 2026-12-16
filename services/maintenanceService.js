import { config } from "../config/envConfig.js";

let manualMaintenanceOverride = null;
let autoMaintenanceReason = null;
let lastFailureAt = null;
let lastCheckAt = null;

function isManualMaintenanceEnabled() {
  if (typeof manualMaintenanceOverride === "boolean") {
    return manualMaintenanceOverride;
  }
  return Boolean(config.maintenanceMode);
}

function computeRetryAfterSeconds() {
  const intervalMs = Number(config.maintenanceDbRetryIntervalMs) || 15000;
  if (!lastFailureAt) {
    return Math.max(1, Math.ceil(intervalMs / 1000));
  }
  const elapsedMs = Date.now() - lastFailureAt;
  const remainingMs = Math.max(0, intervalMs - elapsedMs);
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

export function getMaintenanceState() {
  lastCheckAt = Date.now();
  const manualActive = isManualMaintenanceEnabled();

  if (manualActive) {
    return {
      active: true,
      mode: "manual",
      reason: "manual_maintenance",
      retryAfter: computeRetryAfterSeconds()
    };
  }

  if (autoMaintenanceReason) {
    return {
      active: true,
      mode: "auto",
      reason: autoMaintenanceReason,
      retryAfter: computeRetryAfterSeconds()
    };
  }

  return {
    active: false,
    mode: null,
    reason: null,
    retryAfter: null
  };
}

export function setManualMaintenance(enabled) {
  manualMaintenanceOverride = Boolean(enabled);
  lastCheckAt = Date.now();
  return getMaintenanceState();
}

export function reportCriticalFailure(reason = "critical_server_error", error = null) {
  const now = Date.now();
  lastFailureAt = now;
  lastCheckAt = now;

  const isDbReason =
    reason === "db_connection_failed" ||
    String(error?.code || "").startsWith("08") ||
    String(error?.code || "").startsWith("57P") ||
    String(error?.code || "") === "ECONNREFUSED" ||
    String(error?.code || "") === "ETIMEDOUT" ||
    String(error?.code || "") === "ENOTFOUND";

  if (isDbReason && !config.maintenanceAutoOnDbError) {
    return getMaintenanceState();
  }

  autoMaintenanceReason = String(reason || "critical_server_error").trim() || "critical_server_error";
  return getMaintenanceState();
}

export function clearAutoMaintenanceIfHealthy() {
  lastCheckAt = Date.now();
  if (autoMaintenanceReason) {
    autoMaintenanceReason = null;
    lastFailureAt = null;
  }
  return getMaintenanceState();
}
