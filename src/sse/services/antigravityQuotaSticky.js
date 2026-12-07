import registry from "open-sse/providers/registry/antigravity.js";
import { getAntigravityUsage } from "open-sse/services/usage/google.js";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { getProviderConnections, getProviderConnectionById, getSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getQuotaSession, getQuotaReading, saveQuotaReading, commitQuotaSelection } from "@/lib/db/repos/quotaStickyRepo";
import { checkAndRefreshToken } from "./tokenRefresh.js";
import { getAntigravityModelQuota } from "./antigravityQuota.js";

const RESERVE = 5;
const FRESH_MS = 30_000;
const STANDBY_MS = 300_000;
const runtime = globalThis.__antigravityQuotaSticky ??= {
  checking: new Map(), selecting: new Map(), queue: Promise.resolve(), sweep: null, timer: null,
};

export function usesQuotaSticky(settings) {
  return settings?.providerStrategies?.antigravity?.fallbackStrategy === "quota-sticky";
}

export function modelReading(quotas, model, weeklyOnly = false) {
  if (!quotas || !model) return null;
  const clean = model.replace(/\([^()]+\)$/, "");
  const entry = registry.models.find(m => m.id === clean);
  const exact = entry?.upstreamModelId?.replace(/\([^()]+\)$/, "") || clean;
  const direct = quotas?.[exact] || quotas?.[clean];
  if (!Number.isFinite(direct?.remainingPercentage) && !(entry && weeklyOnly)) return null;
  // A known shared window can further constrain the exact tier.
  const applicable = { [exact]: direct };
  if (entry) {
    for (const [key, value] of Object.entries(quotas)) {
      if (value && (key.endsWith("_weekly") || key.endsWith("_session"))) applicable[key] = value;
    }
  }
  const result = getAntigravityModelQuota(applicable, exact);
  return result ? { ...result, source: result === direct ? exact : result.displayName || exact } : null;
}

function delayFor(reading, standby) {
  if (reading.percent === null || reading.percent <= RESERVE) return reading.retryAt - reading.checkedAt;
  return standby ? STANDBY_MS : FRESH_MS;
}

function due(reading, model, standby) {
  return !reading || reading.model !== model ||
    Date.now() >= reading.checkedAt + delayFor(reading, standby);
}

async function observe(id, model, standby) {
  const prior = await getQuotaReading(id, model);
  if (!due(prior, model, standby)) return prior;
  const key = JSON.stringify([id, model]);
  if (runtime.checking.has(key)) return runtime.checking.get(key);
  const pending = refresh(id, model, prior);
  runtime.checking.set(key, pending);
  try { return await pending; }
  finally { runtime.checking.delete(key); }
}

async function refresh(id, model, prior) {
  const account = await getProviderConnectionById(id);
  if (!account?.isActive || account.authType !== "oauth" || !usesQuotaSticky(await getSettings())) return null;
  const checkedAt = Date.now();
  let quota = null;
  let reason = null;
  try {
    const credentials = await checkAndRefreshToken("antigravity", account);
    const proxy = await resolveConnectionProxyConfig(credentials.providerSpecificData || {});
    const usage = await getAntigravityUsage(credentials.accessToken, credentials.providerSpecificData, proxy);
    const tier = usage?.subscriptionInfo;
    const weeklyOnly = Boolean(tier && (!tier.paidTier?.id || tier.paidTier.id === "free-tier"));
    quota = modelReading(usage?.quotas, model, weeklyOnly);
    if (!quota) reason = usage?.message ? "Quota check failed" : "Model quota unavailable";
  } catch {
    reason = "Quota check failed";
  }
  const percent = quota?.remainingPercentage ?? null;
  const attempts = percent === null || percent <= RESERVE
    ? Math.min(6, (prior?.model === model ? prior.attempts || 0 : 0) + 1) : 0;
  const reset = Date.parse(quota?.resetAt);
  const retryAt = percent !== null && percent <= RESERVE && reset > checkedAt
    ? reset : checkedAt + FRESH_MS * 2 ** Math.max(0, attempts - 1);
  const reading = { model, percent, checkedAt, retryAt, attempts, reason, source: quota?.source || null, revision: account.antigravityQuotaRevision || null };
  const saved = await saveQuotaReading(id, reading);
  return saved ? reading : null;
}

async function sweep() {
  if (!usesQuotaSticky(await getSettings())) {
    clearInterval(runtime.timer);
    runtime.timer = null;
    return;
  }
  const { id, model } = await getQuotaSession();
  if (!model) return;
  const accounts = (await getProviderConnections({ provider: "antigravity", isActive: true }))
    .filter(c => c.authType === "oauth");
  let index = 0;
  async function worker() {
    while (index < accounts.length) {
      const account = accounts[index++];
      await observe(account.id, model, account.id !== id);
    }
  }
  await Promise.all([worker(), worker()]);
}

function scheduleSweep() {
  if (!runtime.sweep) runtime.sweep = sweep().catch(() => console.warn("[Quota Sticky] Background check failed"))
    .finally(() => { runtime.sweep = null; });
}

export function startQuotaStickyMonitor() {
  if (runtime.timer) return;
  runtime.timer = setInterval(scheduleSweep, FRESH_MS);
  runtime.timer.unref?.();
  scheduleSweep();
}

async function select(model, excluded) {
  const session = await getQuotaSession();
  const accounts = (await getProviderConnections({ provider: "antigravity", isActive: true }))
    .filter(c => c.authType === "oauth");
  const held = accounts.find(c => c.id === session.id);
  const candidates = held ? [held, ...accounts.filter(c => c !== held)] : accounts;
  let next = null;
  let blockedHeld = false;
  let reason = "No enabled account has confirmed model quota above 5%";
  let retryAt = Infinity;
  // Check the pin alone. For a cold pool, inspect two candidates at a time
  // and preserve priority order even when the lower priority check finishes first.
  for (let offset = 0; offset < candidates.length && !next && !blockedHeld;) {
    const batch = candidates.slice(offset, offset + (held && offset === 0 ? 1 : 2));
    offset += batch.length;
    const readings = await Promise.all(batch.map(account => observe(account.id, model, false)));
    for (const [index, reading] of readings.entries()) {
      if (!reading) continue;
      const account = batch[index];
      if (reading.percent === null || reading.percent <= RESERVE) retryAt = Math.min(retryAt, reading.retryAt);
      if (reading.percent !== null && reading.percent <= RESERVE) continue;
      if (reading.percent === null || isModelLockActive(account, model) || excluded.has(account.id)) {
        if (account !== held) continue;
        reason = reading.reason || "Held account is temporarily unavailable";
        blockedHeld = true;
      } else {
        next = account.id;
      }
      break;
    }
  }
  if (!await commitQuotaSelection(session.id, blockedHeld ? held.id : next, model, !blockedHeld)) return { reason: "Account selection changed" };
  startQuotaStickyMonitor();
  return { id: next, reason, retryAt: Number.isFinite(retryAt) ? retryAt : Date.now() + FRESH_MS };
}

export async function selectQuotaAccount(model, excluded) {
  if (!model) return { reason: "A model is required to check quota" };
  const key = JSON.stringify([model, ...Array.from(excluded).sort()]);
  let result = runtime.selecting.get(key);
  if (!result) {
    result = runtime.queue.then(() => select(model, excluded))
      .finally(() => runtime.selecting.delete(key));
    runtime.selecting.set(key, result);
    runtime.queue = result.catch(() => {});
  }
  // A cold pool may need several upstream quota lookups. Bound the caller's
  // wait while the shared check continues for subsequent requests.
  let timeout;
  try {
    return await Promise.race([result, new Promise(resolve => {
      timeout = setTimeout(() => resolve({
        reason: "Checking Antigravity model quota", retryAt: Date.now() + 5_000,
      }), 12_000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function quotaStickyStatus() {
  const session = await getQuotaSession();
  const accounts = await getProviderConnections({ provider: "antigravity" });
  const rows = await Promise.all(accounts.map(async c => {
    const current = await getQuotaReading(c.id, session.model);
    const held = c.id === session.id;
    const stale = current && due(current, session.model, !held);
    let status = "Quota unknown";
    if (!c.isActive) status = "Manually disabled";
    else if (current && !stale && current.percent !== null) {
      if (current.percent <= RESERVE) status = "Quota paused";
      else if (isModelLockActive(c, session.model)) status = "Temporarily unavailable";
      else status = held ? "Serving" : "Standby";
    }
    return [c.id, { status, percent: stale ? null : current?.percent, checkedAt: current?.checkedAt,
      nextCheck: current && current.checkedAt + delayFor(current, !held), source: current?.source, reason: current?.reason }];
  }));
  return { model: session.model || null, accounts: Object.fromEntries(rows) };
}
