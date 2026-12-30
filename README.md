# myPSN2

**Своя независимая сеть для взломанной PS5**: собственная база аккаунтов, профили, друзья,
presence, команды, голос и серверы для организаций/корпораций. Родной интерфейс консоли работает
через совместимый слой, но это **не эмуляция и не обход серверов Sony** — отдельная сеть со
своими данными и авторизацией.

## Что внутри

```
src/                       → product-слой myPSN2 (точка входа, панель, API организаций)
web/                       → веб-панель сети (/mypsn/)
vendor/freedom-network/    → импортированная база Freedom Network (356 файлов, почти без изменений)
docs/ARCHITECTURE.md       → разбор архитектуры, что брать/переписывать, план корпоративных узлов
docs/QUICKSTART.md         → запуск, первые API-вызовы, проверки
docs/CONSOLE.md            → eboot.bin, resident ELF и сборка через GitHub Actions
docs/SWITCH-USER.md        → своё меню через Switch User вместо Sony: цель, причины чёрного экрана, план
docs/SESSION-2026-12-30.md → отчёт о сессии: анализ, инструменты этапов 1–2, дампы 14.40, следующий шаг на консоли
tools/console/             → генерация ассетов, branding и staging консольных артефактов
.github/workflows/         → backend, native title и payload CI
test/                      → интеграционные тесты myPSN2
scripts/verify-vendor.py   → проверка целостности импортированной базы
```

## Запуск

```sh
npm install
npm start
# Панель:     http://localhost:9443/mypsn/
# Компаньон:  http://localhost:9443/freedom/
# Health:     http://localhost:9443/mypsn/health
```

## Проверки

```sh
npm test             # 21 тест myPSN2 + 83 теста ядра Freedom (1 fixture пропущен upstream)
npm run check:vendor # 0 неподтверждённых изменений в vendor/freedom-network
```

## Состояние

Работает серверная часть: аккаунты, сессии, инвайты, друзья/заявки, presence, нативный
совместимый слой (`/np/*`, `/api/*`), команды, WSS-голосовой релей FV01, сохранения,
компаньон, TV-интерфейс, веб-панель myPSN2, организации и реестр корпоративных узлов.

Нативный тайтл теперь собирается через `tools/console/stage-title.sh`: myPSN2 генерирует
собственные иконку, экраны входа и шрифтовой атлас, а GitHub Actions собирает `eboot.bin`
и `.ffpfsc`. Для resident ELF по-прежнему нужен приватный `auth_dat.private.h`, удалённый
upstream из публичного снимка; workflow не подменяет его выдуманными байтами. Двухконсольный
голос, нативные cloud-saves из Settings и чистая установка на консоль требуют дополнительной
проверки на железе. Подробности — в [docs/CONSOLE.md](docs/CONSOLE.md) и `docs/ARCHITECTURE.md`.

Лицензии и авторство компонентов сохранены в `vendor/freedom-network/` (`client-native/LICENSE`,
`NOTICE.md`, `SOURCE-MANIFEST.sha256`).
