# Консольная сборка myPSN2

В публичном `freedom-network` нет отдельного файла `boot.bin`. Там два разных
консольных артефакта, и оба нужны для полного сценария входа:

| Артефакт | Что делает | Где собирается |
| --- | --- | --- |
| Нативный тайтл **Sign In** | Рисует меню на домашнем экране, принимает Online ID/пароль/инвайт и вызывает `/freedom/api/console/register` или `/freedom/api/console/login`. После успеха записывает сессию в `/download0/freedom/users/<local-user>/`. | `client-native/tools/build.sh` → `dist/<titleId>/eboot.bin` и `.ffpfsc` |
| Резидентный payload ELF | Импортирует записанную сессию в системные файлы пользователя (`/data/freedom/...`) и патчит сетевые запросы консоли. Точка входа — `freedom_community.c`. | `client-elf/build_community.sh` → `build/freedom_community_candidate.elf` |

Поэтому **одного `eboot.bin` недостаточно**: он создаёт аккаунт на сервере и
связывает его с локальным пользователем, но для появления аккаунта в системном
профиле нужен также payload и поддерживаемый homebrew-загрузчик/монтирование титла.
Универсального installer в снимке upstream нет.

## GitHub Actions

В репозитории уже есть три workflow:

- `.github/workflows/backend.yml` — тесты сервера и проверка vendor-снимка;
- `.github/workflows/console-title.yml` — генерация собственных ассетов,
  branding, компиляция `eboot.bin` и сборка `.ffpfsc`;
- `.github/workflows/console-payload.yml` — ручная сборка resident ELF.

### Native title

Workflow запускается на PR/push и вручную. Для боевой сборки задайте repository
variables:

```text
MYPSN2_HOST=psn.mypsn2.example.org
MYPSN2_TITLE_ID=PPSA12345
MYPSN2_TITLE_NAME=myPSN2 Sign In
MYPSN2_NAME=myPSN2
MYPSN2_CONTENT_VERSION=01.000.000  # опционально, для release-тега
```

`PPSA12345` здесь пример: используйте title ID, который вы владеете и которыми
можете управлять. Title ID должен быть согласован между нативным тайтлом и
payload. Для release-тега также установите `MYPSN2_HOST` и собственный
`MYPSN2_TITLE_ID`; тег должен точно совпадать с `MYPSN2_CONTENT_VERSION`
(по умолчанию `01.000.000`, то же значение в `contentVersion` upstream).

Artifact содержит полный title folder, а не только `eboot.bin`:

```text
<titleId>.ffpfsc
<titleId>/eboot.bin
<titleId>/sce_sys/param.json
<titleId>/sce_sys/icon0.png
<titleId>/sce_module/libc.prx
<titleId>/assets/login.tiled.deflate
<titleId>/assets/register.tiled.deflate
<titleId>/assets/font.bin
SHA256SUMS
```

Для установки нужен полный folder или образ, поддерживаемый твоим loader. Одного
`eboot.bin` через USB недостаточно: PS5 не регистрирует и не монтирует титл автоматически.

### Resident payload

`client-elf/auth_dat.h` в публичном снимке намеренно содержит `#error`.
Upstream удалил opaque activation template; myPSN2 не выдумывает его байты и не
коммитит чужие учётные данные. Для ручного workflow нужен один из secrets:

- `PS5_AUTH_DAT_PRIVATE_H` — base64 всего локального C-заголовка;
- `PS5_AUTH_DAT_PRIVATE_H_TEXT` — текст заголовка.

Заголовок должен определять `auth_dat` и принадлежать вашей локальной
активации. Без него workflow остановится с понятной ошибкой. Также нужны
`MYPSN2_HOST`, необязательный `MYPSN2_HOST_IP` и согласованный
`MYPSN2_TITLE_ID`.

## Локальная сборка

Native title:

```sh
export MYPSN2_HOST=psn.mypsn2.example.org
export MYPSN2_TITLE_ID=PPSA12345
bash tools/console/stage-title.sh
# build/client-native/dist/PPSA12345/eboot.bin
# build/client-native/dist/PPSA12345.ffpfsc
```

Скрипт копирует component в игнорируемый `build/`, не меняет `vendor/`.
Ассеты (`icon0.png`, `login.tiled.deflate`, `register.tiled.deflate`,
`font.bin`) генерируются заново из `tools/console/`; их не нужно коммитить.
По умолчанию используется DejaVu Sans, либо задайте `MYPSN2_FONT` на TTF,
который у вас есть правом распространять. Зависимость генератора фиксирована в
`tools/console/requirements.txt` (`python3 -m pip install -r ...`).

Payload:

```sh
export MYPSN2_HOST=psn.mypsn2.example.org
export MYPSN2_HOST_IP=203.0.113.10
export PS5_PAYLOAD_SDK=/opt/ps5-payload-sdk
# zig должен быть в PATH; auth_dat.private.h — локальный приватный input
export PS5_AUTH_DAT_PRIVATE_H="$PWD/auth_dat.private.h"
bash tools/console/stage-payload.sh
# build/payload/build/freedom_community_candidate.elf
```

`client-elf/freedom_community.c` в upstream рассчитан на firmware **13.60**.
Hermes URL-патч upstream поддерживает только hostname ровно **22 символа**.
Для другого домена `brand.py` отключает только этот патч (`hermesPatch=0`),
а остальные endpoint-замены остаются включёнными; это ограничение нужно учитывать
при проверке RNPS/Hermes сценариев. Нативный тайтл upstream проверен на 6.02 и
12.70, но изменения myPSN2 ещё не проверены на железе. Не используйте payload
как универсальный установщик.

## Сервер и TLS

Консольный hostname должен совпадать в трёх местах:

1. `MYPSN2_HOST` при сборке native title и payload;
2. `FREEDOM_HOST=psn.mypsn2.example.org` у сервера (`server/npshell.mjs`);
3. DNS и TLS-сертификат публичного эндпоинта.

Сервер нужен с HTTPS/WSS через reverse proxy; локальный HTTP только для
разработки. Пример proxy —
`vendor/freedom-network/deploy/examples/nginx-single.conf`.

```sh
cp .env.example .env
# укажите FREEDOM_HOST=psn.mypsn2.example.org в .env
node --env-file=.env src/server.mjs
```

Перед публикацией проверьте, что не попали приватные шаблоны, БД, логи и
локальные эндпоинты:

```sh
python3 vendor/freedom-network/tools/check_release_privacy.py
npm run check:vendor
```
