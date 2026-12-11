const { execFile, execSync } = require("child_process");
const path = require("path");
const IS_WIN = process.platform === "win32";

function isAdmin() {
  if (IS_WIN) {
    try {
      execSync("net session >nul 2>&1", { windowsHide: true, stdio: "ignore" });
      return true;
    } catch { return false; }
  }
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function quotePs(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runElevatedPowerShell(script) {
  if (!IS_WIN) return Promise.reject(new Error("Windows-only"));
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encode = value => Buffer.from(value, "utf16le").toString("base64");
  const encoded = encode("$ErrorActionPreference = 'Stop'\n" + script);
  const wrapper = `
    $ErrorActionPreference = 'Stop'
    $mitmChild = Start-Process -FilePath ${quotePs(powershell)} -ArgumentList @(
      '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
      '-WindowStyle','Hidden','-EncodedCommand','${encoded}'
    ) -Verb RunAs -Wait -PassThru -WindowStyle Hidden
    if ($mitmChild.ExitCode -ne 0) { throw "Elevated command exited with code $($mitmChild.ExitCode)" }
  `;
  // No CMD shell or -Command quoting: both scripts travel as a single encoded argument.
  const command = isAdmin() ? encoded : encode(wrapper);
  return new Promise((resolve, reject) => {
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", command],
      { windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const message = stderr || error.message;
        reject(new Error(/cancelled|canceled|1223/i.test(message) ? "User canceled UAC prompt" : message));
      });
  });
}
module.exports = { isAdmin, runElevatedPowerShell, quotePs };
