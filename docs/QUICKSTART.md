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
npm test             # 3 теста myPSN2 + 83 теста ядра Freedom
npm run test:core    # только интеграционные тесты myPSN2
npm run test:upstream# только тесты базы
npm run check:vendor # сверка импортированных файлов с upstream-манифестом
```

## 4. Для подключения PS5 (позже)

Локальный HTTP достаточен только для разработки. Консоли нужен **валидный HTTPS/WSS** на своём
домене, прокси (пример `vendor/freedom-network/deploy/examples/nginx-single.conf`) и
собранные клиентские компоненты:

- `client-native/` — нативный тайтл входа (нужны свои ассеты и инструменты сборки);
- `client-elf/` — единый ELF (в публичном снимке отсутствует шаблон активации);
- `F_HOST` в `vendor/freedom-network/server/npshell.mjs` и константы в клиентах должны
  указывать на один и тот же публичный hostname.

Подробный разбор и план — в [ARCHITECTURE.md](ARCHITECTURE.md), оригинальные руководства —
в `vendor/freedom-network/docs/`.
