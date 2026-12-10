import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import sharp from "sharp";

import {
  cleanText,
  hashPassword,
  newSecret,
  normalizeName,
  parseCharacterReference,
  validateBoardName,
  validateLogin,
  validatePassword,
  verifyPassword,
} from "./auth.mjs";
import { createLssIntegration } from "./lss.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === "production";
const port = Number(process.env.DND_API_PORT || 3001);
const host = process.env.DND_API_HOST || "0.0.0.0";
const dataFile =
  process.env.DND_DATA_FILE || path.join(here, "data", "rooms.json");
const assetDirectory =
  process.env.DND_ASSET_DIR || path.resolve(`${dataFile}.assets`);
const ownerKey = process.env.DND_OWNER_KEY || (isProduction ? "" : "owner-key");
const lssClientId = String(process.env.DND_LSS_CLIENT_ID || "").trim();
const lssRedirectUri =
  process.env.DND_LSS_REDIRECT_URI ||
  (isProduction
    ? "https://inkandroll.ru/lss/callback/"
    : `http://127.0.0.1:${port}/lss/callback/`);
const lssApiOrigin =
  (!isProduction && process.env.DND_LSS_API_ORIGIN) ||
  "https://api.longstoryshort.app";
const lssAuthorizeUrl =
  (!isProduction && process.env.DND_LSS_AUTHORIZE_URL) ||
  "https://longstoryshort.app/oauth/authorize/";
const SESSION_COOKIE = "dnd_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PLAYERS_PER_BOARD = 30;

if (!ownerKey) {
  throw new Error("Set DND_OWNER_KEY before starting production.");
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const safeEqual = (left, right) => {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
};

const characterFromPlayer = (player, index = 0) => ({
  id: player.characterId,
  name: player.characterName,
  x: 160 + (index % 4) * 180,
  y: 140 + Math.floor(index / 4) * 180,
  color: "#b77b39",
  avatarUrl: player.avatarUrl || null,
  health: { current: 10, max: 10, temp: 0 },
  sheetUrl: player.sheetUrl,
});

const createBoard = async ({
  id,
  name,
  collabKey,
  gmPassword,
  mustChangePassword,
}) => ({
  id,
  name,
  normalizedName: normalizeName(name),
  collabKey: collabKey || newSecret(16),
  createdAt: Date.now(),
  revision: 0,
  gm: {
    id: "gm",
    login: "Gamemaster",
    passwordHash: await hashPassword(gmPassword),
    mustChangePassword,
    authVersion: 1,
  },
  players: [],
  characters: [],
  chat: [],
  fingerprints: {},
  scene: null,
});

const createDevelopmentBoard = async () => {
  const board = await createBoard({
    id: "demo",
    name: "demo",
    collabKey: "dnd-demo-key-123456789",
    gmPassword: "gm-key",
    mustChangePassword: false,
  });
  const player = {
    id: "player-a",
    login: "player",
    normalizedLogin: "player",
    passwordHash: await hashPassword("player-key"),
    mustChangePassword: false,
    authVersion: 1,
    characterId: "character-a",
    characterName: "Артур",
    sheetUrl: "/mock-sheet/character-a",
    avatarUrl: null,
  };
  board.players.push(player);
  board.characters.push(
    {
      ...characterFromPlayer(player),
      health: { current: 24, max: 32, temp: 0 },
    },
    {
      id: "character-other",
      name: "Страж",
      x: 360,
      y: 250,
      color: "#527568",
      avatarUrl: null,
      health: { current: 18, max: 18, temp: 0 },
      sheetUrl: "/mock-sheet/character-other",
    },
  );
  return board;
};

const migrateLegacyRooms = async (rooms) => {
  const migrated = [];
  for (const [roomId, room] of Object.entries(rooms)) {
    const board = await createBoard({
      id: roomId,
      name: roomId,
      collabKey: process.env.DND_COLLAB_KEY || newSecret(16),
      gmPassword:
        process.env.DND_GM_KEY || (isProduction ? newSecret() : "gm-key"),
      mustChangePassword: isProduction,
    });
    board.revision = Number(room.revision) || 0;
    board.characters = Array.isArray(room.characters) ? room.characters : [];
    board.chat = Array.isArray(room.chat) ? room.chat : [];
    board.fingerprints = room.fingerprints || {};
    board.scene = room.scene || null;
    const owned = board.characters.find(
      (character) =>
        character.id === (process.env.DND_PLAYER_CHARACTER_ID || "character-a"),
    );
    if (owned) {
      board.players.push({
        id: "player-a",
        login: "player",
        normalizedLogin: "player",
        passwordHash: await hashPassword(
          process.env.DND_PLAYER_KEY ||
            (isProduction ? newSecret() : "player-key"),
        ),
        mustChangePassword: false,
        authVersion: 1,
        characterId: owned.id,
        characterName: owned.name,
        sheetUrl: owned.sheetUrl,
        avatarUrl: owned.avatarUrl || null,
      });
    }
    migrated.push(board);
  }
  return migrated;
};

let boards = new Map();
if (existsSync(dataFile)) {
  try {
    const stored = JSON.parse(readFileSync(dataFile, "utf8"));
    if (stored.version === 2 && stored.boards) {
      boards = new Map(Object.entries(stored.boards));
    } else if (stored.rooms) {
      for (const board of await migrateLegacyRooms(stored.rooms)) {
        boards.set(board.id, board);
      }
    }
  } catch (error) {
    throw new Error(`Cannot read DND_DATA_FILE: ${error.message}`);
  }
} else if (!isProduction) {
  const demo = await createDevelopmentBoard();
  boards.set(demo.id, demo);
}

const persist = () => {
  mkdirSync(path.dirname(dataFile), { recursive: true });
  const temporary = `${dataFile}.${process.pid}.tmp`;
  writeFileSync(
    temporary,
    JSON.stringify({ version: 2, boards: Object.fromEntries(boards) }, null, 2),
  );
  renameSync(temporary, dataFile);
};
if (boards.size) {
  persist();
}

const sessions = new Map();
const loginAttempts = new Map();
let io;
let lssIntegration;

const json = (response, status, body, extraHeaders = {}) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
};

const readJson = async (request) => {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 8 * 1024 * 1024) {
      throw new HttpError(413, "Слишком большой запрос.");
    }
  }
  return body ? JSON.parse(body) : {};
};

const parseCookies = (headers) => {
  const result = {};
  for (const part of String(headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0) {
      result[part.slice(0, separator).trim()] = decodeURIComponent(
        part.slice(separator + 1).trim(),
      );
    }
  }
  return result;
};

const canEditBoard = (session) =>
  session.role === "gm" || session.role === "trusted";

const accountFor = (board, session) =>
  session.role === "gm"
    ? board.gm
    : board.players.find((player) => player.id === session.userId);

const getSession = (headers) => {
  const token = parseCookies(headers)[SESSION_COOKIE];
  const session = token ? sessions.get(token) : null;
  if (!session) {
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  const board = boards.get(session.boardId);
  const account = board && accountFor(board, session);
  if (!board || !account || account.authVersion !== session.authVersion) {
    sessions.delete(token);
    return null;
  }
  return { ...session, token, board, account };
};

const publicPlayer = (player) => ({
  id: player.id,
  login: player.login,
  role: player.trusted ? "trusted" : "player",
  characterId: player.characterId,
  characterName: player.characterName,
  sheetUrl: player.sheetUrl,
  avatarUrl: player.avatarUrl || null,
});

const sessionPayload = (session) => ({
  roomId: session.board.id,
  boardName: session.board.name,
  role: session.role,
  login: session.account.login,
  characterId: session.role === "gm" ? null : session.account.characterId,
  collabKey: session.board.collabKey,
  mustChangePassword: Boolean(session.account.mustChangePassword),
});

const isPlayerCharacter = (board, characterId) =>
  board.players.some((player) => player.characterId === characterId);

const publicManagedCharacter = (character) => ({
  id: character.id,
  name: character.name,
  sheetUrl: character.sheetUrl || null,
  avatarUrl: character.avatarUrl || null,
});

const setSessionCookie = (response, token) => {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isProduction) {
    attributes.push("Secure");
  }
  response.setHeader("set-cookie", attributes.join("; "));
};

const clearSessionCookie = (response) => {
  const attributes = [
    `${SESSION_COOKIE}=`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    "Max-Age=0",
  ];
  if (isProduction) {
    attributes.push("Secure");
  }
  response.setHeader("set-cookie", attributes.join("; "));
};

const createSession = (response, board, account, role) => {
  const token = newSecret();
  const effectiveRole =
    role === "gm" ? "gm" : account.trusted ? "trusted" : "player";
  sessions.set(token, {
    boardId: board.id,
    userId: account.id,
    role: effectiveRole,
    authVersion: account.authVersion,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  setSessionCookie(response, token);
  return getSession({ cookie: `${SESSION_COOKIE}=${token}` });
};

const revokeUserSessions = (boardId, userId) => {
  for (const [token, session] of sessions) {
    if (session.boardId === boardId && session.userId === userId) {
      sessions.delete(token);
    }
  }
  if (io) {
    for (const socket of io.sockets.sockets.values()) {
      if (
        socket.data.session?.boardId === boardId &&
        socket.data.session?.userId === userId
      ) {
        socket.disconnect(true);
      }
    }
  }
};

const requireSession = (
  request,
  boardId,
  { allowPasswordChange = false } = {},
) => {
  const session = getSession(request.headers);
  if (!session || (boardId && session.boardId !== boardId)) {
    throw new HttpError(401, "Требуется новый вход.");
  }
  if (session.account.mustChangePassword && !allowPasswordChange) {
    throw new HttpError(403, "Сначала замените временный пароль.");
  }
  return session;
};

const requireGm = (request, boardId) => {
  const session = requireSession(request, boardId);
  if (session.role !== "gm") {
    throw new HttpError(403, "Действие доступно только мастеру.");
  }
  return session;
};

const requireBoardEditor = (request, boardId) => {
  const session = requireSession(request, boardId);
  if (!canEditBoard(session)) {
    throw new HttpError(
      403,
      "Действие доступно только мастеру или доверенному игроку.",
    );
  }
  return session;
};

const isLoopback = (value) =>
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(value || "").trim());

const requireOwner = (request) => {
  const forwarded = String(request.headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  if (
    !isLoopback(request.socket.remoteAddress) ||
    (forwarded && !isLoopback(forwarded))
  ) {
    throw new HttpError(
      403,
      "Панель владельца доступна только на этом устройстве.",
    );
  }
  const match = String(request.headers.authorization || "").match(
    /^Bearer (.+)$/,
  );
  if (!match || !safeEqual(match[1], ownerKey)) {
    throw new HttpError(401, "Неверный ключ владельца сервера.");
  }
};

const requireSameOrigin = (request) => {
  const origin = String(request.headers.origin || "");
  const forwardedProtocol = String(request.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const protocol = forwardedProtocol || "http";
  const expected = `${protocol}://${request.headers.host || "localhost"}`;
  if (!origin || origin !== expected) {
    throw new HttpError(403, "Запрос отклонён проверкой origin.");
  }
};

const publicBoard = (board) => ({
  revision: board.revision,
  characters: board.characters.map(
    ({ sheetUrl: _sheetUrl, lssSnapshotVersion: _version, ...character }) =>
      character,
  ),
  chat: board.chat,
  lss: lssIntegration?.publicState(board) || {
    configured: false,
    authorized: false,
    connected: false,
  },
});

const characterFor = (session, characterId) => {
  const board = boards.get(session.boardId);
  const character = board?.characters.find((entry) => entry.id === characterId);
  if (!board || !character) {
    return { error: [404, "Персонаж не найден"] };
  }
  if (!canEditBoard(session) && session.account.characterId !== characterId) {
    return { error: [403, "Можно работать только со своим персонажем"] };
  }
  return { board, character };
};

const fingerprintOf = (payload) =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const serveFile = (response, file) => {
  if (!existsSync(file)) {
    return false;
  }
  response.writeHead(200, {
    "content-type": mime[path.extname(file)] || "application/octet-stream",
    "x-content-type-options": "nosniff",
  });
  response.end(readFileSync(file));
  return true;
};

const ownerBoard = (board) => ({
  id: board.id,
  name: board.name,
  createdAt: board.createdAt,
  playerCount: board.players.length,
  mustChangePassword: board.gm.mustChangePassword,
});

const uniqueBoardName = (name, exceptId = null) => {
  const normalized = normalizeName(name);
  if (
    [...boards.values()].some(
      (board) => board.id !== exceptId && board.normalizedName === normalized,
    )
  ) {
    throw new HttpError(409, "Доска с таким названием уже существует.");
  }
  return normalized;
};

const saveAvatar = async (boardId, dataUrl) => {
  if (!dataUrl) {
    return null;
  }
  const match = String(dataUrl).match(
    /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/=]+)$/,
  );
  if (!match) {
    throw new HttpError(400, "Изображение должно быть PNG, JPEG или WebP.");
  }
  const input = Buffer.from(match[2], "base64");
  if (!input.length || input.length > 4 * 1024 * 1024) {
    throw new HttpError(413, "Изображение должно быть не больше 4 МБ.");
  }
  let output;
  try {
    output = await sharp(input, { limitInputPixels: 16_000_000 })
      .rotate()
      .resize(256, 256, { fit: "cover" })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    throw new HttpError(400, "Не удалось прочитать изображение.");
  }
  const directory = path.join(assetDirectory, boardId);
  mkdirSync(directory, { recursive: true });
  const filename = `${newSecret(24)}.webp`;
  writeFileSync(path.join(directory, filename), output);
  return `/api/dnd/assets/${boardId}/${filename}`;
};

const removeAvatar = (boardId, avatarUrl) => {
  if (!avatarUrl) {
    return;
  }
  const match = String(avatarUrl).match(
    /^\/api\/dnd\/assets\/[a-zA-Z0-9_-]+\/([a-zA-Z0-9_-]+\.webp)$/,
  );
  if (match) {
    rmSync(path.join(assetDirectory, boardId, match[1]), { force: true });
  }
};

const updateBoardAndEmit = (board) => {
  board.revision += 1;
  persist();
  io?.to(`dnd:${board.id}`).emit("dnd:state", publicBoard(board));
};

lssIntegration = createLssIntegration({
  boards,
  clientId: lssClientId,
  redirectUri: lssRedirectUri,
  apiOrigin: lssApiOrigin,
  authorizeUrl: lssAuthorizeUrl,
  ownerKey,
  persist,
  applyEvent: updateBoardAndEmit,
  emitState: (board) =>
    io?.to(`dnd:${board.id}`).emit("dnd:state", publicBoard(board)),
  randomUUID,
  newSecret,
});

const attemptKey = (request, boardName, login) => {
  const ip =
    String(request.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim() ||
    request.socket.remoteAddress ||
    "unknown";
  return `${ip}:${normalizeName(boardName)}:${normalizeName(login)}`;
};

const assertLoginAllowed = (key) => {
  const current = loginAttempts.get(key);
  if (current && current.resetAt > Date.now() && current.count >= 8) {
    throw new HttpError(
      429,
      "Слишком много попыток входа. Повторите через несколько минут.",
    );
  }
  if (current && current.resetAt <= Date.now()) {
    loginAttempts.delete(key);
  }
};

const recordLoginFailure = (key) => {
  const current = loginAttempts.get(key);
  const resetAt = current?.resetAt || Date.now() + 15 * 60 * 1000;
  loginAttempts.set(key, { count: (current?.count || 0) + 1, resetAt });
  if (loginAttempts.size > 5000) {
    for (const [entryKey, value] of loginAttempts) {
      if (value.resetAt <= Date.now()) {
        loginAttempts.delete(entryKey);
      }
    }
  }
};

const dummyPasswordHash = await hashPassword(newSecret());

const httpServer = createServer(async (request, response) => {
  const url = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`,
  );
  try {
    if (request.method !== "GET" && request.method !== "HEAD") {
      requireSameOrigin(request);
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return json(response, 200, { ok: true });
    }

    if (request.method === "GET" && url.pathname === "/lss/callback/") {
      const location = await lssIntegration.callback(url.searchParams);
      const appOrigin = (!isProduction && process.env.DND_LSS_APP_ORIGIN) || "";
      response.writeHead(302, {
        location: appOrigin ? new URL(location, appOrigin).href : location,
        "cache-control": "no-store",
      });
      response.end();
      return;
    }

    if (url.pathname === "/api/dnd/auth/login" && request.method === "POST") {
      const body = await readJson(request);
      const boardName = cleanText(body.boardName);
      const login = cleanText(body.login, 32);
      const password = String(body.password || "");
      const key = attemptKey(request, boardName, login);
      assertLoginAllowed(key);
      const board = [...boards.values()].find(
        (entry) => entry.normalizedName === normalizeName(boardName),
      );
      const role = normalizeName(login) === "gamemaster" ? "gm" : "player";
      const account = board
        ? role === "gm"
          ? board.gm
          : board.players.find(
              (player) => player.normalizedLogin === normalizeName(login),
            )
        : null;
      const valid = await verifyPassword(
        password,
        account?.passwordHash || dummyPasswordHash,
      );
      if (!board || !account || !valid) {
        recordLoginFailure(key);
        throw new HttpError(401, "Неверная доска, логин или пароль.");
      }
      loginAttempts.delete(key);
      const session = createSession(response, board, account, role);
      return json(response, 200, sessionPayload(session));
    }

    if (url.pathname === "/api/dnd/auth/session" && request.method === "GET") {
      const session = requireSession(request, null, {
        allowPasswordChange: true,
      });
      return json(response, 200, sessionPayload(session));
    }

    if (url.pathname === "/api/dnd/auth/logout" && request.method === "POST") {
      const session = getSession(request.headers);
      if (session) {
        sessions.delete(session.token);
      }
      clearSessionCookie(response);
      return json(response, 200, { ok: true });
    }

    if (
      url.pathname === "/api/dnd/auth/change-password" &&
      request.method === "POST"
    ) {
      const session = requireSession(request, null, {
        allowPasswordChange: true,
      });
      const body = await readJson(request);
      if (
        !(await verifyPassword(
          body.currentPassword,
          session.account.passwordHash,
        ))
      ) {
        throw new HttpError(403, "Текущий пароль указан неверно.");
      }
      const password = validatePassword(body.newPassword);
      if (safeEqual(password, body.currentPassword)) {
        throw new HttpError(400, "Новый пароль должен отличаться от текущего.");
      }
      session.account.passwordHash = await hashPassword(password);
      session.account.mustChangePassword = false;
      session.account.authVersion += 1;
      revokeUserSessions(session.boardId, session.userId);
      const nextSession = createSession(
        response,
        session.board,
        session.account,
        session.role,
      );
      persist();
      return json(response, 200, sessionPayload(nextSession));
    }

    if (url.pathname === "/api/dnd/owner/boards" && request.method === "GET") {
      requireOwner(request);
      return json(response, 200, [...boards.values()].map(ownerBoard));
    }

    if (url.pathname === "/api/dnd/owner/boards" && request.method === "POST") {
      requireOwner(request);
      const body = await readJson(request);
      const name = validateBoardName(body.name);
      const temporaryPassword = validatePassword(body.temporaryPassword);
      uniqueBoardName(name);
      const board = await createBoard({
        id: randomUUID(),
        name,
        gmPassword: temporaryPassword,
        mustChangePassword: true,
      });
      boards.set(board.id, board);
      persist();
      return json(response, 201, ownerBoard(board));
    }

    const ownerResetMatch = url.pathname.match(
      /^\/api\/dnd\/owner\/boards\/([a-zA-Z0-9_-]+)\/reset-gm$/,
    );
    if (ownerResetMatch && request.method === "POST") {
      requireOwner(request);
      const board = boards.get(ownerResetMatch[1]);
      if (!board) {
        throw new HttpError(404, "Доска не найдена.");
      }
      const body = await readJson(request);
      board.gm.passwordHash = await hashPassword(
        validatePassword(body.temporaryPassword),
      );
      board.gm.mustChangePassword = true;
      board.gm.authVersion += 1;
      revokeUserSessions(board.id, "gm");
      persist();
      return json(response, 200, ownerBoard(board));
    }

    const boardMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)$/,
    );
    if (boardMatch && request.method === "PATCH") {
      const session = requireGm(request, boardMatch[1]);
      const body = await readJson(request);
      const name = validateBoardName(body.name);
      session.board.normalizedName = uniqueBoardName(name, session.boardId);
      session.board.name = name;
      persist();
      return json(response, 200, { name });
    }

    const lssMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/lss(?:\/(connect))?$/,
    );
    if (lssMatch && ["GET", "POST", "DELETE"].includes(request.method)) {
      const session = requireGm(request, lssMatch[1]);
      if (request.method === "GET" && !lssMatch[2]) {
        return json(response, 200, lssIntegration.status(session.board));
      }
      if (request.method === "POST" && lssMatch[2] === "connect") {
        return json(response, 200, {
          url: lssIntegration.authorize(session.board),
        });
      }
      if (request.method === "DELETE" && !lssMatch[2]) {
        lssIntegration.disconnect(session.board);
        return json(response, 200, lssIntegration.status(session.board));
      }
    }

    const playersMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/players$/,
    );
    if (playersMatch && request.method === "GET") {
      const session = requireGm(request, playersMatch[1]);
      return json(response, 200, session.board.players.map(publicPlayer));
    }
    if (playersMatch && request.method === "POST") {
      const session = requireGm(request, playersMatch[1]);
      const body = await readJson(request);
      if (
        body.role !== undefined &&
        !["player", "trusted"].includes(body.role)
      ) {
        throw new HttpError(400, "Неизвестная роль игрока.");
      }
      if (session.board.players.length >= MAX_PLAYERS_PER_BOARD) {
        throw new HttpError(409, "Достигнут предел игроков на доске.");
      }
      const login = validateLogin(body.login);
      const normalizedLogin = normalizeName(login);
      if (
        session.board.players.some(
          (player) => player.normalizedLogin === normalizedLogin,
        )
      ) {
        throw new HttpError(409, "Игрок с таким логином уже существует.");
      }
      const password = validatePassword(body.password);
      const characterName = cleanText(body.characterName);
      if (!characterName) {
        throw new HttpError(400, "Укажите имя персонажа.");
      }
      const reference = parseCharacterReference(body.sheetUrl, {
        isProduction,
      });
      if (
        session.board.characters.some(
          (character) => character.id === reference.characterId,
        )
      ) {
        throw new HttpError(409, "Этот лист уже привязан к другому персонажу.");
      }
      const avatarUrl = await saveAvatar(session.boardId, body.avatarData);
      const player = {
        id: randomUUID(),
        login,
        normalizedLogin,
        passwordHash: await hashPassword(password),
        mustChangePassword: false,
        authVersion: 1,
        trusted: body.role === "trusted",
        characterId: reference.characterId,
        characterName,
        sheetUrl: reference.sheetUrl,
        avatarUrl,
      };
      try {
        session.board.players.push(player);
        session.board.characters.push(
          characterFromPlayer(player, session.board.characters.length),
        );
        updateBoardAndEmit(session.board);
      } catch (error) {
        session.board.players = session.board.players.filter(
          (entry) => entry.id !== player.id,
        );
        session.board.characters = session.board.characters.filter(
          (entry) => entry.id !== player.characterId,
        );
        removeAvatar(session.boardId, avatarUrl);
        throw error;
      }
      return json(response, 201, publicPlayer(player));
    }

    const playerMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/players\/([a-zA-Z0-9_-]+)$/,
    );
    if (playerMatch && ["PATCH", "DELETE"].includes(request.method)) {
      const session = requireGm(request, playerMatch[1]);
      const player = session.board.players.find(
        (entry) => entry.id === playerMatch[2],
      );
      if (!player) {
        throw new HttpError(404, "Игрок не найден.");
      }
      if (request.method === "DELETE") {
        session.board.players = session.board.players.filter(
          (entry) => entry.id !== player.id,
        );
        session.board.characters = session.board.characters.filter(
          (entry) => entry.id !== player.characterId,
        );
        revokeUserSessions(session.boardId, player.id);
        removeAvatar(session.boardId, player.avatarUrl);
        updateBoardAndEmit(session.board);
        return json(response, 200, { ok: true });
      }
      const previousCharacterId = player.characterId;
      const body = await readJson(request);
      let accessChanged = false;
      if (body.login !== undefined) {
        const login = validateLogin(body.login);
        const normalizedLogin = normalizeName(login);
        if (
          session.board.players.some(
            (entry) =>
              entry.id !== player.id &&
              entry.normalizedLogin === normalizedLogin,
          )
        ) {
          throw new HttpError(409, "Игрок с таким логином уже существует.");
        }
        player.login = login;
        player.normalizedLogin = normalizedLogin;
      }
      if (body.characterName !== undefined) {
        const characterName = cleanText(body.characterName);
        if (!characterName) {
          throw new HttpError(400, "Укажите имя персонажа.");
        }
        player.characterName = characterName;
      }
      if (body.sheetUrl !== undefined) {
        const reference = parseCharacterReference(body.sheetUrl, {
          isProduction,
        });
        if (
          session.board.characters.some(
            (character) =>
              character.id !== player.characterId &&
              character.id === reference.characterId,
          )
        ) {
          throw new HttpError(
            409,
            "Этот лист уже привязан к другому персонажу.",
          );
        }
        player.characterId = reference.characterId;
        player.sheetUrl = reference.sheetUrl;
      }
      if (body.role !== undefined) {
        if (!["player", "trusted"].includes(body.role)) {
          throw new HttpError(400, "Неизвестная роль игрока.");
        }
        const trusted = body.role === "trusted";
        if (Boolean(player.trusted) !== trusted) {
          player.trusted = trusted;
          accessChanged = true;
        }
      }
      if (body.avatarData) {
        const previous = player.avatarUrl;
        player.avatarUrl = await saveAvatar(session.boardId, body.avatarData);
        removeAvatar(session.boardId, previous);
      } else if (body.removeAvatar) {
        removeAvatar(session.boardId, player.avatarUrl);
        player.avatarUrl = null;
      }
      if (body.password) {
        player.passwordHash = await hashPassword(
          validatePassword(body.password),
        );
        accessChanged = true;
      }
      if (accessChanged) {
        player.authVersion += 1;
        revokeUserSessions(session.boardId, player.id);
      }
      const character = session.board.characters.find(
        (entry) => entry.id === previousCharacterId,
      );
      if (character) {
        character.id = player.characterId;
        character.name = player.characterName;
        character.sheetUrl = player.sheetUrl;
        character.avatarUrl = player.avatarUrl;
      }
      updateBoardAndEmit(session.board);
      return json(response, 200, publicPlayer(player));
    }

    const charactersMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/characters$/,
    );
    if (charactersMatch && request.method === "GET") {
      const session = requireBoardEditor(request, charactersMatch[1]);
      return json(
        response,
        200,
        session.board.characters
          .filter(
            (character) => !isPlayerCharacter(session.board, character.id),
          )
          .map(publicManagedCharacter),
      );
    }

    const characterMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/characters\/([a-zA-Z0-9_-]+)$/,
    );
    if (characterMatch && ["PATCH", "DELETE"].includes(request.method)) {
      const session = requireBoardEditor(request, characterMatch[1]);
      if (isPlayerCharacter(session.board, characterMatch[2])) {
        throw new HttpError(
          403,
          "Токен игрока настраивается в разделе управления игроками.",
        );
      }
      const character = session.board.characters.find(
        (entry) => entry.id === characterMatch[2],
      );
      if (!character) {
        throw new HttpError(404, "Персонаж не найден.");
      }
      if (request.method === "DELETE") {
        session.board.characters = session.board.characters.filter(
          (entry) => entry.id !== character.id,
        );
        removeAvatar(session.boardId, character.avatarUrl);
        updateBoardAndEmit(session.board);
        return json(response, 200, { ok: true });
      }
      const body = await readJson(request);
      if (body.name !== undefined) {
        const name = cleanText(body.name);
        if (!name) {
          throw new HttpError(400, "Укажите имя персонажа.");
        }
        character.name = name;
      }
      if (body.sheetUrl !== undefined) {
        if (body.sheetUrl === null || cleanText(body.sheetUrl) === "") {
          character.sheetUrl = null;
        } else {
          const reference = parseCharacterReference(body.sheetUrl, {
            isProduction,
          });
          if (
            session.board.characters.some(
              (entry) =>
                entry.id !== character.id && entry.id === reference.characterId,
            )
          ) {
            throw new HttpError(
              409,
              "Этот лист уже привязан к другому персонажу.",
            );
          }
          character.id = reference.characterId;
          character.sheetUrl = reference.sheetUrl;
        }
      }
      if (body.avatarData) {
        const previous = character.avatarUrl;
        character.avatarUrl = await saveAvatar(
          session.boardId,
          body.avatarData,
        );
        removeAvatar(session.boardId, previous);
      } else if (body.removeAvatar) {
        removeAvatar(session.boardId, character.avatarUrl);
        character.avatarUrl = null;
      }
      updateBoardAndEmit(session.board);
      return json(response, 200, publicManagedCharacter(character));
    }

    const assetMatch = url.pathname.match(
      /^\/api\/dnd\/assets\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+\.webp)$/,
    );
    if (assetMatch && request.method === "GET") {
      requireSession(request, assetMatch[1]);
      const file = path.join(assetDirectory, assetMatch[1], assetMatch[2]);
      if (!serveFile(response, file)) {
        throw new HttpError(404, "Изображение не найдено.");
      }
      return;
    }

    const stateMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/state$/,
    );
    if (request.method === "GET" && stateMatch) {
      const session = requireSession(request, stateMatch[1]);
      return json(response, 200, publicBoard(session.board));
    }

    const sheetMatch = url.pathname.match(
      /^\/api\/dnd\/boards\/([a-zA-Z0-9_-]+)\/sheet\/([a-zA-Z0-9_-]+)$/,
    );
    if (request.method === "GET" && sheetMatch) {
      const session = requireSession(request, sheetMatch[1]);
      const result = characterFor(session, sheetMatch[2]);
      if (result.error) {
        throw new HttpError(result.error[0], result.error[1]);
      }
      if (!result.character.sheetUrl) {
        throw new HttpError(404, "К этому токену не привязан лист.");
      }
      return json(response, 200, { url: result.character.sheetUrl });
    }

    const mockMatch = url.pathname.match(/^\/mock-sheet\/([a-zA-Z0-9_-]+)$/);
    if (!isProduction && request.method === "GET" && mockMatch) {
      return serveFile(response, path.join(here, "mock-sheet.html"))
        ? undefined
        : json(response, 404, { error: "Not found" });
    }

    const buildRoot = path.resolve(here, "../excalidraw-app/build");
    if (request.method === "GET" && existsSync(buildRoot)) {
      const requested = decodeURIComponent(url.pathname);
      const candidate = path.resolve(buildRoot, `.${requested}`);
      if (
        candidate.startsWith(`${buildRoot}${path.sep}`) &&
        serveFile(response, candidate)
      ) {
        return;
      }
      if (serveFile(response, path.join(buildRoot, "index.html"))) {
        return;
      }
    }
    return json(response, 404, { error: "Not found" });
  } catch (error) {
    const status = error.status || (error instanceof SyntaxError ? 400 : 400);
    if (!error.status) {
      console.error(error);
    }
    return json(response, status, {
      error: error.message || "Некорректный запрос",
    });
  }
});

io = new Server(httpServer, {
  cors: { origin: false },
  maxHttpBufferSize: 5 * 1024 * 1024,
});

io.use((socket, next) => {
  try {
    requireSameOrigin(socket.request);
    const session = getSession(socket.request.headers);
    if (!session || session.account.mustChangePassword) {
      return next(new Error("unauthorized"));
    }
    socket.data.session = session;
    socket.data.channel =
      socket.handshake.auth?.channel === "dnd" ? "dnd" : "scene";
    next();
  } catch (error) {
    next(error);
  }
});

const acknowledge = (callback, result) => {
  if (typeof callback === "function") {
    callback(result);
  }
};

io.on("connection", (socket) => {
  const session = socket.data.session;
  socket.emit("init-room");

  socket.on("join-room", (boardId) => {
    if (boardId !== session.boardId) {
      return;
    }
    const channelRoom = `${socket.data.channel}:${boardId}`;
    socket.join(channelRoom);
    if (socket.data.channel === "dnd") {
      socket.emit("dnd:state", publicBoard(session.board));
      return;
    }
    const clients = io.sockets.adapter.rooms.get(channelRoom);
    const scene = session.board.scene;
    if (scene) {
      socket.emit(
        "client-broadcast",
        Buffer.from(scene.data, "base64"),
        new Uint8Array(scene.iv),
      );
    } else if (clients?.size === 1) {
      socket.emit("first-in-room");
    } else {
      socket.to(channelRoom).emit("new-user", socket.id);
    }
    io.to(channelRoom).emit("room-user-change", [...(clients || [])]);
  });

  socket.on("server-broadcast", (boardId, encrypted, iv) => {
    if (
      boardId !== session.boardId ||
      !canEditBoard(session) ||
      !encrypted ||
      !iv
    ) {
      socket.emit("dnd:error", {
        message: "Изменять сцену могут только мастер и доверенные игроки",
      });
      return;
    }
    session.board.scene = {
      data: Buffer.from(encrypted).toString("base64"),
      iv: Array.from(iv),
    };
    persist();
    socket.to(`scene:${boardId}`).emit("client-broadcast", encrypted, iv);
  });

  socket.on("server-volatile-broadcast", (boardId, encrypted, iv) => {
    if (
      boardId === session.boardId &&
      canEditBoard(session) &&
      encrypted &&
      iv
    ) {
      socket.to(`scene:${boardId}`).emit("client-broadcast", encrypted, iv);
    }
  });

  socket.on("dnd:token:move", (payload, callback) => {
    const result = characterFor(session, payload?.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > 100000 ||
      Math.abs(y) > 100000
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Некорректные координаты",
        status: 400,
      });
    }
    result.character.x = x;
    result.character.y = y;
    updateBoardAndEmit(result.board);
    acknowledge(callback, { ok: true, revision: result.board.revision });
  });

  socket.on("dnd:token:add", (payload, callback) => {
    if (!canEditBoard(session)) {
      return acknowledge(callback, {
        ok: false,
        error: "Добавлять персонажей могут только мастер и доверенные игроки",
        status: 403,
      });
    }
    const id = `character-${randomUUID().slice(0, 8)}`;
    let defaultX = 240;
    const defaultY = 220;
    while (
      session.board.characters.some(
        (entry) => Math.hypot(entry.x - defaultX, entry.y - defaultY) < 140,
      )
    ) {
      defaultX += 140;
    }
    session.board.characters.push({
      id,
      name: cleanText(payload?.name || "Новый персонаж") || "Новый персонаж",
      x: Number.isFinite(payload?.x) ? payload.x : defaultX,
      y: Number.isFinite(payload?.y) ? payload.y : defaultY,
      color: "#7d5c88",
      avatarUrl: null,
      health: { current: 10, max: 10, temp: 0 },
      sheetUrl: null,
    });
    updateBoardAndEmit(session.board);
    acknowledge(callback, { ok: true, characterId: id });
  });

  socket.on("dnd:sheet:open", (payload, callback) => {
    const result = characterFor(session, payload?.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    if (!result.character.sheetUrl) {
      return acknowledge(callback, {
        ok: false,
        error: "К этому токену не привязан лист",
        status: 404,
      });
    }
    acknowledge(callback, { ok: true, url: result.character.sheetUrl });
  });

  const receiveSheetEvent = (type, payload, callback) => {
    if (
      session.role === "gm" ||
      !payload ||
      typeof payload !== "object" ||
      payload.characterId !== session.account.characterId
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Событие принимается только от владельца листа",
        status: 403,
      });
    }
    const result = characterFor(session, payload.characterId);
    if (result.error) {
      return acknowledge(callback, {
        ok: false,
        error: result.error[1],
        status: result.error[0],
      });
    }
    const { fingerprint: suppliedFingerprint, ...eventPayload } = payload;
    const fingerprint = fingerprintOf(eventPayload);
    if (
      suppliedFingerprint !== fingerprint ||
      !/^[a-f0-9]{64}$/.test(String(suppliedFingerprint))
    ) {
      return acknowledge(callback, {
        ok: false,
        error: "Некорректный fingerprint",
        status: 400,
      });
    }
    const board = result.board;
    const key = `${type}:${payload.characterId}:${fingerprint}`;
    if (board.fingerprints[key]) {
      return acknowledge(callback, { ok: true, duplicate: true });
    }
    if (type === "health") {
      const current = Number(payload.current);
      const max = Number(payload.max);
      const temp = Number(payload.temp);
      if (
        ![current, max, temp].every(Number.isFinite) ||
        max < 0 ||
        current < 0 ||
        temp < 0
      ) {
        return acknowledge(callback, {
          ok: false,
          error: "Некорректные HP",
          status: 400,
        });
      }
      result.character.health = { current, max, temp };
    } else {
      const title = cleanText(payload.title || "Бросок", 160);
      board.chat.push({
        id: randomUUID(),
        characterId: payload.characterId,
        characterName: cleanText(
          payload.characterName || result.character.name,
        ),
        kind: "roll",
        title,
        rolls: [
          {
            title,
            formula: cleanText(payload.formula || "", 500),
            breakdown: cleanText(payload.breakdown || "", 500),
            total: cleanText(payload.total || "", 80),
          },
        ],
        timestamp: Number(payload.timestamp) || Date.now(),
      });
      board.chat = board.chat.slice(-200);
    }
    board.fingerprints[key] = Date.now();
    const fingerprintEntries = Object.entries(board.fingerprints);
    if (fingerprintEntries.length > 5000) {
      board.fingerprints = Object.fromEntries(fingerprintEntries.slice(-4000));
    }
    updateBoardAndEmit(board);
    acknowledge(callback, { ok: true, revision: board.revision });
  };

  socket.on("dnd:health", (payload, callback) =>
    receiveSheetEvent("health", payload, callback),
  );
  socket.on("dnd:roll", (payload, callback) =>
    receiveSheetEvent("roll", payload, callback),
  );

  socket.on("disconnect", () => {
    const channelRoom = `${socket.data.channel}:${session.boardId}`;
    const clients = io.sockets.adapter.rooms.get(channelRoom);
    io.to(channelRoom).emit("room-user-change", [...(clients || [])]);
  });
});

lssIntegration.restore();

httpServer.listen(port, host, () => {
  console.log(`DnD server listening on http://${host}:${port}`);
});
