import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.stubEnv("DATA_DIR", mkdtempSync(join(tmpdir(), "9router-sticky-test-")));
const usage = vi.hoisted(() => vi.fn());
vi.mock("open-sse/services/usage/google.js", () => ({ getAntigravityUsage: usage }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_, c) => c }));

const { getAdapter } = await import("@/lib/db/driver.js");
const { updateSettings, createProviderConnection, updateProviderConnection } = await import("@/lib/localDb");
const { getProviderCredentials } = await import("@/sse/services/auth.js");
const { modelReading, quotaStickyStatus } = await import("@/sse/services/antigravityQuotaSticky.js");
const { commitQuotaSelection, getQuotaSession, getQuotaReading, saveQuotaReading } = await import("@/lib/db/repos/quotaStickyRepo");
const model = "gemini-3.8-flash-medium";
const high = "gemini-3.8-flash-high";
const db = await getAdapter();
let accounts, remaining, now;
const select = (m = model, excluded = null) => getProviderCredentials("antigravity", excluded, m);
async function settle() { await globalThis.__antigravityQuotaSticky?.sweep; }

beforeEach(async () => {
  await settle();
  clearInterval(globalThis.__antigravityQuotaSticky.timer);
  globalThis.__antigravityQuotaSticky.timer = null;
  db.run("DELETE FROM kv WHERE scope = 'antigravityQuotaSticky'");
  db.run("DELETE FROM providerConnections");
  await updateSettings({ providerStrategies: { antigravity: { fallbackStrategy: "quota-sticky" } } });
  accounts = [];
  for (const name of ["a", "b", "manual"]) {
    accounts.push(await createProviderConnection({ name, authType: "oauth", provider: "antigravity", accessToken: name, isActive: name !== "manual" }));
  }
  remaining = { a: 5.1, b: 80, manual: 100 };
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  usage.mockReset().mockImplementation(async token => ({ quotas: {
    [model]: { remainingPercentage: remaining[token] },
    [high]: { remainingPercentage: token === "a" ? 2 : 40 },
  } }));
});

afterAll(async () => {
  await settle();
  clearInterval(globalThis.__antigravityQuotaSticky.timer);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Antigravity quota sticky through the normal credential selector", () => {
  it("pins through concurrent calls, moves at exactly 5%, and keeps the recovered account on standby", async () => {
    const first = await Promise.all([select(), select(), select()]);
    expect(first.map(r => r.connectionId)).toEqual(Array(3).fill(accounts[0].id));
    await settle();
    remaining.a = 5;
    now += 31_000;
    expect((await select()).connectionId).toBe(accounts[1].id);
    expect((await quotaStickyStatus()).accounts[accounts[0].id].status).toBe("Quota paused");
    remaining.a = 90;
    now += 31_000;
    const timer = globalThis.__antigravityQuotaSticky.timer;
    // Run the same periodic standby check, without waiting for the wall clock.
    clearInterval(timer);
    globalThis.__antigravityQuotaSticky.timer = null;
    expect((await select()).connectionId).toBe(accounts[1].id);
    await settle();
    const view = await quotaStickyStatus();
    expect(view.accounts[accounts[0].id].status).toBe("Standby");
    expect(view.accounts[accounts[2].id].status).toBe("Manually disabled");
    expect(usage.mock.calls.some(([token]) => token === "manual")).toBe(false);
  });
  it("uses the requested tier and persists a single owner across model changes", async () => {
    expect((await select()).connectionId).toBe(accounts[0].id);
    await settle();
    expect((await select(high)).connectionId).toBe(accounts[1].id);
    expect((await getQuotaSession()).id).toBe(accounts[1].id);
    expect((await getQuotaReading(accounts[0].id, model)).percent).toBe(5.1);
    expect((await getQuotaReading(accounts[0].id, high)).percent).toBe(2);
    expect((await select()).connectionId).toBe(accounts[1].id);
  });
  it("does not rotate a healthy pin on a failed attempt or unreadable quota", async () => {
    await select(); await settle();
    expect((await select(model, new Set([accounts[0].id]))).allRateLimited).toBe(true);
    remaining.a = null; now += 31_000;
    expect((await select()).allRateLimited).toBe(true);
    expect((await getQuotaSession()).id).toBe(accounts[0].id);
  });
  it("honors a manual disable during handoff and supports switching back to round robin", async () => {
    await select(); await settle();
    await updateProviderConnection(accounts[0].id, { isActive: false });
    expect(await commitQuotaSelection(accounts[0].id, accounts[0].id, model, true)).toBe(false);
    expect((await select()).connectionId).toBe(accounts[1].id);
    await updateSettings({ providerStrategies: { antigravity: { fallbackStrategy: "round-robin" } } });
    usage.mockClear();
    expect((await select()).connectionId).toBe(accounts[1].id);
    expect(usage).not.toHaveBeenCalled();
  });
  it("pauses when every eligible account is low and rechecks after reset", async () => {
    const resetAt = new Date(now + 60_000).toISOString();
    usage.mockImplementation(async token => ({ quotas: { [model]: { remainingPercentage: remaining[token], resetAt } } }));
    remaining.a = 0; remaining.b = 5;
    expect((await select()).allRateLimited).toBe(true);
    await settle(); usage.mockClear();
    remaining.b = 20; now += 31_000;
    expect((await select()).allRateLimited).toBe(true);
    expect(usage).not.toHaveBeenCalled();
    now += 30_000;
    expect((await select()).connectionId).toBe(accounts[1].id);
  });
  it("rechecks after reconnect and rejects a pending observation from the old login", async () => {
    await select();
    await settle();
    const old = await getQuotaReading(accounts[0].id, model);
    await updateProviderConnection(accounts[0].id, { antigravityQuotaRevision: "new-login" });
    expect(await getQuotaReading(accounts[0].id, model)).toBeNull();
    expect(await saveQuotaReading(accounts[0].id, old)).toBe(false);
    remaining.a = null;
    expect((await select()).allRateLimited).toBe(true);
    expect((await getQuotaSession()).id).toBe(accounts[0].id);
    remaining.a = 50;
    now += 31_000;
    expect((await select()).connectionId).toBe(accounts[0].id);
    expect((await getQuotaReading(accounts[0].id, model)).revision).toBe("new-login");
  });
  it("maps the Carbon alias to Medium and rejects unrelated tiers and families", () => {
    const q = p => ({ remainingPercentage: p });
    expect(modelReading({ "gemini-4-carbon-high": q(100), "gemini-4-carbon-medium": q(5.1) }, "gemini-4-carbon").remainingPercentage).toBe(5.1);
    expect(modelReading({ [high]: q(95) }, model)).toBeNull();
    expect(modelReading({ gemini_weekly: q(4) }, model, true).remainingPercentage).toBe(4);
    expect(modelReading({ claude_gpt_weekly: q(4) }, model, true)).toBeNull();
  });
});
