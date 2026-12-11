import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
const require = createRequire(import.meta.url);
const { findManagedHosts, removeManagedHosts, windowsHostsUpdateScript } = require("../../src/mitm/dns/hostsEntries.js");
const { TOOL_HOSTS } = require("../../src/shared/constants/mitmToolHosts.js");
const allHosts = Object.values(TOOL_HOSTS).flat();
const google = TOOL_HOSTS.antigravity[0];

function load(relative, platform, overrides = {}, extra = {}) {
  const filename = path.resolve(import.meta.dirname, "../..", relative);
  const localRequire = createRequire(filename), module = { exports: {} };
  const context = { module, exports: module.exports, __dirname: path.dirname(filename), __filename: filename,
    require: name => name in overrides ? overrides[name] : localRequire(name), Buffer, console,
    process: { platform, env: {}, cwd: () => "/fixture", getuid: () => 1000 }, setTimeout, clearTimeout,
    ...extra };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), context, { filename });
  return module.exports;
}

function managerFixture(platform, remove) {
  const events = []; let alive = true; const updates = vi.fn(async value => { events.push("save"); });
  const child = { execSync: vi.fn(), spawn: vi.fn(), exec: vi.fn((command, options, done) => {
    if (/taskkill|pkill/.test(command)) { events.push("kill"); alive = false; }
    done?.(null, "", "");
  }) };
  const manager = load("src/mitm/manager.js", platform, {
    child_process: child,
    fs: { existsSync: () => false, readFileSync: () => "424242", unlinkSync: vi.fn() },
    "./paths": { DATA_DIR: "/fixture", MITM_DIR: "/fixture/mitm" },
    "./logger": { log: vi.fn(), err: vi.fn() },
    "./config": { LSOF_BIN: "lsof" },
    "./cert/generate": {}, "./cert/install": {}, "./cert/rootCA": {},
    "./winElevated.js": { isAdmin: () => false },
    "./dns/dnsConfig": { TOOL_HOSTS, removeAllDNSEntries: async () => { events.push("restore"); await remove(); events.push("verified"); }, isSudoAvailable: () => false },
  }, {
    process: { platform, env: {}, cwd: () => "/fixture", kill: () => { if (!alive) throw Error("not running"); } },
    setTimeout: fn => { queueMicrotask(fn); return 1; },
  });
  manager.initDbHooks(async () => ({ dnsToolEnabled: { antigravity: true, custom: true } }), updates);
  return { manager, events, updates, child };
}

function dnsFixture(platform, outcome = "ok") {
  let content = "# keep unrelated\r\n127.0.0.1 localhost " + google + " # note\r\n127.0.0.1 cloudcode-pa.googleapis.com\r\n127.0.0.1 api.individual.githubcopilot.com\r\n";
  const initial = content, commands = [], lookup = vi.fn(async () => [{ address: outcome === "loopback" ? "127.0.0.1" : "142.250.1.1", family: 4 }]);
  const elevated = vi.fn(async script => {
    if (outcome === "cancel") throw Error("User canceled UAC prompt");
    const encoded = script.match(/FromBase64String\('([^']*)'\)/);
    if (outcome !== "no-write" && encoded) content = Buffer.from(encoded[1], "base64").toString("utf8");
  });
  const spawn = vi.fn((command, args) => {
    commands.push(args.at(-1));
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };
    queueMicrotask(() => { if (args.at(-1).includes("tee /etc/hosts")) content = removeManagedHosts(content, allHosts); child.emit("close", 0); });
    return child;
  });
  const dns = load("src/mitm/dns/dnsConfig.js", platform, {
    fs: { readFileSync: () => content, existsSync: () => true },
    child_process: { execSync: () => "sudo", exec: vi.fn(), spawn },
    dns: { promises: { lookup } }, "../logger": { log: vi.fn(), err: vi.fn() },
    "../winElevated.js": { runElevatedPowerShell: elevated },
  });
  return { dns, elevated, lookup, initial, commands, content: () => content };
}

describe("safe MITM stop", () => {
  it.each(["win32", "darwin"])("restores and verifies DNS before terminating on %s", async platform => {
    const f = managerFixture(platform, async () => {});
    expect(await f.manager.stopServer("")).toMatchObject({ running: false });
    expect(f.events).toEqual(["restore", "verified", "kill", "save"]);
    expect(f.updates.mock.calls[0][0]).toMatchObject({ mitmEnabled: false, dnsToolEnabled: { antigravity: false, copilot: false, custom: true } });
  });
  it.each(["win32", "darwin"])("keeps the listener and state on cleanup failure on %s", async platform => {
    const f = managerFixture(platform, async () => { throw Error("hosts denied"); });
    await expect(f.manager.stopServer("")).rejects.toThrow("hosts denied");
    expect(f.events).toEqual(["restore"]); expect(f.child.exec).not.toHaveBeenCalled(); expect(f.updates).not.toHaveBeenCalled();
  });
  it("coalesces concurrent stops into one cleanup/elevation", async () => {
    let finish; const gate = new Promise(resolve => { finish = resolve; });
    const f = managerFixture("win32", () => gate);
    const a = f.manager.stopServer(""), b = f.manager.stopServer(""); expect(a).toBe(b);
    finish(); await Promise.all([a, b]); expect(f.events.filter(x => x === "restore")).toHaveLength(1);
  });
  it("allows a new stop after cancellation without hiding failure", async () => {
    let fail = true; const f = managerFixture("win32", async () => { if (fail) throw Error("User canceled UAC prompt"); });
    await expect(f.manager.stopServer("")).rejects.toThrow("canceled");
    fail = false; await expect(f.manager.stopServer("")).resolves.toMatchObject({ running: false });
  });
});

describe("hosts restoration", () => {
  it("preserves aliases, comments, unrelated names, and non-loopback records", () => {
    const text = "# " + google + "\r\n127.0.0.1 localhost " + google.toUpperCase() + " # note\r\n127.0.0.1 " + google + ".example\r\n1.2.3.4 " + google + "\r\n::1 cloudcode-pa.googleapis.com keep-v6\r\n";
    expect(findManagedHosts(text, allHosts)).toEqual([google, "cloudcode-pa.googleapis.com"]);
    expect(removeManagedHosts(text, allHosts)).toBe("# " + google + "\r\n127.0.0.1 localhost # note\r\n127.0.0.1 " + google + ".example\r\n1.2.3.4 " + google + "\r\n::1 keep-v6\r\n");
  });
  it("does not change a file without managed entries", () => {
    const content = "\uFEFF# Tiếng Việt\n127.0.0.1 localhost\n";
    expect(removeManagedHosts(content, allHosts)).toBe(content);
  });
  it("batches Windows cleanup and verifies fresh resolver results", async () => {
    const f = dnsFixture("win32"); await f.dns.removeAllDNSEntries("");
    expect(f.elevated).toHaveBeenCalledTimes(1); expect(f.elevated.mock.calls[0][0]).toContain("ipconfig /flushdns");
    expect(f.lookup).toHaveBeenCalledTimes(3); expect(f.content()).toBe("# keep unrelated\r\n127.0.0.1 localhost # note\r\n");
    expect(f.dns.checkAllDNSStatus().antigravity).toBe(false);
  });
  it.each(["cancel", "no-write", "loopback"])("rejects incomplete restoration (%s)", async reason => {
    const f = dnsFixture("win32", reason); await expect(f.dns.removeAllDNSEntries("")).rejects.toThrow();
    if (reason === "cancel") expect(f.content()).toBe(f.initial);
  });
  it("does not bypass verification when retrying after hosts were already removed", async () => {
    const f = dnsFixture("win32", "loopback");
    await expect(f.dns.removeAllDNSEntries("", [google])).rejects.toThrow("loopback");
    await expect(f.dns.removeAllDNSEntries("", [google])).rejects.toThrow("loopback");
  });
  it("verifies saved native hosts on repeated stops without unnecessary elevation", async () => {
    const f = dnsFixture("win32"); await f.dns.removeAllDNSEntries("", [google]);
    f.elevated.mockClear(); f.lookup.mockClear();
    await f.dns.removeAllDNSEntries("", [google]);
    expect(f.elevated).not.toHaveBeenCalled(); expect(f.lookup).toHaveBeenCalledTimes(1);
  });
  it("propagates DNS resolution failure", async () => {
    const f = dnsFixture("win32"); f.lookup.mockRejectedValue(Error("DNS unavailable"));
    await expect(f.dns.removeAllDNSEntries("")).rejects.toThrow("Cannot confirm native DNS");
  });
  it("uses macOS DNS flushing and preserves unrelated hosts", async () => {
    const f = dnsFixture("darwin"); await f.dns.removeAllDNSEntries("fixture-only");
    expect(f.commands.some(c => c.includes("dscacheutil -flushcache"))).toBe(true);
    expect(f.lookup).toHaveBeenCalledTimes(3); expect(f.content()).toContain("127.0.0.1 localhost");
  });
});

describe("PowerShell invocation", () => {
  it.each([true, false])("uses encoded argv without CMD (admin=%s)", async admin => {
    const execFile = vi.fn((file, args, options, done) => done(null, "ok", ""));
    const api = load("src/mitm/winElevated.js", "win32", { child_process: { execFile, execSync: () => { if (!admin) throw Error("not admin"); } } });
    await api.runElevatedPowerShell("Write-Output 'Tiếng Việt'\nWrite-Output 2");
    const [file, args, options] = execFile.mock.calls[0];
    expect(file).toContain("powershell.exe"); expect(args).not.toContain("-Command"); expect(args).toContain("-EncodedCommand"); expect(options.windowsHide).toBe(true);
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    expect(script).toContain(admin ? "Tiếng Việt" : "-Verb RunAs"); expect(script).toContain("$ErrorActionPreference = 'Stop'");
  });
  it.runIf(process.platform === "win32")("executes the real encoded write with quotes/unicode and refuses concurrent edits", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "9router-hosts-safe-"));
    const file = path.join(temp, "hosts ' Tiếng Việt"), original = "# Tiếng Việt\r\n127.0.0.1 " + google + "\r\n127.0.0.1 localhost\r\n";
    const next = removeManagedHosts(original, allHosts); fs.writeFileSync(file, original);
    const run = script => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: "pipe" });
    try {
      run(windowsHostsUpdateScript(file, original, next)); expect(fs.readFileSync(file, "utf8")).toBe(next);
      fs.writeFileSync(file, "another edit"); expect(() => run(windowsHostsUpdateScript(file, original, next))).toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe("another edit");
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
});
