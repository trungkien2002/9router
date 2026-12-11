const crypto = require("crypto");
const normalize = value => String(value).toLowerCase().replace(/\.$/, "");
const isManagedAddress = ip => ip === "127.0.0.1" || ip === "::1";

function parseLine(line) {
  const match = line.match(/^(\s*)([^\s#]+)([ \t]+)([^#]*)(#.*)?$/);
  if (!match || !isManagedAddress(match[2])) return null;
  return { indent: match[1], ip: match[2], gap: match[3], names: match[4].trim().split(/\s+/), comment: match[5] || "" };
}

function findManagedHosts(content, hosts) {
  const wanted = new Set(hosts.map(normalize));
  const found = new Set();
  for (const line of content.split(/\r?\n/)) {
    const entry = parseLine(line);
    if (entry) for (const name of entry.names) if (wanted.has(normalize(name))) found.add(normalize(name));
  }
  return [...found];
}

function removeManagedHosts(content, hosts) {
  const wanted = new Set(hosts.map(normalize));
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const output = content.split(/\r?\n/).flatMap(line => {
    const entry = parseLine(line);
    if (!entry) return [line];
    const kept = entry.names.filter(name => !wanted.has(normalize(name)));
    if (kept.length === entry.names.length) return [line];
    if (!kept.length) return entry.comment ? [entry.indent + entry.comment] : [];
    return [entry.indent + entry.ip + entry.gap + kept.join(" ") + (entry.comment ? " " + entry.comment : "")];
  }).join(eol);
  return content.startsWith("\uFEFF") && !output.startsWith("\uFEFF") ? "\uFEFF" + output : output;
}

function windowsHostsUpdateScript(file, original, next) {
  const target = "'" + file.replace(/'/g, "''") + "'";
  const hash = crypto.createHash("sha256").update(original, "utf8").digest("hex");
  const bytes = Buffer.from(next, "utf8").toString("base64");
  return `
    $ErrorActionPreference = 'Stop'
    $hostsBytes9r = [IO.File]::ReadAllBytes(${target})
    $sha9r = [Security.Cryptography.SHA256]::Create()
    try { $hash9r = ([BitConverter]::ToString($sha9r.ComputeHash($hostsBytes9r))).Replace('-','').ToLowerInvariant() } finally { $sha9r.Dispose() }
    if ($hash9r -ne '${hash}') { throw 'Hosts changed during cleanup; retry without overwriting other changes.' }
    $desiredBytes9r = [Convert]::FromBase64String('${bytes}')
    try { [IO.File]::WriteAllBytes(${target}, $desiredBytes9r) }
    catch { [IO.File]::WriteAllBytes(${target}, $hostsBytes9r); throw }
  `;
}
module.exports = { findManagedHosts, removeManagedHosts, windowsHostsUpdateScript };
