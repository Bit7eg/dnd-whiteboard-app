import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import sharp from "../server/node_modules/sharp/dist/index.mjs";
import { io } from "../excalidraw-app/node_modules/socket.io-client/build/esm/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const apiOrigin = "http://127.0.0.1:3183";
const appOrigin = "http://127.0.0.1:3182";
const dataFile = path.join(artifacts, "access-e2e.json");
const assetDirectory = path.join(artifacts, "access-e2e-assets");
rmSync(dataFile, { force: true });
rmSync(assetDirectory, { recursive: true, force: true });

const children = [];
const sockets = [];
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
const waitHttp = async (url) => {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      if ((await fetch(url)).ok) {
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
const request = async (
  route,
  {
    method = "GET",
    body,
    cookie,
    owner,
    forwardedFor,
    origin = apiOrigin,
  } = {},
) => {
  const headers = {};
  if (method !== "GET") {
    headers.origin = origin;
    headers["content-type"] = "application/json";
    headers["x-dnd-request"] = "same-origin";
  }
  if (cookie) {
    headers.cookie = cookie;
  }
  if (owner) {
    headers.authorization = `Bearer ${owner}`;
  }
  if (forwardedFor) {
    headers["x-forwarded-for"] = forwardedFor;
  }
  const response = await fetch(`${apiOrigin}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (response.headers.get("content-type") || "").includes(
    "application/json",
  )
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());
  return { response, payload };
};
const cookieFrom = async (context) => {
  const cookies = await context.cookies(appOrigin);
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
};
const cookieValue = (cookie) =>
  decodeURIComponent(cookie.match(/(?:^|; )dnd_session=([^;]+)/)?.[1] || "");
const loginUi = async (page, boardName, login, password) => {
  await page.goto(appOrigin, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Название доски").fill(boardName);
  await page.getByLabel("Логин", { exact: true }).fill(login);
  await page.getByLabel("Пароль", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Войти за стол" }).click();
};
const loginApi = async (boardName, login, password) => {
  const { response, payload } = await request("/api/dnd/auth/login", {
    method: "POST",
    body: { boardName, login, password },
  });
  assert.equal(response.status, 200, JSON.stringify(payload));
  const setCookie = response.headers.get("set-cookie") || "";
  return {
    session: payload,
    cookie: setCookie.split(";")[0],
    setCookie,
  };
};
const connectSocket = (cookie, channel = "dnd") =>
  new Promise((resolve, reject) => {
    const socket = io(apiOrigin, {
      auth: { channel },
      extraHeaders: { cookie, origin: apiOrigin },
      transports: ["websocket"],
      reconnection: false,
    });
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("Socket connection timed out"));
    }, 10_000);
    socket.once("connect", () => {
      clearTimeout(timeout);
      sockets.push(socket);
      resolve(socket);
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timeout);
      socket.close();
      reject(error);
    });
  });
const expectSocketRejected = async (cookie) => {
  const socket = io(apiOrigin, {
    auth: { channel: "dnd" },
    extraHeaders: { cookie, origin: apiOrigin },
    transports: ["websocket"],
    reconnection: false,
  });
  const error = await new Promise((resolve) => {
    socket.once("connect", () => resolve(null));
    socket.once("connect_error", resolve);
    setTimeout(() => resolve(new Error("Socket rejection timed out")), 10_000);
  });
  socket.close();
  assert(error, "Socket with a temporary GM password must be rejected");
};

const ownerKey = "owner-key";
const firstBoardName = "Первая экспедиция";
const secondBoardName = "Вторая экспедиция";
const temporaryGmPassword = "temporary-gm-pass";
const permanentGmPassword = "permanent-gm-pass";
const initialPlayerPassword = "initial-player-pass";
const resetPlayerPassword = "reset-player-pass";
const secondTemporaryPassword = "temporary-two-pass";
const secondPermanentPassword = "permanent-two-pass";
const secondPlayerPassword = "second-player-pass";
const secrets = [
  temporaryGmPassword,
  permanentGmPassword,
  initialPlayerPassword,
  resetPlayerPassword,
  secondTemporaryPassword,
  secondPermanentPassword,
  secondPlayerPassword,
];

launchProcess(process.execPath, [path.join(root, "server", "index.mjs")], {
  cwd: root,
  env: {
    ...process.env,
    DND_API_HOST: "127.0.0.1",
    DND_API_PORT: "3183",
    DND_DATA_FILE: dataFile,
    DND_ASSET_DIR: assetDirectory,
  },
});
launchProcess(
  process.execPath,
  [
    path.join(root, "node_modules", "vite", "bin", "vite.js"),
    "--host",
    "127.0.0.1",
    "--port",
    "3182",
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

let browser;
try {
  await waitHttp(`${apiOrigin}/api/health`);
  await waitHttp(appOrigin);

  const remoteOwner = await request("/api/dnd/owner/boards", {
    owner: ownerKey,
    forwardedFor: "203.0.113.10",
  });
  assert.equal(remoteOwner.response.status, 403);
  console.log("PASS owner API rejects externally forwarded requests");

  browser = await chromium.launch({ headless: true });
  const ownerContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const ownerPage = await ownerContext.newPage();
  await ownerPage.goto(`${appOrigin}/owner`, { waitUntil: "domcontentloaded" });
  await ownerPage.getByLabel("Ключ владельца сервера").fill(ownerKey);
  await ownerPage.getByRole("button", { name: "Открыть панель" }).click();
  await ownerPage.getByRole("heading", { name: "Новая доска" }).waitFor();
  await ownerPage.getByLabel("Название доски").fill(firstBoardName);
  await ownerPage
    .getByLabel("Временный пароль Gamemaster")
    .fill(temporaryGmPassword);
  await ownerPage.getByRole("button", { name: "Создать доску" }).click();
  await ownerPage
    .getByText(`Доска «${firstBoardName}» создана.`, { exact: false })
    .waitFor();
  const ownerBoards = await request("/api/dnd/owner/boards", {
    owner: ownerKey,
  });
  const firstBoard = ownerBoards.payload.find(
    (board) => board.name === firstBoardName,
  );
  assert(firstBoard, "The UI-created board is missing from the owner API");
  assert.equal(firstBoard.mustChangePassword, true);
  console.log("PASS board creation through the local owner UI");

  const gmContext = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  const gm = await gmContext.newPage();
  await loginUi(gm, firstBoardName, "Gamemaster", temporaryGmPassword);
  await gm.getByRole("button", { name: "Установить пароль и войти" }).waitFor();
  let gmCookie = await cookieFrom(gmContext);
  const temporaryGmCookie = gmCookie;
  const temporaryState = await request(
    `/api/dnd/boards/${firstBoard.id}/state`,
    {
      cookie: gmCookie,
    },
  );
  assert.equal(temporaryState.response.status, 403);
  await expectSocketRejected(gmCookie);
  await gm.getByLabel("Временный пароль").fill(temporaryGmPassword);
  await gm.getByLabel("Новый постоянный пароль").fill(permanentGmPassword);
  await gm.getByLabel("Повторите новый пароль").fill(permanentGmPassword);
  await gm.getByRole("button", { name: "Установить пароль и войти" }).click();
  await gm.getByRole("button", { name: "Игроки", exact: true }).waitFor();
  gmCookie = await cookieFrom(gmContext);
  assert.notEqual(cookieValue(gmCookie), cookieValue(temporaryGmCookie));
  console.log("PASS mandatory temporary GM password replacement");

  const png = await sharp({
    create: { width: 320, height: 200, channels: 3, background: "#b77b39" },
  })
    .png()
    .toBuffer();
  const jpeg = await sharp({
    create: { width: 90, height: 130, channels: 3, background: "#527568" },
  })
    .jpeg()
    .toBuffer();
  const webp = await sharp({
    create: { width: 110, height: 80, channels: 3, background: "#7d5c88" },
  })
    .webp()
    .toBuffer();

  await gm.getByRole("button", { name: "Игроки", exact: true }).click();
  const playersDialog = gm.getByRole("dialog", { name: "Доска и игроки" });
  await playersDialog.getByLabel("Логин", { exact: true }).fill("alice");
  await playersDialog
    .getByLabel("Пароль", { exact: true })
    .fill(initialPlayerPassword);
  await playersDialog.getByLabel("Имя персонажа").fill("Алиса");
  await playersDialog
    .getByLabel("Ссылка на лист Long Story Short")
    .fill("/mock-sheet/hero-one");
  await playersDialog.getByLabel("Изображение токена").setInputFiles({
    name: "alice.png",
    mimeType: "image/png",
    buffer: png,
  });
  await playersDialog
    .getByRole("button", { name: "Добавить игрока", exact: true })
    .click();
  await playersDialog.getByTestId("player-alice").waitFor();
  await playersDialog.locator("img").first().waitFor();
  await eventually(
    async () =>
      (
        await request(`/api/dnd/boards/${firstBoard.id}/state`, {
          cookie: gmCookie,
        })
      ).payload.characters.length === 1,
    "The UI-created player token did not appear",
  );
  const firstState = await request(`/api/dnd/boards/${firstBoard.id}/state`, {
    cookie: gmCookie,
  });
  const firstCharacter = firstState.payload.characters[0];
  assert.equal(firstCharacter.id, "hero-one");
  assert.match(firstCharacter.avatarUrl, /^\/api\/dnd\/assets\/.+\.webp$/);
  console.log("PASS player creation and PNG token upload through the GM UI");

  for (const [login, characterId, buffer, mime, dataMime] of [
    ["jpeguser", "hero-jpeg", jpeg, "image/jpeg", "image/jpeg"],
    ["webpuser", "hero-webp", webp, "image/webp", "image/webp"],
  ]) {
    const created = await request(`/api/dnd/boards/${firstBoard.id}/players`, {
      method: "POST",
      cookie: gmCookie,
      body: {
        login,
        password: "format-check-pass",
        characterName: login,
        sheetUrl: `/mock-sheet/${characterId}`,
        avatarData: `data:${dataMime};base64,${buffer.toString("base64")}`,
      },
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.payload));
    assert.match(created.payload.avatarUrl, /\.webp$/);
    assert.equal(mime.startsWith("image/"), true);
  }
  console.log("PASS PNG, JPEG and WebP normalization to protected WebP assets");

  const anonymousAsset = await request(firstCharacter.avatarUrl);
  assert.equal(anonymousAsset.response.status, 401);
  const ownAsset = await request(firstCharacter.avatarUrl, {
    cookie: gmCookie,
  });
  assert.equal(ownAsset.response.status, 200);
  assert.match(
    ownAsset.response.headers.get("content-type") || "",
    /image\/webp/,
  );

  const playerContext = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  const player = await playerContext.newPage();
  await loginUi(player, firstBoardName, "alice", initialPlayerPassword);
  await player.getByTestId("token-hero-one").waitFor({ timeout: 45_000 });
  const oldPlayerCookie = await cookieFrom(playerContext);
  const oldPlayerSocket = await connectSocket(oldPlayerCookie);
  oldPlayerSocket.emit("join-room", firstBoard.id);
  const playerId = (
    await request(`/api/dnd/boards/${firstBoard.id}/players`, {
      cookie: gmCookie,
    })
  ).payload.find((entry) => entry.login === "alice").id;
  await playersDialog
    .getByTestId("player-alice")
    .getByRole("button", { name: "Изменить" })
    .click();
  await playersDialog
    .getByLabel("Новый пароль (если нужен сброс)")
    .fill(resetPlayerPassword);
  await playersDialog
    .getByRole("button", { name: "Сохранить изменения" })
    .click();
  await eventually(
    async () =>
      (
        await request("/api/dnd/auth/session", { cookie: oldPlayerCookie })
      ).response.status === 401,
    "The old player session was not revoked",
  );
  await eventually(
    () => !oldPlayerSocket.connected,
    "The old player socket stayed connected",
  );
  await player.reload();
  await player.getByRole("button", { name: "Войти за стол" }).waitFor();
  await loginUi(player, firstBoardName, "alice", resetPlayerPassword);
  await player.getByTestId("token-hero-one").waitFor({ timeout: 45_000 });
  let playerCookie = await cookieFrom(playerContext);
  console.log(
    "PASS player password reset revokes old HTTP and Socket.IO sessions",
  );

  const ordinaryPlayerSocket = await connectSocket(playerCookie);
  ordinaryPlayerSocket.emit("join-room", firstBoard.id);
  const ordinaryCharacters = await request(
    `/api/dnd/boards/${firstBoard.id}/characters`,
    { cookie: playerCookie },
  );
  assert.equal(ordinaryCharacters.response.status, 403);
  assert.equal(
    await player.getByRole("button", { name: "Токены", exact: true }).count(),
    0,
  );
  assert.equal(
    await player.getByRole("button", { name: "+ Персонаж" }).count(),
    0,
  );
  await eventually(
    () =>
      player.evaluate(
        () =>
          window.collab?.excalidrawAPI?.getAppState().viewModeEnabled === true,
      ),
    "Ordinary player did not enter view-only mode",
  );

  await playersDialog
    .getByTestId("player-alice")
    .getByRole("button", { name: "Изменить" })
    .click();
  await playersDialog.locator("select").selectOption("trusted");
  await playersDialog
    .getByRole("button", { name: "Сохранить изменения" })
    .click();
  await eventually(
    async () =>
      (
        await request("/api/dnd/auth/session", { cookie: playerCookie })
      ).response.status === 401,
    "Changing the player role did not revoke the old session",
  );
  await eventually(
    () => !ordinaryPlayerSocket.connected,
    "Changing the player role did not disconnect the old socket",
  );
  await player.reload();
  await player.getByRole("button", { name: "Войти за стол" }).waitFor();
  await loginUi(player, firstBoardName, "alice", resetPlayerPassword);
  await player.getByTestId("token-hero-one").waitFor({ timeout: 45_000 });
  await player.getByRole("button", { name: "Токены", exact: true }).waitFor();
  assert.equal(
    await player.getByRole("button", { name: "Игроки", exact: true }).count(),
    0,
  );
  await eventually(
    () =>
      player.evaluate(
        () =>
          window.collab?.excalidrawAPI?.getAppState().viewModeEnabled === false,
      ),
    "Trusted player stayed in view-only mode",
  );
  playerCookie = await cookieFrom(playerContext);
  const trustedSession = await request("/api/dnd/auth/session", {
    cookie: playerCookie,
  });
  assert.equal(trustedSession.payload.role, "trusted");
  assert.equal(trustedSession.payload.characterId, "hero-one");
  for (const [route, method, body] of [
    [`/api/dnd/boards/${firstBoard.id}/players`, "GET", undefined],
    [
      `/api/dnd/boards/${firstBoard.id}/players/${playerId}`,
      "PATCH",
      { role: "player" },
    ],
    [`/api/dnd/boards/${firstBoard.id}/lss`, "GET", undefined],
    [
      `/api/dnd/boards/${firstBoard.id}`,
      "PATCH",
      { name: "Захваченная доска" },
    ],
    [
      `/api/dnd/boards/${firstBoard.id}/characters/hero-one`,
      "PATCH",
      { name: "Захват" },
    ],
  ]) {
    const forbidden = await request(route, {
      method,
      body,
      cookie: playerCookie,
    });
    assert.equal(forbidden.response.status, 403, route);
  }
  const trustedSocket = await connectSocket(playerCookie);
  trustedSocket.emit("join-room", firstBoard.id);
  const addedByTrusted = await trustedSocket.emitWithAck("dnd:token:add", {
    name: "Союзник",
  });
  assert.equal(addedByTrusted.ok, true, JSON.stringify(addedByTrusted));
  const movedByTrusted = await trustedSocket.emitWithAck("dnd:token:move", {
    characterId: addedByTrusted.characterId,
    x: 612,
    y: 345,
  });
  assert.equal(movedByTrusted.ok, true);
  const openedByTrusted = await trustedSocket.emitWithAck("dnd:sheet:open", {
    characterId: "hero-one",
  });
  assert.equal(openedByTrusted.ok, true);
  const patchedByTrusted = await request(
    `/api/dnd/boards/${firstBoard.id}/characters/${addedByTrusted.characterId}`,
    {
      method: "PATCH",
      cookie: playerCookie,
      body: {
        name: "Проверенный союзник",
        sheetUrl: "/mock-sheet/trusted-npc",
      },
    },
  );
  assert.equal(patchedByTrusted.response.status, 200);
  assert.equal(patchedByTrusted.payload.id, "trusted-npc");
  const trustedSceneSocket = await connectSocket(playerCookie, "scene");
  trustedSceneSocket.emit("join-room", firstBoard.id);
  trustedSceneSocket.emit(
    "server-broadcast",
    firstBoard.id,
    Buffer.from("trusted-player-scene"),
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  );
  await eventually(
    async () =>
      Boolean(
        JSON.parse(readFileSync(dataFile, "utf8")).boards[firstBoard.id].scene,
      ),
    "Trusted player scene was not persisted",
  );
  console.log(
    "PASS trusted-player editing rights, GM-only controls and role-change revocation",
  );

  const secondCreated = await request("/api/dnd/owner/boards", {
    method: "POST",
    owner: ownerKey,
    body: { name: secondBoardName, temporaryPassword: secondTemporaryPassword },
  });
  assert.equal(secondCreated.response.status, 201);
  const secondBoard = secondCreated.payload;

  await ownerPage.setViewportSize({ width: 1280, height: 640 });
  await ownerPage.reload({ waitUntil: "domcontentloaded" });
  await ownerPage.getByLabel("Ключ владельца сервера").fill(ownerKey);
  await ownerPage.getByRole("button", { name: "Открыть панель" }).click();
  await ownerPage.getByText(secondBoardName, { exact: true }).waitFor();
  const ownerScroll = ownerPage.locator(".dnd-gate");
  const ownerScrollHeight = await ownerScroll.evaluate((element) => ({
    scroll: element.scrollHeight,
    viewport: window.innerHeight,
  }));
  assert(
    ownerScrollHeight.scroll > ownerScrollHeight.viewport,
    "The owner scroll regression check requires overflowing content",
  );
  await ownerPage.screenshot({
    path: path.join(artifacts, "owner-scroll-regression.png"),
    fullPage: true,
  });
  await ownerPage.mouse.move(640, 320);
  await ownerPage.mouse.wheel(0, 2000);
  await eventually(
    () => ownerScroll.evaluate((element) => element.scrollTop > 0),
    "The owner panel did not scroll with multiple boards",
  );
  const footnoteInViewport = await ownerPage
    .getByRole("link", { name: "Вернуться ко входу на доску" })
    .evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= window.innerHeight;
    });
  assert.equal(footnoteInViewport, true);
  await ownerPage
    .getByRole("button", { name: "Сбросить мастера" })
    .last()
    .click();
  await ownerPage.getByRole("heading", { name: "Сброс Gamemaster" }).waitFor();
  await ownerPage.getByRole("button", { name: "Отмена" }).click();
  console.log("PASS owner panel scrolling and controls with multiple boards");

  let secondGm = await loginApi(
    secondBoardName,
    "Gamemaster",
    secondTemporaryPassword,
  );
  const changedSecond = await request("/api/dnd/auth/change-password", {
    method: "POST",
    cookie: secondGm.cookie,
    body: {
      currentPassword: secondTemporaryPassword,
      newPassword: secondPermanentPassword,
    },
  });
  assert.equal(changedSecond.response.status, 200);
  secondGm = await loginApi(
    secondBoardName,
    "Gamemaster",
    secondPermanentPassword,
  );
  const secondPlayerCreated = await request(
    `/api/dnd/boards/${secondBoard.id}/players`,
    {
      method: "POST",
      cookie: secondGm.cookie,
      body: {
        login: "bob",
        password: secondPlayerPassword,
        characterName: "Боб",
        sheetUrl: "/mock-sheet/hero-two",
      },
    },
  );
  assert.equal(secondPlayerCreated.response.status, 201);
  const secondPlayer = await loginApi(
    secondBoardName,
    "bob",
    secondPlayerPassword,
  );

  const foreignAsset = await request(firstCharacter.avatarUrl, {
    cookie: secondPlayer.cookie,
  });
  assert.equal(foreignAsset.response.status, 401);
  for (const route of [
    `/api/dnd/boards/${secondBoard.id}/state`,
    `/api/dnd/boards/${secondBoard.id}/sheet/hero-two`,
    `/api/dnd/boards/${secondBoard.id}/players`,
  ]) {
    const foreign = await request(route, { cookie: playerCookie });
    assert(
      [401, 403].includes(foreign.response.status),
      `${route} leaked across boards`,
    );
  }
  const foreignSocket = await connectSocket(playerCookie);
  let leakedState = false;
  foreignSocket.on("dnd:state", () => {
    leakedState = true;
  });
  foreignSocket.emit("join-room", secondBoard.id);
  const foreignMove = await foreignSocket.emitWithAck("dnd:token:move", {
    characterId: "hero-two",
    x: 500,
    y: 500,
  });
  assert.equal(foreignMove.status, 404);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(leakedState, false);
  console.log("PASS HTTP, avatar and Socket.IO isolation between boards");

  const firstSceneSocket = await connectSocket(gmCookie, "scene");
  const secondSceneSocket = await connectSocket(secondGm.cookie, "scene");
  let firstReceivedForeignScene = false;
  const sceneJoins = [firstSceneSocket, secondSceneSocket].map(
    (socket) =>
      new Promise((resolve) => socket.once("room-user-change", resolve)),
  );
  firstSceneSocket.emit("join-room", firstBoard.id);
  secondSceneSocket.emit("join-room", secondBoard.id);
  await Promise.all(sceneJoins);
  firstSceneSocket.on("client-broadcast", (encrypted) => {
    if (Buffer.from(encrypted).toString() === "second-board-scene") {
      firstReceivedForeignScene = true;
    }
  });
  secondSceneSocket.emit(
    "server-broadcast",
    secondBoard.id,
    Buffer.from("second-board-scene"),
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  );
  const firstGmSocket = await connectSocket(gmCookie);
  const secondPlayerSocket = await connectSocket(secondPlayer.cookie);
  firstGmSocket.emit("join-room", firstBoard.id);
  secondPlayerSocket.emit("join-room", secondBoard.id);
  const [firstMove, secondMove] = await Promise.all([
    firstGmSocket.emitWithAck("dnd:token:move", {
      characterId: "hero-one",
      x: 444,
      y: 333,
    }),
    secondPlayerSocket.emitWithAck("dnd:token:move", {
      characterId: "hero-two",
      x: 777,
      y: 555,
    }),
  ]);
  assert.equal(firstMove.ok, true);
  assert.equal(secondMove.ok, true);
  const [updatedFirst, updatedSecond] = await Promise.all([
    request(`/api/dnd/boards/${firstBoard.id}/state`, { cookie: gmCookie }),
    request(`/api/dnd/boards/${secondBoard.id}/state`, {
      cookie: secondGm.cookie,
    }),
  ]);
  assert.equal(
    updatedFirst.payload.characters.find((entry) => entry.id === "hero-one").x,
    444,
  );
  assert.equal(
    updatedFirst.payload.characters.some((entry) => entry.id === "hero-two"),
    false,
  );
  assert.equal(
    updatedSecond.payload.characters.find((entry) => entry.id === "hero-two").x,
    777,
  );
  assert.equal(
    updatedSecond.payload.characters.some((entry) => entry.id === "hero-one"),
    false,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(firstReceivedForeignScene, false);
  console.log("PASS simultaneous independent board state and scene broadcasts");

  const stored = readFileSync(dataFile, "utf8");
  const parsed = JSON.parse(stored);
  assert.equal(parsed.version, 2);
  assert(
    parsed.boards[secondBoard.id].scene,
    "The second board scene was not persisted",
  );
  assert.notEqual(
    parsed.boards[firstBoard.id].scene?.data,
    parsed.boards[secondBoard.id].scene.data,
    "The second board scene leaked into the first board",
  );
  for (const secret of secrets) {
    assert.equal(
      stored.includes(secret),
      false,
      "Plaintext password found in storage",
    );
  }
  for (const cookie of [
    gmCookie,
    playerCookie,
    secondGm.cookie,
    secondPlayer.cookie,
  ]) {
    assert(cookieValue(cookie), "Session cookie is missing");
    assert.equal(
      stored.includes(cookieValue(cookie)),
      false,
      "Session token found in storage",
    );
  }
  for (const board of Object.values(parsed.boards)) {
    assert.match(board.gm.passwordHash, /^scrypt\$/);
    assert.equal(Object.hasOwn(board.gm, "password"), false);
    for (const entry of board.players) {
      assert.match(entry.passwordHash, /^scrypt\$/);
      assert.equal(Object.hasOwn(entry, "password"), false);
    }
  }
  console.log(
    "PASS scrypt password storage and absence of plaintext session tokens",
  );

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const failed = await request("/api/dnd/auth/login", {
      method: "POST",
      body: {
        boardName: secondBoardName,
        login: "rate-user",
        password: "wrong-password",
      },
    });
    assert.equal(failed.response.status, 401);
  }
  const limited = await request("/api/dnd/auth/login", {
    method: "POST",
    body: {
      boardName: secondBoardName,
      login: "rate-user",
      password: "wrong-password",
    },
  });
  assert.equal(limited.response.status, 429);
  const otherPair = await request("/api/dnd/auth/login", {
    method: "POST",
    body: {
      boardName: firstBoardName,
      login: "rate-user",
      password: "wrong-password",
    },
  });
  assert.equal(otherPair.response.status, 401);
  const validOtherLogin = await request("/api/dnd/auth/login", {
    method: "POST",
    body: {
      boardName: secondBoardName,
      login: "bob",
      password: secondPlayerPassword,
    },
  });
  assert.equal(validOtherLogin.response.status, 200);
  console.log("PASS scoped login throttling without locking other accounts");

  await gm.screenshot({
    path: path.join(artifacts, "access-gm-players.png"),
    fullPage: true,
  });
  await ownerContext.close();
  await gmContext.close();
  await playerContext.close();
  console.log("ALL ACCESS AND ISOLATION E2E CHECKS PASSED");
} finally {
  for (const socket of sockets) {
    socket.close();
  }
  await browser?.close();
  stopChildren();
  rmSync(dataFile, { force: true });
  rmSync(assetDirectory, { recursive: true, force: true });
}
