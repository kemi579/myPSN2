# Быстрый старт myPSN2

## 1. Запуск сервера

Нужен Node.js 22.5+ (рекомендуется 24+) и npm.

```sh
npm install
npm start
```

Сервер слушает `0.0.0.0:9443` (переопределяется `MYPSN_HOST`, `MYPSN_PORT`):

- **Панель myPSN2:** `http://<хост>:9443/mypsn/`
- **Компаньон (из базы):** `http://<хост>:9443/freedom/`
- **TV-интерфейс:** `http://<хост>:9443/freedom/console/`
- **Здоровье:** `http://<хост>:9443/mypsn/health`

При первом запуске в `./data/` создаются `freedom.sqlite` (ядро) и `mypsn2.sqlite`
(организации и узлы), а в `./logs/` — `requests.jsonl`.

Конфигурация: скопируйте `.env.example` в `.env` и запускайте
`node --env-file=.env src/server.mjs`. **Никогда не коммитьте `.env`.**

```sh
cp .env.example .env
node --env-file=.env src/server.mjs
```

## 2. Первый аккаунт и организация

В панели `/mypsn/` нажмите «Создать аккаунт» (Online ID 3–16 латинских букв/цифр/`_`/`-`,
пароль от 10 символов) либо через API:

```sh
curl -X POST http://127.0.0.1:9443/freedom/api/register \
  -H 'Content-Type: application/json' \
  -d '{"onlineId":"MyFirstPS5","password":"SuperSecretPassword123!"}'
```

В ответе будет `token` (сессия). Используйте его для создания организации и узла:

```sh
TOKEN="<token из ответа>"

curl -X POST http://127.0.0.1:9443/mypsn/api/organizations \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Orion Division","region":"KZ","description":"Корпоративная сеть"}'

curl -X POST http://127.0.0.1:9443/mypsn/api/organizations/orion-division/nodes \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Almaty Game Node","kind":"game","endpoint":"https://game.orion.example","region":"KZ","status":"online"}'

curl 'http://127.0.0.1:9443/mypsn/api/discovery?status=online&kind=game'
```

## 3. Проверки

```sh
npm test             # 12 тестов myPSN2 + 83 теста ядра Freedom
npm run test:core    # только интеграционные тесты myPSN2
npm run test:upstream# только тесты базы
npm run check:vendor # сверка импортированных файлов с upstream-манифестом
```

## 4. Для подключения PS5

Локальный HTTP достаточен только для разработки. Консоли нужен **валидный HTTPS/WSS** на своём
домене и прокси (пример `vendor/freedom-network/deploy/examples/nginx-single.conf`).

В upstream нет одного `boot.bin`: для входа нужны два компонента:

- native **Sign In** title → `eboot.bin` / `.ffpfsc`, создаёт аккаунт на вашем сервере;
- resident **ELF** → импортирует сессию в системный профиль консоли.

myPSN2 добавила генерацию своих ассетов и CI для обоих путей. Команды и настройки
GitHub Actions — в [CONSOLE.md](CONSOLE.md). Для целевого стека **PS5 14.40 +
ElNino + ShadowMount+** читайте также [PS5-14.40.md](PS5-14.40.md): публичные
офсеты kernel/ShellCore/WebKit различаются, а resident-патчи upstream всё ещё
привязаны к 13.60. Кратко для native title:

```sh
export MYPSN2_HOST=psn.mypsn2.example.org
export MYPSN2_TITLE_ID=PPSA12345  # свой title ID
bash tools/console/stage-title.sh
```

Для payload нужен `zig`, `PS5_PAYLOAD_SDK` и ваш локальный `auth_dat.private.h`;
публичный снимок upstream такого шаблона не содержит. `FREEDOM_HOST`, hostname в
сборке клиентов и TLS-сертификат должны совпадать. Без payload и поддерживаемого
homebrew-загрузчика один `eboot.bin` не гарантирует появление аккаунта в системе.

Оригинальные руководства — в `vendor/freedom-network/docs/`, разбор архитектуры —
в [ARCHITECTURE.md](ARCHITECTURE.md).
