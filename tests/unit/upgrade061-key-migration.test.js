import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, afterAll, expect, it, vi } from "vitest";

let temp, adapter, keys;
beforeAll(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "9router-upgrade061-"));
  vi.stubEnv("DATA_DIR", temp);
  fs.mkdirSync(path.join(temp, "db"));
  const old = new DatabaseSync(path.join(temp, "db/data.sqlite"));
  old.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _meta VALUES ('schemaVersion','1'),('backupSchemaVersion','2');
    CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT,
      isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL, accessRestricted INTEGER DEFAULT 0, accessAllow TEXT);
    INSERT INTO apiKeys VALUES ('fixture','test-key-only','Existing','test-machine',1,'2026-12-01T00:00:00Z',0,NULL);`);
  old.close();
  vi.resetModules();
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
  keys = await import("@/lib/db/repos/apiKeysRepo.js");
});
afterAll(() => {
  adapter?.close();
  vi.unstubAllEnvs();
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});
it("migrates an existing v128 key without changing activation, access, limits or expiry", async () => {
  const columns = adapter.all("PRAGMA table_info(apiKeys)").map(c => c.name);
  for (const name of ["note", "limitType", "limitValue", "limitReset", "expiresAt"]) expect(columns).toContain(name);
  expect(await keys.getApiKeyById("fixture")).toMatchObject({ key: "test-key-only", isActive: true,
    access: { restricted: false, allow: [] }, limit: null, expiresAt: null });
  expect(await keys.validateApiKey("test-key-only")).toBe(true);
  expect(adapter.get("SELECT value FROM _meta WHERE key='backupSchemaVersion'").value).toBe("3");
  expect(fs.readdirSync(path.join(temp,"db","backups")).some(name => name.includes("schema-2-to-3"))).toBe(true);
});
it("persists new key limits and honors expiry after migration", async () => {
  await keys.updateApiKey("fixture", { limit: { type: "tokens", value: 1000, reset: "daily" }, expiresAt: "2020-01-01T00:00:00Z" });
  expect((await keys.getApiKeyById("fixture")).limit).toEqual({ type: "tokens", value: 1000, reset: "daily" });
  expect(await keys.validateApiKey("test-key-only")).toBe(false);
});
