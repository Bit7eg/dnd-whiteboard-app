import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import sharp from "../server/node_modules/sharp/dist/index.mjs";
import { io } from "../excalidraw-app/node_modules/socket.io-client/build/esm/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const apiOrigin = "http://127.0.0.1:3181";
const appOrigin = "http://127.0.0.1:3180";
const dataFile = path.join(artifacts, "e2e-rooms.json");
rmSync(dataFile, { force: true });

const children = [];
const launchProcess = (command, args, options) => {
  const child = spawn(command, args, { stdio: "pipe", ...options });
  child.stdout.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  children.push(child);
  return child;
};

const stopChildren = () => {
  for (const child of children) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
};
process.on("SIGINT", () => {
  stopChildren();
  process.exit(130);
});

const waitHttp = async (url, timeout = 60_000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // The process is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
};

const eventually = async (check, message, timeout = 20_000) => {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ""}`);
};

const login = async (page, role) => {
  await page.goto(appOrigin, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Название доски").fill("demo");
  await page
    .getByLabel("Логин", { exact: true })
    .fill(role === "gm" ? "Gamemaster" : "player");
  await page
    .getByLabel("Пароль", { exact: true })
    .fill(role === "gm" ? "gm-key" : "player-key");
  await page.getByRole("button", { name: "Войти за стол" }).click();
  try {
    await page
      .getByTestId("token-character-a")
      .waitFor({ state: "visible", timeout: 45_000 });
  } catch (error) {
    console.error(
      `Login ${role} failed: ${await page.locator("body").innerText()}`,
    );
    console.error(`Browser errors for ${role}: ${runtimeErrors.join("\n")}`);
    console.error(`Current URL for ${role}: ${page.url()}`);
    await page.screenshot({
      path: path.join(artifacts, `login-${role}-failure.png`),
      fullPage: true,
    });
    throw error;
  }
  await eventually(
    () => page.locator(".dnd-toolbar__connection.is-online").count(),
    `${role} did not connect`,
    30_000,
  );
  await eventually(
    () =>
      page.evaluate(() =>
        Boolean(
          window.collab?.portal?.socketInitialized &&
            !window.collab.excalidrawAPI.getAppState().isLoading,
        ),
      ),
    `${role} scene did not initialize`,
    30_000,
  );
};

const browserProcessId = async (browser) => {
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    return processInfo.find((process) => process.type === "browser")?.id;
  } finally {
    await session.detach();
  }
};

const dragToken = async (page, characterId, dx, dy) => {
  const token = page.getByTestId(`token-${characterId}`);
  const box = await token.boundingBox();
  assert(box, `Token ${characterId} has no box`);
  const x = box.x + box.width / 2;
  const y = box.y + 30;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
};

const hpText = (page) => page.getByTestId("hp-character-a").textContent();
const chatCount = (page) => page.locator("[data-roll-id]").count();

launchProcess(process.execPath, [path.join(root, "server", "index.mjs")], {
  cwd: root,
  env: {
    ...process.env,
    DND_API_HOST: "127.0.0.1",
    DND_API_PORT: "3181",
    DND_DATA_FILE: dataFile,
  },
});
launchProcess(
  process.execPath,
  [
    path.join(root, "node_modules", "vite", "bin", "vite.js"),
    "--host",
    "127.0.0.1",
    "--port",
    "3180",
    "--strictPort",
  ],
  {
    cwd: path.join(root, "excalidraw-app"),
    env: {
      ...process.env,
      BROWSER: "none",
      VITE_APP_DND_SERVER_URL: apiOrigin,
      VITE_APP_ENABLE_ESLINT: "false",
    },
  },
);

let gmBrowser;
let playerBrowser;
let directSocket;
const runtimeErrors = [];
let negativeNetworkPhase = false;
const watchErrors = (page, name) => {
  page.on("pageerror", (error) =>
    runtimeErrors.push(`${name}: ${error.message}`),
  );
  page.on("console", (message) => {
    if (message.type() !== "error") {
      return;
    }
    const text = message.text();
    const expectedSessionProbe =
      message.location().url.endsWith("/api/dnd/auth/session") &&
      text.includes("401 (Unauthorized)");
    const expectedNegativeResult =
      expectedSessionProbe ||
      (negativeNetworkPhase &&
        (text.includes("403 (Forbidden)") ||
          text.includes("ERR_INTERNET_DISCONNECTED") ||
          (text.includes("Failed to load font") &&
            text.includes("NetworkError"))));
    if (!expectedNegativeResult) {
      runtimeErrors.push(`${name}: ${text}`);
    }
  });
};

try {
  await waitHttp(`${apiOrigin}/api/health`);
  await waitHttp(appOrigin);
  gmBrowser = await chromium.launch({ headless: true });
  playerBrowser = await chromium.launch({ headless: true });
  const [gmContext, playerContext] = await Promise.all([
    gmBrowser.newContext({ viewport: { width: 1440, height: 960 } }),
    playerBrowser.newContext({ viewport: { width: 1440, height: 960 } }),
  ]);
  const [gm, player] = await Promise.all([
    gmContext.newPage(),
    playerContext.newPage(),
  ]);
  watchErrors(gm, "GM");
  watchErrors(player, "Player");

  await Promise.all([login(gm, "gm"), login(player, "player")]);
  await gm.getByTestId("main-menu-trigger").click();
  assert.equal(await gm.getByText("Excalidraw+", { exact: true }).count(), 0);
  assert.equal(
    await gm
      .locator('a[href*="app.excalidraw.com"], a[href*="excalidraw.com/plus"]')
      .count(),
    0,
  );
  await gm.screenshot({
    path: path.join(artifacts, "menu-without-plus.png"),
    fullPage: true,
  });
  await gm.keyboard.press("Escape");
  console.log("PASS Excalidraw+ links are hidden");
  const [gmPid, playerPid] = await Promise.all([
    browserProcessId(gmBrowser),
    browserProcessId(playerBrowser),
  ]);
  assert(
    gmPid && playerPid && gmPid !== playerPid,
    "Browsers must be separate processes",
  );
  await gm.evaluate(() => localStorage.setItem("isolation-check", "gm"));
  await player.evaluate(() =>
    localStorage.setItem("isolation-check", "player"),
  );
  assert.equal(
    await gm.evaluate(() => localStorage.getItem("isolation-check")),
    "gm",
  );
  assert.equal(
    await player.evaluate(() => localStorage.getItem("isolation-check")),
    "player",
  );
  console.log("PASS isolated GM and player browser processes");

  await gm.screenshot({
    path: path.join(artifacts, "gm-board.png"),
    fullPage: true,
  });
  await player.screenshot({
    path: path.join(artifacts, "player-board.png"),
    fullPage: true,
  });

  await gm.getByTestId("toolbar-rectangle").click();
  const canvas = await gm.locator("canvas").first().boundingBox();
  assert(canvas, "Canvas is missing");
  await gm.mouse.move(canvas.x + 480, canvas.y + 330);
  await gm.mouse.down();
  await gm.mouse.move(canvas.x + 610, canvas.y + 420, { steps: 10 });
  await gm.mouse.up();
  const sceneCount = await gm.evaluate(
    () => window.collab.excalidrawAPI.getSceneElements().length,
  );
  assert(sceneCount > 0, "GM drawing did not create an element");
  await eventually(
    () =>
      player.evaluate(
        (count) =>
          window.collab.excalidrawAPI.getSceneElements().length >= count,
        sceneCount,
      ),
    "Player did not receive the drawing",
  );
  console.log("PASS encrypted scene drawing and relay");

  const otherBefore = Number(
    await gm.getByTestId("token-character-other").getAttribute("data-x"),
  );
  await dragToken(gm, "character-other", 90, 30);
  await eventually(
    async () =>
      Number(
        await player
          .getByTestId("token-character-other")
          .getAttribute("data-x"),
      ) !== otherBefore,
    "GM token movement was not replicated",
  );

  const ownBefore = Number(
    await player.getByTestId("token-character-a").getAttribute("data-x"),
  );
  await dragToken(player, "character-a", 110, 45);
  await eventually(
    async () =>
      Number(
        await gm.getByTestId("token-character-a").getAttribute("data-x"),
      ) !== ownBefore,
    "Player token movement was not replicated",
  );
  const tokenCount = await gm.locator(".dnd-token").count();
  await gm.getByRole("button", { name: "+ Персонаж" }).click();
  await eventually(
    async () => (await gm.locator(".dnd-token").count()) === tokenCount + 1,
    "GM could not add a token",
  );
  const charactersDialog = gm.getByRole("dialog", {
    name: "Персонажи мастера",
  });
  await charactersDialog.getByLabel("Имя персонажа").fill("Смотритель");
  await charactersDialog
    .getByLabel("Ссылка на лист Long Story Short (необязательно)")
    .fill("/mock-sheet/master-warden");
  const tokenImage = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "#527568" },
  })
    .png()
    .toBuffer();
  await charactersDialog.getByLabel("Изображение токена").setInputFiles({
    name: "warden.png",
    mimeType: "image/png",
    buffer: tokenImage,
  });
  await charactersDialog
    .getByRole("button", { name: "Сохранить изменения" })
    .click();
  await charactersDialog
    .getByRole("button", { name: "Сохранить изменения" })
    .waitFor({
      state: "detached",
    });
  await gm.getByTestId("token-master-warden").waitFor();
  assert.match(
    await gm.getByTestId("token-master-warden").innerText(),
    /Смотритель/,
  );
  assert.equal(
    await gm.getByTestId("token-master-warden").locator("img").count(),
    1,
  );
  await gm.screenshot({
    path: path.join(artifacts, "characters-panel.png"),
    fullPage: true,
  });
  await charactersDialog
    .getByRole("button", { name: "Закрыть управление персонажами" })
    .click();
  await gm.getByTestId("token-master-warden").dblclick();
  await gm.locator(".dnd-sheet.is-visible").waitFor();
  await gm.getByRole("button", { name: "Закрыть лист" }).click();
  await gm.getByRole("button", { name: "Токены", exact: true }).click();
  gm.once("dialog", (dialog) => dialog.accept());
  await charactersDialog
    .getByTestId("character-master-warden")
    .getByRole("button", { name: "Удалить" })
    .click();
  await gm.getByTestId("token-master-warden").waitFor({ state: "detached" });
  await charactersDialog
    .getByRole("button", { name: "Закрыть управление персонажами" })
    .click();
  console.log("PASS editable and removable GM tokens, plus token movement");

  assert.deepEqual(
    runtimeErrors,
    [],
    `Unexpected errors in the normal scenario:\n${runtimeErrors.join("\n")}`,
  );
  negativeNetworkPhase = true;
  const forbiddenSheet = await player.evaluate(async () => {
    const response = await fetch("/api/dnd/boards/demo/sheet/character-other");
    return response.status;
  });
  assert.equal(forbiddenSheet, 403);
  const playerCookie = (await playerContext.cookies(apiOrigin))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  directSocket = io(apiOrigin, {
    extraHeaders: { cookie: playerCookie, origin: apiOrigin },
    transports: ["websocket"],
  });
  await eventually(
    () => directSocket.connected,
    "Direct player socket did not connect",
  );
  directSocket.emit("join-room", "demo");
  const forbiddenMove = await directSocket.emitWithAck("dnd:token:move", {
    characterId: "character-other",
    x: 999,
    y: 999,
  });
  assert.equal(forbiddenMove.ok, false);
  assert.equal(forbiddenMove.status, 403);
  const forbiddenOpen = await directSocket.emitWithAck("dnd:sheet:open", {
    characterId: "character-other",
  });
  assert.equal(forbiddenOpen.status, 403);
  console.log("PASS server-side ownership checks for sheet and movement");

  await player.getByTestId("token-character-a").dblclick();
  await player.locator(".dnd-sheet.is-visible").waitFor({ state: "visible" });
  const sheet = player.frameLocator(".dnd-sheet.is-visible iframe");
  const hpColor = (page, characterId) =>
    page
      .getByTestId(`token-${characterId}`)
      .evaluate((element) => element.style.getPropertyValue("--hp-color"));
  assert.match(await hpColor(gm, "character-other"), /145\)$/);
  await sheet.getByLabel("Текущие HP").fill("16");
  await sheet.getByRole("button", { name: "Сохранить в листе" }).click();
  await eventually(
    async () =>
      (await gm
        .getByTestId("token-character-a")
        .getAttribute("data-hp-percent")) === "50",
    "Half HP did not reach the GM",
  );
  assert.match(await hpColor(gm, "character-a"), /95\)$/);
  await gm.screenshot({
    path: path.join(artifacts, "hp-half.png"),
    fullPage: true,
  });
  await sheet.getByLabel("Текущие HP").fill("2");
  await sheet.getByRole("button", { name: "Сохранить в листе" }).click();
  await eventually(
    async () => (await hpText(gm)) === "2 / 32",
    "Low HP did not reach the GM",
  );
  assert.match(await hpColor(gm, "character-a"), /33\.75\)$/);
  await gm.screenshot({
    path: path.join(artifacts, "hp-low.png"),
    fullPage: true,
  });
  console.log("PASS green, yellow and red HP color interpolation");

  await sheet.getByLabel("Текущие HP").fill("21");
  await sheet.getByLabel("Временные HP").fill("3");
  await sheet.getByRole("button", { name: "Сохранить в листе" }).click();
  await eventually(
    async () => (await hpText(gm)) === "21 / 32 +3",
    "GM did not receive HP",
  );
  assert.equal(await hpText(player), "21 / 32 +3");
  await player.screenshot({
    path: path.join(artifacts, "player-sheet.png"),
    fullPage: true,
  });
  console.log("PASS double-click editable sheet and HP replication");

  await sheet.getByRole("button", { name: "Бросить 1к20 + 5" }).click();
  await eventually(
    async () => (await chatCount(gm)) === 1,
    "GM did not receive the roll",
  );
  await eventually(
    async () => (await chatCount(player)) === 1,
    "Player did not receive the roll",
  );
  await sheet
    .getByRole("button", { name: "Повторить последний бросок" })
    .click();
  await player.waitForTimeout(800);
  assert.equal(await chatCount(gm), 1);
  assert.equal(await chatCount(player), 1);
  console.log("PASS roll chat and duplicate suppression");

  await Promise.all([gm.reload(), player.reload()]);
  await Promise.all([
    gm
      .getByTestId("token-character-a")
      .waitFor({ state: "visible", timeout: 45_000 }),
    player
      .getByTestId("token-character-a")
      .waitFor({ state: "visible", timeout: 45_000 }),
  ]);
  assert.equal(await hpText(gm), "21 / 32 +3");
  assert.equal(await chatCount(gm), 1);
  assert.equal(await chatCount(player), 1);
  for (const [name, page] of [
    ["GM", gm],
    ["player", player],
  ]) {
    await eventually(
      () =>
        page.evaluate(
          (count) =>
            window.collab.excalidrawAPI.getSceneElements().length >= count,
          sceneCount,
        ),
      `${name} persisted scene was not restored after reload`,
      30_000,
    );
    await eventually(
      () =>
        page.evaluate(
          () => !window.collab.excalidrawAPI.getAppState().isLoading,
        ),
      `${name} stayed in loading state after reload`,
      30_000,
    );
  }
  console.log("PASS scene, HP and chat persistence after reload");

  await player.getByTestId("token-character-a").dblclick();
  await player.locator(".dnd-sheet.is-visible").waitFor({ state: "visible" });
  const restoredSheet = player.frameLocator(".dnd-sheet.is-visible iframe");
  await player.waitForTimeout(500);
  await playerContext.setOffline(true);
  await player.waitForTimeout(500);
  await restoredSheet.getByRole("button", { name: "Получить 3 урона" }).click();
  await restoredSheet.getByRole("button", { name: "Бросить 1к20 + 5" }).click();
  const outboxCount = () =>
    player.evaluate(() => {
      const value = JSON.parse(
        localStorage.getItem("dnd-outbox:demo:character-a") || "[]",
      );
      return value.length;
    });
  await eventually(
    async () => (await outboxCount()) === 2,
    "Offline HP and roll were not persisted",
  );
  assert.equal(await outboxCount(), 2);
  assert.equal(await chatCount(gm), 1);
  await playerContext.setOffline(false);
  await eventually(
    async () => (await hpText(gm)) === "18 / 32 +3",
    "Offline HP was not delivered",
    30_000,
  );
  await eventually(
    async () => (await chatCount(gm)) === 2,
    "Offline roll was not delivered",
    30_000,
  );
  await eventually(
    async () => (await chatCount(player)) === 2,
    "Offline roll was not echoed to player",
  );
  const emptyOutbox = await player.evaluate(() =>
    localStorage.getItem("dnd-outbox:demo:character-a"),
  );
  assert.equal(emptyOutbox, null);
  negativeNetworkPhase = false;
  console.log("PASS persistent offline outbox for HP and roll");

  await gm.screenshot({
    path: path.join(artifacts, "gm-final.png"),
    fullPage: true,
  });
  await player.screenshot({
    path: path.join(artifacts, "player-final.png"),
    fullPage: true,
  });
  await Promise.allSettled([gmContext.close(), playerContext.close()]);

  assert.deepEqual(
    runtimeErrors,
    [],
    `Browser console errors:\n${runtimeErrors.join("\n")}`,
  );
  console.log("PASS zero browser runtime/console errors");
  console.log("ALL DND E2E CHECKS PASSED");
} finally {
  if (directSocket) {
    directSocket.close();
  }
  await Promise.allSettled([gmBrowser?.close(), playerBrowser?.close()]);
  stopChildren();
}
