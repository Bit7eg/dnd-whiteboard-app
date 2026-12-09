## DnD Whiteboard / Long Story Short

Этот форк добавляет самостоятельно хостимый D&D-контур поверх Excalidraw: серверно авторизованные токены, HP, листы игроков, чат бросков и persistent offline outbox. Обычная сцена по-прежнему передаётся в зашифрованном виде; сервер хранит её непрозрачные снимки и не имеет ключа расшифровки.

### Локальный запуск

Требуется Node.js 22.13+.

```bash
npx --yes pnpm@11.28.12 install
npm run dev -- --host 127.0.0.1 --port 3000
```

Откройте `http://127.0.0.1:3000`. В development автоматически создаётся доска `demo`: мастер входит с логином `Gamemaster` и паролем `gm-key`, игрок — с логином `player` и паролем `player-key`. API слушает порт `3001`, Vite проксирует к нему `/api`, `/mock-sheet` и `/socket.io`.

### Доски и доступ

- Каждая доска имеет собственных участников, персонажей, чат и независимую сцену. Для входа нужны название доски, логин и пароль; публичного списка досок нет.
- Владелец сервера создаёт доски на `http://127.0.0.1:3000/owner` в development и на `http://127.0.0.1:3001/owner` в production. Owner API принимает только loopback-подключения и отдельный `DND_OWNER_KEY`; внешние запросы через reverse proxy отклоняются.
- При создании владелец задаёт временный пароль `Gamemaster`. Мастер обязан заменить его при первом входе. Владелец может позже сбросить пароль мастера через ту же панель, но не может прочитать текущий пароль.
- Мастер управляет участниками кнопкой «Игроки»: задаёт логин, начальный пароль, имя персонажа, ссылку на цифровой лист Long Story Short и изображение токена. Пароль показывается мастеру только при создании или сбросе; в хранилище остаются только `scrypt`-хеши.
- Смена пароля и удаление игрока отзывают его HTTP- и Socket.IO-сессии. Сессии используют `HttpOnly` cookie с `SameSite=Strict` (и `Secure` в production), а не токены в browser storage.
- PNG, JPEG и WebP до 4 МБ перекодируются в WebP 256×256. Файлы доступны только участникам соответствующей доски.

### Character API Long Story Short

После выдачи `client_id` задайте `DND_LSS_CLIENT_ID` в `.env.production.local` и перезапустите сервер. Мастер открывает «Игроки» → «Подключить LSS» и подтверждает доступ через OAuth Authorization Code + PKCE. Зарегистрированный callback — `https://inkandroll.ru/lss/callback/`; запрашивается только право `room:read`.

Сервер хранит access/refresh-токены в AES-256-GCM-шифрованном виде, сериализует ротацию и открывает один SSE-поток на комнату. HP, открытые ручные броски и броски заклинаний распространяются участникам доски через существующий DnD Socket.IO. Повторные события LSS отбрасываются по ID. Пока Character API привязан к доске, iframe SDK не дублирует эти события; для открытия и редактирования листа iframe сохраняется.

Мастер получает шестизначный код комнаты в панели «Игроки». Игрок нажимает портрет в своём листе LSS, выбирает «Комната» и вводит код. Для передачи бросков в комнате листа должна быть включена настройка «Отправлять сообщения». Игрокам не нужны OAuth-токены API.

### Self-hosted production: `inkandroll.ru`

```bash
npx --yes pnpm@11.28.12 build:app:docker
npm run start:selfhosted
```

`start:selfhosted` запускает production API и локальный Caddy одной командой. Node слушает только `127.0.0.1:3001`; Caddy раздаёт приложение по HTTPS и автоматически запрашивает сертификат. Для получения сертификата DNS `inkandroll.ru` должен указывать на внешний IP устройства, а входящие TCP-порты `80` и `443` должны быть доступны снаружи.

Локальные секреты находятся в `.env.production.local`, который игнорируется Git. Пример всех параметров — `selfhosted.config.example`. Обязательные настройки:

- `DND_OWNER_KEY` — длинный случайный ключ локального владельца сервера; также используется для получения ключа шифрования OAuth-токенов LSS;
- `DND_LSS_CLIENT_ID` — выданный LSS идентификатор OAuth-приложения (до его получения оставьте пустым);
- `DND_DATA_FILE` — persistent JSON-хранилище независимых досок;
- `DND_ASSET_DIR` — защищённые изображения токенов;
- `DND_API_HOST=127.0.0.1` и `DND_API_PORT=3001` — внутренний адрес API за Caddy.

Старые `DND_GM_KEY`, `DND_PLAYER_KEY`, `DND_COLLAB_KEY` и `DND_PLAYER_CHARACTER_ID` нужны только для однократной миграции прежнего формата `rooms`. Для новой установки они не требуются: мастер сам добавляет игроков и их листы, а ключ шифрования каждой доски создаётся автоматически.

Caddy хранит сертификаты в `tools/caddy`, а доски и изображения — в `server/data`; обе директории игнорируются Git. Production без `DND_OWNER_KEY` не стартует, а mock-листы в нём запрещены. Для встраивания живого листа origin `https://inkandroll.ru` дополнительно должен быть добавлен в whitelist Long Story Short.

### Проверка

```bash
npx playwright install chromium
npx --yes pnpm@11.28.12 exec tsc --noEmit
npm run test:dnd
```

Первый E2E поднимает изолированные API и Vite, запускает мастера и игрока в двух процессах Chromium и проверяет рисование, перемещение, запреты доступа, лист, HP, дедупликацию бросков, reload и offline outbox. Второй проверяет создание досок через owner UI, смену и сброс паролей, отзыв сессий, форматы изображений, защищённые avatars, изоляцию HTTP/Socket.IO/сцен между досками, отсутствие открытых секретов в хранилище и rate limit. Третий поднимает изолированный Character API и проверяет OAuth/PKCE, ротацию токена после HTTP 401, SSE и переподключение, HP и броски в двух браузерах, дедупликацию с iframe SDK, броски заклинаний, запрет управления подключением игроку и отсутствие открытых OAuth-токенов в хранилище. Это app-owned проверки, а не независимый судья.

Локальный mock-лист использует протокол `@longstoryshort/vtt-sdk` `0.9.0`, а Character API проверяется изолированным OAuth/SSE-стендом. Живая интеграция с Long Story Short дополнительно требует whitelist для origin, выданного `client_id` и отдельной проверки с реальными аккаунтами; она не подтверждается этими тестами. Самостоятельное хранение изображений, добавленных инструментами рисования Excalidraw, в этот срез не входит — отдельно сохраняются только изображения токенов игроков.

---

<p align="center">
  <a href="https://excalidraw.com" target="_blank" rel="noopener">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
      <img alt="Excalidraw whiteboard: hand-drawn like diagrams, real-time collaboration, end-to-end encrypted, free and open source" src=".github/assets/banner-light.png" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://excalidraw.com"><b>Excalidraw Editor</b></a> ·
  <a href="https://plus.excalidraw.com/docs/sdk">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@excalidraw/excalidraw">npm</a> ·
  <a href="https://plus.excalidraw.com/blog">Blog</a> ·
  <a href="https://plus.excalidraw.com">Excalidraw+</a>
</p>

<p align="center">
  <a href="https://github.com/excalidraw/excalidraw/blob/master/LICENSE">
    <img alt="Excalidraw is released under the MIT license." src="https://img.shields.io/badge/license-MIT-blue.svg"  /></a>
  <a href="https://www.npmjs.com/package/@excalidraw/excalidraw">
    <img alt="npm downloads/month" src="https://img.shields.io/npm/dm/@excalidraw/excalidraw"  /></a>
  <a href="https://plus.excalidraw.com/docs/sdk/contributing">
    <img alt="PRs welcome!" src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat"  /></a>
  <a href="https://discord.gg/UexuTaE">
    <img alt="Chat on Discord" src="https://img.shields.io/discord/723672430744174682?color=738ad6&label=Chat%20on%20Discord&logo=discord&logoColor=ffffff&widget=false"/></a>
  <a href="https://deepwiki.com/excalidraw/excalidraw">
    <img alt="Ask DeepWiki" src="https://deepwiki.com/badge.svg" /></a>
  <a href="https://twitter.com/excalidraw">
    <img alt="Follow Excalidraw on Twitter" src="https://img.shields.io/twitter/follow/excalidraw.svg?label=follow+@excalidraw&style=social&logo=twitter"/></a>
</p>

An open source virtual whiteboard with a hand-drawn style, collaborative and end-to-end encrypted. Sketch diagrams, wireframes or whatever you like at [excalidraw.com](https://excalidraw.com), or embed the editor in your own app with the [`@excalidraw/excalidraw`](https://www.npmjs.com/package/@excalidraw/excalidraw) React component.

## Features

The Excalidraw editor (npm package) supports:

- 💯 **Free and open source**: MIT licensed.
- 🎨 **Infinite canvas**: zoom and pan without running out of room, with a minimap to find your way around.
- ✍️ **Hand-drawn style**: shapes, arrows and text that look sketched, with a choice of fonts, in light or dark mode.
- ⚒️ **Wide range of tools**: rectangle, diamond, ellipse, arrow, line, free-draw, text, sticky notes, frames, web embeds, laser pointer, eraser and more.
- ➡️ **Arrows that follow your shapes**: arrow binding, labeled arrows and elbow arrows.
- 🔀 **Flowcharts from the keyboard**: Ctrl/Cmd+arrow keys add the next node, Alt+arrow keys move between nodes.
- 🧜 **Mermaid diagrams**: paste a Mermaid definition and get shapes you can keep editing, with [Mermaid to Excalidraw](https://github.com/excalidraw/mermaid-to-excalidraw).
- 📊 **Charts**: paste spreadsheet data and get a bar, line or radar chart.
- 📷 **Images and shape libraries**: drop in images and crop them, and reuse shapes from [public libraries](https://libraries.excalidraw.com) or your own.
- 🔍 **Command palette and search**: run any action, or find text in the scene, from the keyboard.
- 🖼️ **Export to PNG, SVG and clipboard**: or save the drawing as an `.excalidraw` JSON file, an open format.
- 🌐 **Localization (i18n)**: translated by the community.
- 🏗️ **Customizable**: props, an imperative API and UI you can extend when you embed it.

## Excalidraw.com

The app hosted at [excalidraw.com](https://excalidraw.com) is a minimal showcase of what you can build with Excalidraw. Its [source code](https://github.com/excalidraw/excalidraw/tree/master/excalidraw-app) is part of this repository as well, and the app features:

- 📡 **PWA support**: works offline.
- 🤼 **Real-time collaboration**: draw together in the same scene.
- 🔒 **End-to-end encryption**: the server can't read what you draw.
- 💾 **Local-first**: autosaves to the browser.
- 🔗 **Shareable links**: export to a read-only link you can share with others.
- ✨ **Generative AI**: text to diagram and wireframe to code.

We'll be adding these features as drop-in plugins for the npm package in the future.

## Quick start

**Note:** the following instructions are for installing the Excalidraw [npm package](https://www.npmjs.com/package/@excalidraw/excalidraw) when integrating Excalidraw into your own app. To run the repository locally for development, please refer to our [Development Guide](https://plus.excalidraw.com/docs/sdk/development).

Use `npm`, `yarn` or `pnpm` to install the package.

```bash
npm install react react-dom @excalidraw/excalidraw
# or
yarn add react react-dom @excalidraw/excalidraw
# or
pnpm add react react-dom @excalidraw/excalidraw
```

To try unreleased changes, use `@excalidraw/excalidraw@next`.

```tsx
import { Excalidraw } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";

export default function App() {
  return (
    <div style={{ height: "100vh" }}>
      <Excalidraw />
    </div>
  );
}
```

Excalidraw fills its parent, so the parent needs a height. See [installation](https://plus.excalidraw.com/docs/sdk/excalidraw/installation) and [integration](https://plus.excalidraw.com/docs/sdk/excalidraw/integration) for Next.js and other setups.

## Excalidraw+

[Excalidraw+](https://plus.excalidraw.com) is the hosted workspace for teams, built on this editor. Using it also supports the open source project. On top of everything above, you get:

- ☁️ **Unlimited scenes, saved to the cloud**: organized in collections, with a dashboard to find them again.
- 👥 **Team workspaces**: access management, sharing with edit or view rights, read-only links and embeds.
- 💬 **Comments, voice hangouts and screensharing**: discuss a scene where you draw it.
- 🎞️ **Presentations**: turn frames into slides, present them live and export them to PDF or PPTX.
- ✨ **More AI**: 100 requests a day for text to diagram and wireframe to code, or bring your own key.
- 🤖 **MCP server and REST API**: let AI agents and scripts read and edit your scenes. See the [MCP](https://plus.excalidraw.com/docs/mcp) and [API](https://plus.excalidraw.com/docs/api) docs.
- 🔌 **Integrations**: bring your scenes into the tools your team already works in.
- 🏢 **Enterprise ready**: SSO (SAML or OIDC), admin controls for sharing and AI, and audit logs.
- 🔐 **Security**: two-factor authentication that admins can require of every member, encryption at rest and in transit, daily backups and SOC 2 Type 2. See [security and compliance](https://plus.excalidraw.com/security-and-compliance).

**[Try Excalidraw+ free for 14 days](https://plus.excalidraw.com)** · [Pricing](https://plus.excalidraw.com/pricing)

## Excalidraw CLI

The [Excalidraw CLI](https://github.com/excalidraw/cli) brings Excalidraw to your terminal, scripts and AI agents. It renders drawings and converts Mermaid diagrams on your computer, free and without an account:

```bash
npx @excalidraw/cli render drawing.excalidraw --out drawing.png
npx @excalidraw/cli mermaid flow.mmd --out flow.excalidraw
```

Log in to Excalidraw+ and it manages your workspace too: scenes, collections, share links and presentations. `excalidraw mcp` gives AI agents the Excalidraw+ drawing tools through the same login. See the [CLI docs](https://plus.excalidraw.com/docs/cli).

## Documentation

📚 **[plus.excalidraw.com/docs/sdk](https://plus.excalidraw.com/docs/sdk)**

- [Installation](https://plus.excalidraw.com/docs/sdk/excalidraw/installation) and [integration](https://plus.excalidraw.com/docs/sdk/excalidraw/integration)
- [API: props, methods and utilities](https://plus.excalidraw.com/docs/sdk/excalidraw/api)
- [Customizing styles](https://plus.excalidraw.com/docs/sdk/excalidraw/customizing-styles)
- [FAQ](https://plus.excalidraw.com/docs/sdk/excalidraw/faq)
- [Self-hosting the open source editor](https://plus.excalidraw.com/docs/self-hosting/excalidraw-open-source-selfhosting)
- [Development](https://plus.excalidraw.com/docs/sdk/development) and [the codebase](https://plus.excalidraw.com/docs/sdk/codebase/json-schema)

## Contributing

- Missing something or found a bug? [Report here](https://github.com/excalidraw/excalidraw/issues).
- Want to contribute? Check out our [contribution guide](https://plus.excalidraw.com/docs/sdk/contributing) or let us know on [Discord](https://discord.gg/UexuTaE).
- Want to help with translations? See the [translation guide](https://plus.excalidraw.com/docs/sdk/contributing#translating).

## Integrations

- [npm package](https://www.npmjs.com/package/@excalidraw/excalidraw)
- [Excalidraw CLI](https://github.com/excalidraw/cli)
- [Mermaid to Excalidraw](https://github.com/excalidraw/mermaid-to-excalidraw)
- [Excalidraw MCP](https://github.com/excalidraw/excalidraw-mcp)
- [VScode extension](https://marketplace.visualstudio.com/items?itemName=pomdtr.excalidraw-editor)

## Who's integrating Excalidraw

[Google Cloud](https://googlecloudcheatsheet.withgoogle.com/architecture) • [Meta](https://meta.com/) • [CodeSandbox](https://codesandbox.io/) • [Obsidian Excalidraw](https://github.com/zsviczian/obsidian-excalidraw-plugin) • [Replit](https://replit.com/) • [Slite](https://slite.com/) • [Notion](https://notion.so/) • [HackerRank](https://www.hackerrank.com/) • and many others

## Sponsors & support

If you like the project, you can become a sponsor at [Open Collective](https://opencollective.com/excalidraw) or use [Excalidraw+](https://plus.excalidraw.com/).

## Thank you for supporting Excalidraw

[<img src="https://opencollective.com/excalidraw/tiers/sponsors/0/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/0/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/1/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/1/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/2/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/2/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/3/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/3/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/4/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/4/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/5/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/5/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/6/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/6/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/7/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/7/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/8/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/8/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/9/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/9/website) [<img src="https://opencollective.com/excalidraw/tiers/sponsors/10/avatar.svg?avatarHeight=120"/>](https://opencollective.com/excalidraw/tiers/sponsors/10/website)

<a href="https://opencollective.com/excalidraw#category-CONTRIBUTE" target="_blank"><img src="https://opencollective.com/excalidraw/tiers/backers.svg?avatarHeight=32"/></a>

Last but not least, we're thankful to these companies for offering their services for free:

[![Vercel](./.github/assets/vercel.svg)](https://vercel.com) [![Sentry](./.github/assets/sentry.svg)](https://sentry.io) [![Crowdin](./.github/assets/crowdin.svg)](https://crowdin.com)
