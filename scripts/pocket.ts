/** Owner commands for the gateway on this Mac. Run `npm run pocket` for help. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, loadConfig, loadTls, saveConfig, slug } from "../apps/gateway/src/config.ts";
import { Store } from "../apps/gateway/src/store.ts";

const [command, ...args] = process.argv.slice(2);
mkdirSync(HOME, { recursive: true, mode: 0o700 });
const store = () => new Store(join(HOME, "gateway.sqlite"));
const project = (folder: string) => { const path = realpathSync(folder); return { id: slug(basename(path)), name: basename(path), path }; };

const LABEL = "com.agentpocket.gateway", DOMAIN = `gui/${process.getuid!()}`;
const PLIST = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
const stopService = () => {
  spawnSync("/bin/launchctl", ["bootout", `${DOMAIN}/${LABEL}`]);
  // bootout returns before the old process has gone.
  for (let i = 0; i < 50 && spawnSync("/bin/launchctl", ["print", `${DOMAIN}/${LABEL}`]).status === 0; i++) spawnSync("/bin/sleep", ["0.1"]);
};

switch (command) {
  case "init": {
    const lan = args.includes("--lan");
    const folders = args.filter((a) => a !== "--lan");
    if (existsSync(join(HOME, "config.json"))) throw new Error(`${HOME}/config.json exists; edit it instead`);
    // The Bonjour name, which can differ from the Unix host name.
    const host = `${execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8" }).trim()}.local`;
    saveConfig({ host, listen: lan ? "0.0.0.0" : "127.0.0.1", projects: (folders.length ? folders : ["."]).map(project) });
    console.log(`Wrote ${HOME}/config.json. Restart the gateway to apply it.`);
    break;
  }
  case "add-project": {
    const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
    const added = args.map(project);
    config.projects = [...config.projects.filter((p: { id: string }) => !added.some((a) => a.id === p.id)), ...added];
    saveConfig(config);
    console.log("Saved. Restart the gateway to apply it.");
    break;
  }
  case "add-root": {
    const config = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
    config.roots = [...new Set([...(config.roots ?? []), ...args.map((a) => realpathSync(a))])];
    saveConfig(config);
    console.log(`Saved. After a restart the pocket can work in: ${loadConfig().projects.map((p) => p.name).join(", ")}`);
    break;
  }
  case "auto": {
    if (args[0] !== "on" && args[0] !== "off") throw new Error("Use: auto on | auto off");
    saveConfig({ ...JSON.parse(readFileSync(join(HOME, "config.json"), "utf8")), auto: args[0] === "on" });
    console.log(`Auto mode ${args[0]}. Restart the gateway to apply it.`);
    break;
  }
  case "bundle": {
    // Everything the device needs besides Wi-Fi. Contains a pairing code, so it is piped to the device tool, not shown.
    const { host, port } = loadConfig();
    // A first address to try when the network blocks mDNS; the device then remembers the last one that worked.
    const ip = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a.address))?.address ?? "";
    if (process.stdout.isTTY) throw new Error("Use: uv run firmware/scripts/device.py provision");
    console.log(JSON.stringify({ host, port, ip, ca: loadTls(host).cert, code: store().createCode() }));
    break;
  }
  case "devices":
    for (const d of store().devices()) console.log(`${d.id}  ${d.name}`);
    break;
  case "revoke":
    console.log(store().removeDevice(args[0] ?? "") ? "Revoked" : "No such device");
    break;
  case "install-service": {
    // Starts at login through zsh, because the Claude login may exist only as a variable set in the shell profile.
    const env = { PATH: [dirname(process.execPath), join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":") };
    const main = fileURLToPath(new URL("../apps/gateway/src/main.ts", import.meta.url)), log = join(HOME, "gateway.log");
    writeFileSync(log, "", { flag: "a", mode: 0o600 });
    const job = { Label: LABEL, ProgramArguments: ["/bin/zsh", "-c", 'exec "$0" "$@"', process.execPath, main], EnvironmentVariables: env, WorkingDirectory: dirname(main), RunAtLoad: true, KeepAlive: true, ThrottleInterval: 15, StandardOutPath: log, StandardErrorPath: log };
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", PLIST, "-"], { input: JSON.stringify(job) });
    stopService();
    execFileSync("/bin/launchctl", ["bootstrap", DOMAIN, PLIST]);
    console.log(`Running. Log: ${log}`);
    break;
  }
  case "restart":
    execFileSync("/bin/launchctl", ["kickstart", "-k", `${DOMAIN}/${LABEL}`]);
    break;
  case "uninstall-service":
    stopService();
    rmSync(PLIST, { force: true });
    console.log("Stopped and removed");
    break;
  default:
    console.log("npm run pocket -- init [--lan] <project folder>...\n                  add-project <folder>...\n                  add-root <folder of repositories>...\n                  auto on | off\n                  devices\n                  revoke <device id>\n                  install-service | restart | uninstall-service");
}
