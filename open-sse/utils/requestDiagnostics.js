import { createHash, randomUUID } from "node:crypto";

// Diagnostic events deliberately exclude prompts, headers, credentials and raw upstream errors.
export function createRequestDiagnostics(connectionId = null, requestId = randomUUID()) {
  return {
    requestId,
    account: connectionId ? createHash("sha256").update(String(connectionId)).digest("hex").slice(0, 12) : "unknown",
    attempts: 0,
  };
}

function safeLabel(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_./():-]{1,120}$/.test(value) ? value : "unknown";
}

export function logRequestDiagnostic(log, context, event, fields = {}) {
  if (!context) return;
  const data = { requestId: safeLabel(context.requestId), account: safeLabel(context.account), event: safeLabel(event) };
  for (const key of ["model", "upstreamModel", "tier", "reason"]) {
    if (fields[key] != null) data[key] = safeLabel(fields[key]);
  }
  for (const key of ["attempt", "status", "headersMs", "deadlineMs", "waitMs", "hop"]) {
    if (Number.isFinite(fields[key]) && fields[key] >= 0) data[key] = Math.round(fields[key]);
  }
  log?.info?.("REQUEST_DIAG", JSON.stringify(data));
}
