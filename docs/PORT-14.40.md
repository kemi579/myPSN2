# Порт связки Freedom на прошивку 14.40

Цель: та же схема, что у upstream (GronedWaffel/freedom-network), но на PS5
**14.40** вместо 13.60 — свой сервер + титул Freedom Sign In + резидент-ELF,
который патчит родную оболочку так, что экраны Друзья/Профиль/Пати работают от
своего сервера и выглядят как настоящий PSN. Экран Sony при этом не копируется
и не перерисовывается: переиспользуется родной ShellUI, подменяются только
хостнеймы, ответы `libSceNpManager` (signed-in, accountId, onlineId, токены)
и проверка TLS.

Параллельный трек «своё меню в Switch User» описан в
[SWITCH-USER.md](SWITCH-USER.md). Он переиспользует тот же резидент и handoff,
поэтому порт резидента нужен в обоих путях.

## Что уже работает без изменений под любую прошивку

Серверная часть от прошивки консоли не зависит: аккаунты, сессии, инвайты,
`/freedom/api/console/register|login` с выдачей npToken, нативный совместимый
слой (`/np/*`, `/api/*` в форматах Sony) и handoff через `account.cfg` уже
есть в этом репозитории. Титул Sign In собирается нашим CI
(`tools/console/stage-title.sh` генерирует свои ассеты).

Единственный блокирующий кусок upstream-сборки — приватный
`auth_dat.private.h` (шаблон офлайн-активации): в публичном снимке его нет,
и unified ELF без него не собирается ни под одну прошивку. Это прежний
блокер, он не связан с портом на 14.40.

Найденный обход через пред-активацию (исследование 2026-12-31): публичный
AIO-Activator (Epinorr/ps5-account-activator v2.3.0, прошивки 14.00–14.42,
тот же пинованный SDK `dfcd88c`) сам пишет `auth.dat`/`config.dat` и
реестровые ключи foreground-пользователя — Freedom-signin моделировался на
том же np-fake-signin. Поэтому в сборку добавлен режим пред-активации:
`FREEDOM_SKIP_AUTH_DAT=1` (build_community/stage-payload/CI `preactivation`)
компилирует шаг записи auth.dat полностью выключенным — ELF не несёт
шаблон и не затирает файл активатора; свои config.dat и реестр Freedom
пишет как раньше. Чужие подписанные байты шаблона в репозиторий не
копируем. Настоящий шаблон по-прежнему поддерживается секретом
`PS5_AUTH_DAT_PRIVATE_H` (CI-режим `real`). Порядок на консоли:
титул логинится на сервере → AIO-Activator на том же foreground-юзере →
unified ELF (preactivation) → ребут → тот же ELF резидентом.

Альтернатива AIO-Activator на том же шаге — MangoScango/ps5-account-tools
(v1.4, готовый ELF в релизе): маленькая веб-морда на порту 6769 — список
локальных аккаунтов, офлайн-активация + fake sign-in одной кнопкой из
браузера с ПК/телефона. Механизм того же класса: шаблонные
`auth.dat`/`config.dat` (np_templates) + реестровые ключи; оффсетов
прошивки и гейта версии в коде нет. **Подтверждено оператором 2027-01-02
(скриншот веб-UI с консоли 14.40): User1 — бейджи `activated` + `signed
in`, Account ID показан в hex/Chiaki/PxPlay форматах, аватар профиля
применился (11 DDS-файлов скопировано, 0 ошибок).** Сам Account ID в
репозиторий не записываем. Fake sign-in после перезагрузки держится
(подтверждено оператором 2027-01-02). Совпадение Account ID с записью
Freedom и совместная работа с резидентом
Freedom проверяются по логам при полном проходе цепочки (без дампов);
при расхождении ID MangoScango умеет переактивировать с custom account id. Плюсы именно для нас: UI показывает Account ID каждого аккаунта
(hex / Chiaki base64 / pxplay decimal) и позволяет задать custom account id
при активации — можно сразу выставить ID, совпадающий с записью Freedom на
сервере, сняв главный риск шага; бонус — пара Remote Play без настоящего
PSN. Оговорки: GPL-3.0, поэтому только внешний инструмент, код не вендорим;
README автора предупреждает, что без блокировки PSN (nanoDNS) ОС может
заметить fake sign-in и заблокировать настройки (после инжекта нашего
резидента хосты всё равно свипятся Freedom).

Как это связано с нашими серверами: напрямую — никак, и это правильно.
MangoScango — отдельный внешний ELF (GPL-3.0): мы не вендорим его код и
не копируем его шаблоны в репозиторий, серверных вызовов он не делает.
Связка — Account ID и локальные файлы профиля: активатор выставляет
custom account id равным записи Freedom, пишет `auth.dat`/`config.dat` и
реестр, а дальше их читает уже наш резидент, который и ходит на наши
серверы. Чтобы шаг был частью нашего флоу, а не «скачай где-то»: сервер
запоминает IP консоли при её discovery-пробе и console register/login и
отдаёт `activatorUrl` (`http://<PS5-IP>:6769`) в `/freedom/health`;
подсказка продублирована в `start-server.bat`. То есть адрес активатора
всегда ведёт именно на ту консоль, которая только что нашла этот сервер.
Форк с панелью myPSN2 — в `fork/mangoscango-mypsn2/` (GPL-3.0, отдельный
компонент, C-код upstream не изменён — только `assets/index.html`),
собирается workflow `build-mangoscango-fork.yml` в артефакт
`mangoscango-mypsn2-…`; серверные эндпоинты панели —
`/mypsn2/activator/account` и `/mypsn2/activator/avatar` в
`src/extension.mjs`. Граница лицензий — в `fork/mangoscango-mypsn2/NOTICE.md`.

Runtime-host (добавлено 2026-12-31 по требованию «без IP моего ПК»):
адрес сервера больше не зашивается в билд. Титул placeholder-сборки
(`server.example.invalid`) перед логином перебирает `192.168.0.2–254:9443`
пробами `POST /mypsn2/discover` (только уже импортированные sceHttp,
connect-timeout 250 мс), первый ответивший с токеном `mypsn2` становится
origin титула и пишется 4-м полем в `account.cfg`
(`ACCOUNT_ID ONLINE_ID TOKEN ORIGIN`). Резидент читает это поле и ставит
`freedom_host_name`/`freedom_host_origin` до свипера и патчей: для
`http://IP:9443` свипер переписывает и схему (`https://`→`http://`), и
порт; модульные template-патчи берут runtime-строки fail-closed по
длине; Hermes при runtime-origin скипается. Трёхполевые записи и
доменные (VPS) сборки без discovery работают как раньше. Сервер на ПК:
`start-server.bat` (Windows, one-click) или `npm start`; discovery
эндпоинт живёт в собственном слое (`src/extension.mjs`). Оговорки:
LAN-режим — plain HTTP по домашней сети (пароль/токен не шифруются);
подсеть discovery — только `192.168.0.0/24` (консоль оператора
`192.168.0.143`); смена IP ПК покрывается повторным discovery при
ошибке соединения.

## Что прибито к 13.60 в резиденте

Аудит `tools/switch-user/fw1440_audit.py` классифицирует все патч-функции
резидента по способу поиска цели (актуальный вывод прогона — в конце этого
раздела):

| Класс | Функции | Что нужно перемерить на 14.40 |
|---|---|---|
| `symbolic_dlsym` | `patch_np_signed_in` и примитивы `patch_arg2_*`, `patch_arg3_u32`, `patch_ret0`, `patch_token_str` | Наличие экспортов `libSceNpManager` (`sceNpGetState`, `sceNpManagerInt*`, токен-геттеры) и их сигнатур в дампе 14.40. Если совпадают — класс переносится без правок кода. |
| `exact_string` | `patch_module_string`, hostname-sweep (`sweep_process`/`sweep_vma`/`sweep_patch_at` и классификаторы) | Строки-шаблоны `ps5.%s.playstation.net`, `asm.%s.community.playstation.net`, суффиксы `*.sonyentertainmentnetwork.com` в дампах модулей. |
| `exact_bytes` | `patch_ssl_bypass`, `patch_module_bytes`, `patch_ssl_all`, `patch_party_error_returns`, push2-патчи (в community-сборке выключены) | Байт-паттерны TLS pin-check и ожидаемые пролоки верификаторов в `libSceSsl`/`libSceHttp`; immediates `0x80553719`/`0x80553721` в `ScePartyDaemon`. Не нашлось — перемеряем по дизасму своего дампа, а не угадываем. |
| `offset_layout` | `patch_hermes_profile_hosts` | Хардкод `kve_offset == 0x1018000` у VMA `hermes_gc_heap` и форма Hermes-объектов профиля. До перемерки на 14.40 этот класс выключен. |

## Что сделано в порт-каркасе (этот коммит)

1. **Общий прошивочный гейт** — новый `client-elf/freedom_fw.h` (патч вендора,
   см. `vendor/freedom-network/MYPSN2-PATCHES.md`). Четыре точки входа
   community-сборки (`freedom.c`, `freedom_community.c`, `freedom-signin.c`,
   `freedom_setup.c`) больше не содержат частных копий `!= 0x1360`.
   По умолчанию (`FREEDOM_ALLOW_FW_1440=0`) поведение — байт-в-байт upstream:
   только 13.60.
2. **Экспериментальная сборка 14.40**: `FREEDOM_ALLOW_FW_1440=1` в
   `build_community.sh` добавляет `-DFREEDOM_ALLOW_FW_1440=1`, артефакт
   получает суффикс `_fw1440` и не путается с проверенным 13.60-кандидатом.
3. **Fail-closed классы на 14.40**: в 14.40-кандидате резидент пропускает
   (с записью в лог) Hermes-патч — он не перемерен. Party error-return
   после перемерки (см. ниже) идёт через отдельный гейт
   `freedom_fw_party_verified` и на 14.40 включён. Остальные классы
   самопроверяются в рантайме (символ нашёлся
   по имени / строка совпала байт-в-байт / пролок совпал с ожидаемым) и при
   несовпадении ничего не пишут.
4. **Аудит-тул** `tools/switch-user/fw1440_audit.py` + тесты: печатает
   гарды, классификацию патч-функций, сайты оффсета `0x1018000` и число
   байт-паттернов. Новая неклассифицированная патч-функция валит тест, пока
   её не разберут.

Честно о границах: ELF в песочнице не собирается (нет PS5 Payload SDK) и на
железе не запускался. «14.40-кандидат» — это каркас под перемерку, а не
заявка, что связка на 14.40 работает.

## Перемерка по дампам своей консоли 14.40 (2026-12-31)

Дампы сняты read-only инструментом `rnps_preflight.py --dump-module` с живой
консоли 14.40 (`libSceRnpsBundle.sprx` из SceShellUI, `libSceNpManager.sprx`
из SceShellCore, `libSceSsl.sprx` из ScePartyDaemon; суммарно 12 сегментов,
81920 + 409600 + 1490944 байт). Все сегменты сверены по SHA-256 с
`dump-manifest.json` — расхождений нет. Сами бинарники в git не хранятся
(своя консоль, ~1.9 МБ); здесь только измеренные факты.

**Класс `symbolic_dlsym` — из дампов НЕ проверяется.** Имен экспортов
(`sceNpGetState`, `sceNpManagerInt*`, токен-геттеры и т.д.) в загруженных
образах нет вообще: поиск даже без завершающего NUL даёт 0 совпадений
(таблица строк линкера после загрузки не замаплена; ELF-заголовков в seg0
тоже нет — магия `0xCC` паддинг + код с `+0x10`). Подстрока `sceNp`
встречается 62 раза в NpManager — это обычные строки логов/сервисов, не
экспортная таблица. Вывод: наличие экспортов на 14.40 подтверждается только
рантайм-пробой `dlsym` (диагностический режим резидента уже печатает
результаты разрешения; отдельная read-only проба — кандидат в следующий
инструмент). Код не трогаем, гейт не снимаем.

**Класс `exact_string` — жив.** Шаблон `asm.%s.community.playstation.net`
найден ровно 1 раз в `libSceNpManager.sprx` по модульному смещению
**`0x5905e`** (seg1, rodata; контекст: `…&id=%s_%02x\0asm.%s.community.playstation.net\0npServiceLabel\0W:\Build\J040384…`) —
то же смещение, что живой скан. Шаблон `ps5.%s.playstation.net` живёт в
`libSceNpWebApi2.sprx` (не дампился; живой скан: module offset `0x100026b66`).
Суффикс `.sonyentertainmentnetwork.com` в этих модулях не встречается —
sweep целит память процессов целиком, живой скан это подтверждает.
`patch_module_string` и без того fail-closed (совпадение байт-в-байт).

**Класс `exact_bytes` (TLS) — pin-gate жив, остальное не покрыто дампами.**
Паттерн pin r14 `41 80 4E 4D 21` (`or byte ptr [r14+4Dh],21h`) найден
**ровно 1 раз** во всём `libSceSsl.sprx` (999424 байта кода) по смещению
**`0x828`**; контекст байт-в-байт повторяет семантику 13.60:
`test eax,eax; jne +5; or byte ptr [r14+0x4d],0x21; mov rax,0x300000005; lea rdi,[rip+…]`.
Вариант r15 (`41 80 4F 4D 21`) отсутствует — вызов останется no-op, как
fail-closed и задумано. Но `patch_module_bytes` дополнительно требует,
чтобы якорные символы `sceSslCreateSslConnection`/`sceSslInit` разрешились
в рантайме — это проверяется только пробой/запуском. Паттерн `http_pat` (`41 8B B4 24 50 01 00 00`, `mov esi,[r12+0x150]`)
на 14.40 **отсутствует в обоих** `libSceHttp.sprx` (294912 B) и
`libSceHttp2.sprx` (262144 B) — сняты дампами из SceShellUI, хеши сверены.
Но сам сайт disable→enable перемерен в обоих модулях, просто другой
кодировкой загрузки аргумента EnableOption (контекст: `mov esi,0x3DFF;
call DisableInsecure; test/js; mov edi,…; mov esi,[…]; call Enable`,
проверено дизасмом из дампов):
`libSceHttp`: **`41 8B B6 50 01 00 00`** (`mov esi,[r14+0x150]`) ровно
1 раз, модуль+`0xfb1c` — тот же disp `0x150`, другой базовый регистр.
`libSceHttp2`: **`41 8B 75 60`** (`mov esi,[r13+0x60]`) ровно 1 раз,
модуль+`0x6243`. Кандидатные замены той же длины: `31 F6 90 90 90 90 90`
(7 B) и `31 F6 90 90` (4 B) соответственно. Реализовано как fw14.40-набор в
`patch_ssl_bypass` за пробросом прошивочного слова (`fw == 0x1440U`;
патч вендора + строка в `MYPSN2-PATCHES.md`), 13.60-ветка не тронута.
Гейт при этом не снят: набор работает только в 14.40-кандидате, а
`patch_module_bytes` по-прежнему требует якорный символ и точные байты. Стаб
`sceSslEnableOptionInternal` — symbolic, из дампа не виден.

**Класс `exact_bytes` (party) — immediates живы в главном образе.**
Immediates `0x80553719`/`0x80553721` отсутствуют в дампах библиотек: код
party-демона живёт в главном исполняемом образе `ScePartyDaemon`, а не в
`libSceSsl`. Прогон `--scan-hex 19375580,21375580` (исполняемые карты
любого имени; ScePartyDaemon просканирован полностью: 15.2 МБ,
`truncatedByBudget=false`, 171 пропущенное чтение) нашёл в карте
`executable` @`0x28f28000` (10584064 B): **16× `0x80553719` и
2× `0x80553721`** (плюс 3× в aux-карте 16 KiB). Перепись совпадает с
13.60 (10 сайтов `mov ecx/ebx` + 6 `mov eax`). Второй прогон полными
5-байтными паттернами резидента (`--scan-hex
b819375580,b919375580,bb19375580,b821375580 --scan-process
ScePartyDaemon`; отчёт записан до того, как ps5debug-NG уронил консоль
в ребут — длинные чтения его вешают; главный образ просканирован
полностью, `truncatedByBudget=false`) подтвердил все сайты:
**6× `mov eax` + 9× `mov ecx` + 1× `mov ebx` для `0x80553719` и
1× `mov eax` для `0x80553721`** в главном образе (модульные смещения
совпали с imm-сканом при другой базе загрузки; плюс 3× `mov ecx` в
aux-карте 16 KiB). Скип класса снят отдельным гейтом
`freedom_fw_party_verified` (только party; Hermes остаётся за старым
гейтом). Сканы SceShellUI/SceShellCore в первом прогоне оборвались
`ConnectionResetError 10054` после завершения демона — на результат
класса не влияет.

**Класс `offset_layout` (Hermes) — не в этих модулях.** `libSceRnpsBundle`
на 14.40 — нативный верификатор бандлов на LibreSSL (строки
`sceRnpsBundleInit`, `/mnt/rnps/crl.dat`, встроенный публичный ключ
«SIE RNPS Root», путь сборки `…\libSceRnpsBundle\libSceRnpsBundle.cpp`);
строк `hermes`/`NPXS40009` в нём нет. Смещение хипа `0x1018000` по-прежнему
не перемерено: нужен захват хипа `SceRNPSApp` при открытом Add User.
Скип класса сохраняется. Байты по старым диагностическим точкам бандла
(`0x4d1`: `833d48fb0000007427…`, `0x124e`: `6201000048…`, `0x12fa`:
`fdffff…`, `0x6f80`: `5e415f5dc3…`) в дампе совпадают с живым опросом —
это диагностика, не точки патча; наблюдатели 13.60 на 14.40 не запускаем.

Итог перемерки: класс B (строки) закрыт; класс C — pin-gate r14
подтверждён, http-сайты обоих модулей перемерены как fw14.40-кандидаты
(уникальны, контекст disable→enable совпадает); класс D закрыт полностью (5-байтные сайты переписи 13.60, гейт снят).
Осталось: hardware-проба собранного кандидата (diag-лог; party/http/
symbolic классы в рантайме), хип `SceRNPSApp` с открытым
Add User (класс E) и рантайм-проба экспортов (класс A).

## Порядок перемерки на железе

Нужна своя консоль 14.40 с ps5debug-NG (TCP 744), экран Add User открыт.
Все съёмки — read-only инструментами из `tools/switch-user/`:

```sh
# 1. Карты процессов + скан Sony-хостов + дампы модулей своей консоли
python3 tools/switch-user/rnps_preflight.py <PS5_HOST> --firmware 14.40 \
    --scan-hosts --out rnps140-report.json
python3 tools/switch-user/rnps_preflight.py <PS5_HOST> --firmware 14.40 \
    --dump-module libSceNpManager.sprx --dump-process SceShellCore \
    --dump-dir ./dumps/np-1440
python3 tools/switch-user/rnps_preflight.py <PS5_HOST> --firmware 14.40 \
    --dump-module libSceSsl.sprx --dump-process SceShellUI \
    --dump-dir ./dumps/ssl-1440
python3 tools/switch-user/fw1440_audit.py   # повторный аудит исходников после правок
```

Дальше по классам, в этом порядке:

1. **Symbolic**: в дампе `libSceNpManager.sprx` 14.40 проверить экспорты и
   сигнатуры из `patch_np_signed_in`. Совпали — ничего не трогаем.
2. **Exact string**: поиском по дампам модулей подтвердить строки-шаблоны и
   суффиксы хостов (`--scan-hosts` уже даёт смещения в живых процессах).
3. **Exact bytes (TLS)**: найти паттерны pin-check и пролоки верификаторов в
   дампах `libSceSsl`/`libSceHttp` 14.40. Диагностический режим
   (`patch_ssl_bypass(..., diag=1)`) уже печатает, что нашёл/не нашёл.
4. **Party error-returns**: проверить immediates в дампе `ScePartyDaemon`;
   если паттерны живы — снять гейт для этого класса на 14.40.
5. **Hermes offset**: из карт процесса SceShellUI (preflight-отчёт) найти
   новый `kve_offset` у `hermes_gc_heap`; обновить константу и снять гейт
   только после совпадения формата Hermes-объектов в дампе хипа.

Сборка кандидата (на машине с SDK; нужен локальный
`auth_dat.private.h` либо `FREEDOM_SKIP_AUTH_DAT=1` при пред-активации
пользователя внешним активатором):

```sh
cd vendor/freedom-network
FREEDOM_ALLOW_FW_1440=1 PS5_PAYLOAD_SDK=<sdk> bash client-elf/build_community.sh
# результат: build/freedom_community_candidate_fw1440.elf
# с FREEDOM_SKIP_AUTH_DAT=1: ..._fw1440_preact.elf
```

Тот же кандидат собирается GitHub Actions (`.github/workflows/build-fw1440.yml`,
ручной запуск или пуш по путям client-elf): пинованный SDK собирается из
исходников тем же `tools/console/build-payload-sdk.sh`, zig 0.13.0,
`FREEDOM_ALLOW_FW_1440=1`. Если в репозитории задан секрет
`PS5_AUTH_DAT_PRIVATE_H` (base64 заголовка с настоящим `auth_dat[]`) —
артефакт `…-real-…` настоящий. Без секрета собирается режим
`preactivation` (`FREEDOM_SKIP_AUTH_DAT=1`, артефакт `…-preactivation-…`):
шаг auth.dat выключен, и такой ELF ставится на консоль **только после**
пред-активации пользователя внешним активатором. Первый зелёный прогон:
run 52924124035 (2026-12-31, артефакт ~131 КБ) —
fw1440-код компилируется и линкуется целиком; попутно в CI нашёлся и
починен пре-существующий `-Werror`-брейк `audio_log` в
`freedom_voice_presence.c` (см. `MYPSN2-PATCHES.md`).

Первый запуск на консоли — только с открытым логом
(`/data/freedom/freedom.log`): счётчики патчей по классам должны быть
ненулевыми там, где паттерны подтверждены дампами, и в логе не должно быть
пропусков сверх осознанно отложенных. Критерий готовности этапа: на 14.40
титул логинит аккаунт → ELF импортирует → после ребута Друзья/профиль/
presence показывают данные своего сервера, чёрного экрана нет.

## Риски и откат

- 13.60-сборка не затронута поведенчески: без флага гейт тот же. Откат
  14.40-кандидата — просто не инжектить файл `*_fw1440.elf`.
- До сверки с дампами никаких записей в живую ShellUI по офсетам 13.60:
  именно это давало чёрный экран на 14.40 раньше.
- Кандидат не собирает push2-патчи (выключены ещё upstream после краша
  консоли 2026-12-17) и не трогает Switch User-бандл (это этапы 1–4 в
  SWITCH-USER.md).

## Актуальный вывод аудита

```text
$ python3 tools/switch-user/fw1440_audit.py
Firmware 13.60 dependency audit (read-only, host-side)
ELF sources scanned: 108 in vendor/freedom-network/client-elf
0x1360 literals: 21 total, 4 in community-build files (freedom.c, freedom_community.c, freedom-signin.c, freedom_setup.c, freedom_fw.h)
  freedom_fw.h: 4
  … (остальные — диагностические пробы, не входят в community-сборку)
Patch functions found: 23
  [exact_bytes] (6): patch_module_bytes, patch_party_error_returns, patch_shellcore_push2_eligibility, patch_shellcore_push2_url, patch_ssl_all, patch_ssl_bypass
  [exact_string] (6): patch_module_string, sweep_host_char, sweep_patch_at, sweep_process, sweep_rest_char, sweep_vma
  [offset_layout] (1): patch_hermes_profile_hosts
  [primitive] (2): patch_bytes, patch_str
  [symbolic_dlsym] (8): patch_arg2_oid20, patch_arg2_u32, patch_arg2_u64, patch_arg2_u8, patch_arg3_u32, patch_np_signed_in, patch_ret0, patch_token_str
Hermes heap offset 0x1018000 sites: 4
  freedom.c:825
  freedom.c:998
  freedom.c:1009
  freedom.c:1011
Byte-pattern arrays to re-verify: 33
mutations: 0
```

## Party audio cave probe (no-dump path, 2027-01-02)

Rule from the operator: **no more dumps, ever.** Historical 14.40 dumps
already collected remain valid evidence, but new offset measurement is off
the table. Party audio therefore takes the symbol-resolved route ported
from [PartyLink](https://github.com/PXVLOMUSIC/partylink-ps5) (MIT):

- `party_cave/audio_cave.c` — freestanding cave blob (entry at 0, no
  relocations, no unresolved symbols; enforced at build time) running in
  `AUDIO_MODE_BRIDGE` inside `ScePartyDaemon`: 48 kHz mono mic/speaker
  SPSC rings (16384 samples) in a remote `audio_cave_ctx_t`.
- `party_cave/ps5_pt.c` — ptrace injection primitives (remote mmap via the
  `HoLVWNanBBc` syscall gadget, RX code pages, int3-trap remote
  `pthread_create`), pure `dlsym` resolution in the target process.
- `freedom_voice_party_cave.c` — myPSN2 glue behind the existing
  `FreedomPartyAudio` seam (256-sample capture grains; stereo playback
  downmixed to mono). Fail-closed stop: a cave thread that does not report
  `done` keeps its mappings, the pid stays blocked, and cleanup is retried
  instead of double-injecting.

Build (opt-in, default off; requires voice presence + party audio):

```sh
FREEDOM_VOICE_PRESENCE=1 FREEDOM_PARTY_AUDIO=1 FREEDOM_PARTY_AUDIO_CAVE=1 \
FREEDOM_ALLOW_FW_1440=1 FREEDOM_SKIP_AUTH_DAT=1 \
  bash tools/console/stage-payload.sh   # or the build-fw1440 workflow
```

Output artifact: `freedom_community_audiocave_candidate_fw1440_preact.elf`.

Hardware test (light, logs only — no dumps, no scans): inject the cave
build on the pre-activated user, join a party session on the myPSN2
server, then check `/data/freedom/voice_presence.log` for
`party cave: ready=1 … out(h=…) in(h=… rate=…)` on start and
`party cave: stopped frames=… in_err=… out_err=… underruns=… trims=…` on
stop. A join chime is emitted by the cave at start (chime_enabled=1) as an
audible signal. If a line reports attach/injection failure, the ELF falls
back to no party audio and keeps the rest of the chain working.

Status: **not hardware-tested.** PartyLink itself is confirmed on
14.00/14.23; its 14.40 offsets were unconfirmed, which is exactly why the
port resolves every symbol by name at runtime instead of baking addresses.
CI: cave build green on run 53283568380 (artifact
`mypsn2-payload-fw1440-preactivation-1-3c45ad4…`, 201,525 B); default build
green on run 53283757825 (133,495 B, unchanged size vs `e082657`).
