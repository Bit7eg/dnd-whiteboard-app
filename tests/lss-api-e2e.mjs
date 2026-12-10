import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const apiOrigin = "http://127.0.0.1:3191";
const appOrigin = "http://127.0.0.1:3190";
const lssOrigin = "http://127.0.0.1:3192";
const dataFile = path.join(artifacts, "lss-api-e2e.json");
const assetDirectory = path.join(artifacts, "lss-api-e2e-assets");
const characterId = "654000000000000000000002";
const roomId = "654000000000000000000001";
rmSync(dataFile, { force: true });
rmSync(assetDirectory, { recursive: true, force: true });

const children = [];
const streams = new Set();
const refreshIds = [];
let tokenCount = 0;
let refreshCount = 0;
let streamCount = 0;
let authorizeState = "";
let authorizeChallenge = "";

const tokenResponse = (includeRoomCode = false) => {
  tokenCount += 1;
  return {
    access_token: `access-token-${tokenCount}`,
    token_type: "Bearer",
    expires_in: 900,
    refresh_token: `aaaaaaaaaaaaaaaaaaaaaaaa.${"r".repeat(42)}${tokenCount}`,
    room_id: roomId,
    scope: "room:read",
    ...(includeRoomCode ? { room_code: "Ab3kP9" } : {}),
  };
};

const characterEvent = (
  current = 17,
  version = "2026-12-09T12:00:17.000Z",
) => ({
  characterId,
  serverVersion: "2026-12-09T12:00:00.000Z",
  snapshotVersion: version,
  freshness: "current",
  snapshot: {
    characterId,
    name: "Мира Янтарная",
    hp: { current, max: 24, temp: 0 },
  },
  actions: [],
  actionSchema: "https://longstoryshort.app/schema/v1/character-actions.json",
});

const sendEvent = (type, data) => {
  for (const stream of streams) {
    stream.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  }
};

const lssServer = createServer(async (request, response) => {
  const url = new URL(request.url, lssOrigin);
  if (request.method === "GET" && url.pathname === "/oauth/authorize/") {
    assert.equal(url.searchParams.get("client_id"), "ink-and-roll-test");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      `${apiOrigin}/lss/callback/`,
    );
    assert.equal(url.searchParams.get("scope"), "room:read");
    assert.equal(url.searchParams.get("ext_room_id"), "demo");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    authorizeState = url.searchParams.get("state");
    authorizeChallenge = url.searchParams.get("code_challenge");
    assert(authorizeState);
    assert.match(authorizeChallenge, /^[a-zA-Z0-9_-]{43}$/);
    const callback = new URL(`${apiOrigin}/lss/callback/`);
    callback.searchParams.set("code", "live-code");
    callback.searchParams.set("state", authorizeState);
    response.writeHead(302, { location: callback.href });
    response.end();
    return;
  }
  if (request.method === "POST" && url.pathname === "/oauth/token") {
    let raw = "";
    for await (const chunk of request) {
      raw += chunk;
    }
    const body = new URLSearchParams(raw);
    assert.equal(body.get("client_id"), "ink-and-roll-test");
    if (body.get("grant_type") === "authorization_code") {
      assert.equal(body.get("code"), "live-code");
      assert.equal(body.get("redirect_uri"), `${apiOrigin}/lss/callback/`);
      assert.ok((body.get("code_verifier") || "").length >= 43);
    } else {
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.match(body.get("refresh_id"), /^[a-f0-9-]{36}$/);
      refreshIds.push(body.get("refresh_id"));
      refreshCount += 1;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        tokenResponse(body.get("grant_type") === "authorization_code"),
      ),
    );
    return;
  }
  if (
    request.method === "GET" &&
    url.pathname === `/character-api/v1/rooms/${roomId}/events`
  ) {
    streamCount += 1;
    if (streamCount === 1) {
      assert.equal(request.headers.authorization, "Bearer access-token-1");
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "expired" }));
      return;
    }
    assert.equal(
      request.headers.authorization,
      `Bearer access-token-${tokenCount}`,
    );
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    response.flushHeaders();
    streams.add(response);
    response.on("close", () => streams.delete(response));
    response.write(
      `event: roster\ndata: ${JSON.stringify({
        characters: [{ characterId, name: "Мира Янтарная" }],
      })}\n\n`,
    );
    response.write(
      `event: character\ndata: ${JSON.stringify(characterEvent())}\n\n`,
    );
    return;
  }
  response.writeHead(404);
  response.end();
});

await new Promise((resolve) => lssServer.listen(3192, "127.0.0.1", resolve));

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
const request = async (route, { method = "GET", body, cookie } = {}) => {
  const headers = {};
  if (method !== "GET") {
    headers.origin = apiOrigin;
    headers["content-type"] = "application/json";
  }
  if (cookie) {
    headers.cookie = cookie;
  }
  const response = await fetch(`${apiOrigin}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  return { response, payload };
};
const loginApi = async (login, password) => {
  const { response, payload } = await request("/api/dnd/auth/login", {
    method: "POST",
    body: { boardName: "demo", login, password },
  });
  assert.equal(response.status, 200, JSON.stringify(payload));
  return response.headers.get("set-cookie").split(";")[0];
};

launchProcess(process.execPath, [path.join(root, "server", "index.mjs")], {
  cwd: root,
  env: {
    ...process.env,
    DND_API_HOST: "127.0.0.1",
    DND_API_PORT: "3191",
    DND_DATA_FILE: dataFile,
    DND_ASSET_DIR: assetDirectory,
    DND_LSS_CLIENT_ID: "ink-and-roll-test",
    DND_LSS_REDIRECT_URI: `${apiOrigin}/lss/callback/`,
    DND_LSS_API_ORIGIN: lssOrigin,
    DND_LSS_AUTHORIZE_URL: `${lssOrigin}/oauth/authorize/`,
    DND_LSS_APP_ORIGIN: appOrigin,
  },
});
launchProcess(
  process.execPath,
  [
    path.join(root, "node_modules", "vite", "bin", "vite.js"),
    "--host",
    "127.0.0.1",
    "--port",
    "3190",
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
const runtimeErrors = [];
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
    if (!expectedSessionProbe) {
      runtimeErrors.push(`${name}: ${text}`);
    }
  });
};
const loginUi = async (page, login, password) => {
  await page.goto(appOrigin, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Название доски").fill("demo");
  await page.getByLabel("Логин", { exact: true }).fill(login);
  await page.getByLabel("Пароль", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Войти за стол" }).click();
  await page.getByTestId(`token-${characterId}`).waitFor({
    state: "visible",
    timeout: 45_000,
  });
  await eventually(
    () => page.locator(".dnd-toolbar__connection.is-online").count(),
    `${login} did not connect`,
    30_000,
  );
};

try {
  await Promise.all([waitHttp(`${apiOrigin}/api/health`), waitHttp(appOrigin)]);
  const gmCookie = await loginApi("Gamemaster", "gm-key");
  const created = await request("/api/dnd/boards/demo/players", {
    method: "POST",
    cookie: gmCookie,
    body: {
      login: "lss-player",
      password: "lss-player-key",
      characterName: "Мира Янтарная",
      sheetUrl: `/mock-sheet/${characterId}`,
    },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.payload));
  const playerCookie = await loginApi("lss-player", "lss-player-key");
  const forbidden = await request("/api/dnd/boards/demo/lss", {
    cookie: playerCookie,
  });
  assert.equal(forbidden.response.status, 403);

  const invalidCallback = await fetch(
    `${apiOrigin}/lss/callback/?code=fake&state=unknown`,
    { redirect: "manual" },
  );
  assert.equal(invalidCallback.status, 302);
  assert.equal(
    invalidCallback.headers.get("location"),
    `${appOrigin}/?lss=error`,
  );

  gmBrowser = await chromium.launch({ headless: true });
  playerBrowser = await chromium.launch({ headless: true });
  const gmContext = await gmBrowser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const playerContext = await playerBrowser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const gmPage = await gmContext.newPage();
  const playerPage = await playerContext.newPage();
  watchErrors(gmPage, "gm");
  watchErrors(playerPage, "player");
  await Promise.all([
    loginUi(gmPage, "Gamemaster", "gm-key"),
    loginUi(playerPage, "lss-player", "lss-player-key"),
  ]);

  await gmPage.getByRole("button", { name: "Игроки", exact: true }).click();
  await gmPage
    .getByRole("button", { name: "Подключить LSS", exact: true })
    .click();
  await gmPage.waitForURL(`${appOrigin}/?lss=connected`, { timeout: 20_000 });
  await gmPage.getByRole("button", { name: "Игроки", exact: true }).click();
  await gmPage.getByTestId("lss-room-code").waitFor();
  assert.equal(
    await gmPage.getByTestId("lss-room-code").textContent(),
    "Ab3kP9",
  );
  await eventually(
    async () =>
      (await gmPage.getByTestId("lss-connection-state").textContent()) ===
      "Активна",
    "LSS stream did not become active",
  );
  assert.equal(refreshCount, 1, "A 401 stream response must rotate the token");
  assert.equal(new Set(refreshIds).size, refreshIds.length);

  for (const page of [gmPage, playerPage]) {
    await eventually(
      async () =>
        (await page.getByTestId(`hp-${characterId}`).textContent()) ===
        "17 / 24",
      "Character API HP was not delivered",
    );
  }

  const rollEvent = {
    id: "6540000000000000000000aa",
    characterId,
    roll: {
      record: {
        formula: "2d20kh1+1",
        notation: "1d20+1",
        parts: [
          {
            type: "dice",
            notation: "2d20kh1",
            sides: 20,
            faces: [
              {
                value: 4,
                initial: 4,
                sides: 20,
                kept: false,
                flags: ["drop"],
              },
              {
                value: 18,
                initial: 18,
                sides: 20,
                kept: true,
                flags: [],
              },
            ],
            value: 18,
          },
          { type: "op", op: "+" },
          { type: "number", value: 1 },
        ],
        total: 19,
      },
      display: { title: "Атака длинным мечом" },
    },
  };
  sendEvent("roll", rollEvent);
  sendEvent("roll", rollEvent);
  for (const page of [gmPage, playerPage]) {
    await eventually(
      async () => (await page.locator("[data-roll-id]").count()) === 1,
      "Roll was not delivered exactly once",
    );
    const rollCard = page.locator("[data-roll-id]");
    const text = await rollCard.innerText();
    assert.match(text, /Атака длинным мечом/);
    assert.match(text, /19/);
    assert.deepEqual(
      await rollCard.locator(".dnd-chat__roll small").allTextContents(),
      ["2d20kh1+1", "18+1"],
    );
    assert.doesNotMatch(text, /1d20\+1/);
  }

  await playerPage.getByTestId(`token-${characterId}`).dblclick();
  await playerPage
    .frameLocator('iframe[title^="Лист "]')
    .getByRole("button", { name: "Бросить 1к20 + 5" })
    .click();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(
    await gmPage.locator("[data-roll-id]").count(),
    1,
    "Iframe SDK duplicated a roll while Character API was authoritative",
  );

  const [oldStream] = streams;
  oldStream.end();
  await eventually(() => streamCount >= 3, "SSE did not reconnect");
  await eventually(() => streams.size === 1, "Replacement SSE is not active");
  sendEvent("character", characterEvent(9, "2026-12-09T12:01:00.000Z"));
  await eventually(
    async () =>
      (await playerPage.getByTestId(`hp-${characterId}`).textContent()) ===
      "9 / 24",
    "HP after reconnect was not delivered",
  );

  const spellEvent = {
    id: "6540000000000000000000bb",
    characterId,
    spell: {
      name: "Огненный снаряд",
      level: 1,
      castLevel: 2,
      payment: "spells",
      card: {
        description:
          "Вы создаёте три сияющих дротика.\nКаждый дротик попадает в выбранное существо.",
      },
    },
    rolls: [
      {
        record: { notation: "1d20 + 6", total: 18 },
        display: { title: "Атака заклинанием" },
      },
      {
        record: { notation: "3d4 + 3", total: 10 },
        display: { title: "Урон" },
      },
    ],
  };
  sendEvent("spell.cast", spellEvent);
  sendEvent("spell.cast", spellEvent);
  for (const page of [gmPage, playerPage]) {
    await eventually(
      async () => (await page.locator("[data-roll-id]").count()) === 2,
      "Grouped spell card was not delivered",
    );
    const spellCard = page.locator('[data-message-kind="spell"]');
    assert.equal(await spellCard.count(), 1);
    assert.equal(await spellCard.locator(".dnd-chat__roll").count(), 2);
    assert.match(await spellCard.innerText(), /Круг сотворения: 2/);
    assert.match(
      await spellCard.innerText(),
      /Вы создаёте три сияющих дротика/,
    );
    assert.match(await spellCard.innerText(), /Атака заклинанием/);
    assert.match(await spellCard.innerText(), /3d4 \+ 3/);
  }

  const noRollSpellEvent = {
    id: "6540000000000000000000cc",
    characterId,
    spell: {
      name: "Волшебная рука",
      level: 0,
      castLevel: 0,
      payment: "none",
      card: {
        description:
          "Вы создаёте призрачную руку.\nОна исчезает, если оказывается далеко от вас.",
      },
    },
    rolls: [],
  };
  sendEvent("spell.cast", noRollSpellEvent);
  sendEvent("spell.cast", noRollSpellEvent);
  for (const page of [gmPage, playerPage]) {
    await eventually(
      async () => (await page.locator("[data-roll-id]").count()) === 3,
      "Spell without dice rolls was not delivered",
    );
    const noRollCard = page.locator('[data-message-kind="spell"]').last();
    assert.equal(await noRollCard.locator(".dnd-chat__roll").count(), 0);
    assert.match(await noRollCard.innerText(), /Волшебная рука/);
    assert.match(await noRollCard.innerText(), /Вы создаёте призрачную руку/);
    assert.equal(
      await noRollCard
        .locator(".dnd-chat__description")
        .evaluate((element) => getComputedStyle(element).whiteSpace),
      "pre-wrap",
    );
  }

  const stored = readFileSync(dataFile, "utf8");
  assert(!stored.includes("access-token-"));
  assert(!stored.includes("aaaaaaaaaaaaaaaaaaaaaaaa"));
  assert(!stored.includes("live-code"));
  const board = JSON.parse(stored).boards.demo;
  assert.equal(Object.keys(board.lssEventIds).length, 3);
  assert.equal(board.chat.length, 3);
  assert.equal(board.chat[0].rolls[0].formula, "2d20kh1+1");
  assert.equal(board.chat[0].rolls[0].breakdown, "18+1");
  assert.equal(board.chat[1].kind, "spell");
  assert.equal(board.chat[1].rolls.length, 2);
  assert.equal(board.chat[2].rolls.length, 0);
  assert.match(board.chat[2].description, /\n/);

  const replay = await fetch(
    `${apiOrigin}/lss/callback/?code=live-code&state=${encodeURIComponent(
      authorizeState,
    )}`,
    { redirect: "manual" },
  );
  assert.equal(replay.headers.get("location"), `${appOrigin}/?lss=error`);
  assert.equal(
    refreshCount,
    1,
    "Replaying OAuth state must not exchange a code",
  );

  await gmPage.screenshot({
    path: path.join(artifacts, "lss-api-gm.png"),
    fullPage: true,
  });
  await playerPage.screenshot({
    path: path.join(artifacts, "lss-api-player.png"),
    fullPage: true,
  });
  assert.deepEqual(runtimeErrors, []);
  console.log(
    JSON.stringify({
      ok: true,
      oauth: true,
      refreshAfter401: true,
      twoBrowsers: true,
      hp: true,
      reconnect: true,
      deduplicatedRolls: true,
      groupedSpellRolls: true,
      spellDescriptionWithoutRolls: true,
      encryptedTokens: true,
      browserErrors: runtimeErrors.length,
    }),
  );
} finally {
  await Promise.all([gmBrowser?.close(), playerBrowser?.close()]);
  stopChildren();
  for (const stream of streams) {
    stream.destroy();
  }
  await new Promise((resolve) => lssServer.close(resolve));
}

process.on("SIGINT", () => {
  stopChildren();
  for (const stream of streams) {
    stream.destroy();
  }
  lssServer.close();
  process.exit(130);
});
