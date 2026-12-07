import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env.production.local");
const buildIndex = path.join(root, "excalidraw-app", "build", "index.html");

if (!existsSync(envFile)) {
  throw new Error(
    "Create .env.production.local from selfhosted.config.example before starting.",
  );
}
process.loadEnvFile(envFile);

const caddy =
  process.env.CADDY_BIN ||
  path.join(
    root,
    "tools",
    "caddy",
    process.platform === "win32" ? "caddy.exe" : "caddy",
  );

if (!existsSync(buildIndex)) {
  throw new Error(
    "Build the application first with npx --yes pnpm@11.28.12 build:app:docker.",
  );
}
if (!existsSync(caddy)) {
  throw new Error(
    "Caddy was not found. Set CADDY_BIN or place it in tools/caddy.",
  );
}

process.env.NODE_ENV = "production";
process.env.DND_API_HOST ||= "127.0.0.1";
process.env.DND_API_PORT ||= "3001";

const storageRoot = path.join(root, "tools", "caddy", "storage");
const appData = path.join(root, "tools", "caddy", "appdata");
mkdirSync(storageRoot, { recursive: true });
mkdirSync(appData, { recursive: true });

const server = spawn(
  process.execPath,
  [path.join(root, "server", "index.mjs")],
  {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  },
);
const proxy = spawn(
  caddy,
  ["run", "--config", path.join(root, "Caddyfile"), "--adapter", "caddyfile"],
  {
    cwd: root,
    env: {
      ...process.env,
      CADDY_STORAGE_ROOT: storageRoot,
      APPDATA: process.platform === "win32" ? appData : process.env.APPDATA,
      HOME: appData,
    },
    stdio: "inherit",
  },
);
const children = [server, proxy];

let stopping = false;
const stop = (code = 0) => {
  if (stopping) {
    return;
  }
  stopping = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
  setTimeout(() => process.exit(code), 150).unref();
};

for (const child of children) {
  child.on("error", (error) => {
    console.error(error);
    stop(1);
  });
  child.on("exit", (code) => {
    if (!stopping) {
      stop(code || 0);
    }
  });
}

process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
