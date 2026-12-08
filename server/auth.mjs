import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

export const normalizeName = (value) =>
  String(value || "")
    .trim()
    .normalize("NFKC")
    .toLocaleLowerCase("ru-RU");

export const cleanText = (value, maximum = 80) =>
  String(value || "")
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, maximum);

export const validateBoardName = (value) => {
  const name = cleanText(value);
  if (name.length < 2 || name.length > 80) {
    throw new Error("Название доски должно содержать от 2 до 80 символов.");
  }
  return name;
};

export const validateLogin = (value, { allowGamemaster = false } = {}) => {
  const login = cleanText(value, 32);
  if (
    login.length < 3 ||
    login.length > 32 ||
    !/^[\p{L}\p{N}_.-]+$/u.test(login)
  ) {
    throw new Error(
      "Логин должен содержать 3–32 буквы или цифры; допустимы также _, - и точка.",
    );
  }
  if (!allowGamemaster && normalizeName(login) === "gamemaster") {
    throw new Error("Логин Gamemaster зарезервирован для мастера.");
  }
  return login;
};

export const validatePassword = (value) => {
  const password = String(value || "");
  if (password.length < 10 || password.length > 128 || !password.trim()) {
    throw new Error("Пароль должен содержать от 10 до 128 символов.");
  }
  return password;
};

export const hashPassword = async (password) => {
  const salt = randomBytes(16);
  const hash = await scryptAsync(String(password), salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
};

export const verifyPassword = async (password, encoded) => {
  try {
    const [algorithm, n, r, p, salt, expected] = String(encoded).split("$");
    if (algorithm !== "scrypt") {
      return false;
    }
    const expectedBuffer = Buffer.from(expected, "base64url");
    const actual = await scryptAsync(
      String(password),
      Buffer.from(salt, "base64url"),
      KEY_LENGTH,
      {
        N: Number(n),
        r: Number(r),
        p: Number(p),
        maxmem: 64 * 1024 * 1024,
      },
    );
    return (
      actual.length === expectedBuffer.length &&
      timingSafeEqual(actual, expectedBuffer)
    );
  } catch {
    return false;
  }
};

export const newSecret = (bytes = 32) =>
  randomBytes(bytes).toString("base64url");

export const parseCharacterReference = (value, { isProduction }) => {
  const raw = String(value || "").trim();
  if (!raw) {
    throw new Error("Укажите ссылку на лист персонажа.");
  }
  const url = new URL(raw, "http://mock.local");
  const mockMatch = url.pathname.match(/^\/mock-sheet\/([a-zA-Z0-9_-]+)\/?$/);
  if (!isProduction && mockMatch) {
    return {
      characterId: mockMatch[1],
      sheetUrl: `/mock-sheet/${mockMatch[1]}`,
    };
  }
  const match = url.pathname.match(
    /^\/(?:iframe\/)?characters\/digital\/([a-zA-Z0-9_-]+)\/?$/,
  );
  if (
    url.protocol !== "https:" ||
    url.hostname !== "longstoryshort.app" ||
    url.username ||
    url.password ||
    !match
  ) {
    throw new Error(
      "Ожидается HTTPS-ссылка Long Story Short на цифровой лист персонажа.",
    );
  }
  return {
    characterId: match[1],
    sheetUrl: `https://longstoryshort.app/iframe/characters/digital/${match[1]}/`,
  };
};
