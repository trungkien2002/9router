import { getAdapter } from "../driver.js";

const scope = "antigravityQuotaSticky";

function read(db, key) {
  const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?", [scope, key]);
  return row ? JSON.parse(row.value) : null;
}

function write(db, key, value) {
  db.run("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    [scope, key, JSON.stringify(value)]);
}

export async function getQuotaSession() {
  return read(await getAdapter(), "session") || {};
}

function quotaRevision(db, id) {
  const row = db.get("SELECT data FROM providerConnections WHERE id = ?", [id]);
  return row ? JSON.parse(row.data || "{}").antigravityQuotaRevision || null : null;
}

function readingFor(db, id, model) {
  const reading = (read(db, "account:" + id) || []).find(entry => entry.model === model);
  return reading && (reading.revision || null) === quotaRevision(db, id) ? reading : null;
}

export async function getQuotaReading(id, model) {
  return readingFor(await getAdapter(), id, model);
}

export async function saveQuotaReading(id, value) {
  const db = await getAdapter();
  return db.transaction(() => {
    if ((value.revision || null) !== quotaRevision(db, id)) return false;
    const key = "account:" + id;
    // A background refresh of another tier must not invalidate a decision in flight.
    const history = read(db, key) || [];
    const prior = history.find(entry => entry.model === value.model);
    if (prior && prior.revision === value.revision && prior.checkedAt > value.checkedAt) return false;
    write(db, key, [value, ...history.filter(entry => entry.model !== value.model)].slice(0, 64));
    return true;
  });
}

// Recheck manual permission and the previous owner while committing the handoff.
export async function commitQuotaSelection(previous, next, model, admitting) {
  const db = await getAdapter();
  return db.transaction(() => {
    const current = read(db, "session") || {};
    const settings = JSON.parse(db.get("SELECT data FROM settings WHERE id=1")?.data || "{}");
    if (settings.providerStrategies?.antigravity?.fallbackStrategy !== "quota-sticky") return false;
    if (current.id !== previous) return false;
    if (next && !db.get("SELECT id FROM providerConnections WHERE id=? AND provider='antigravity' AND authType='oauth' AND isActive=1", [next])) return false;
    if (admitting && next) {
      const reading = readingFor(db, next, model);
      if (reading?.model !== model || !(reading.percent > 5)) return false;
    }
    if (current.id !== next || current.model !== model) write(db, "session", { id: next, model });
    return true;
  });
}
