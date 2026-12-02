# Журнал монорепо

Записи о работе над монорепо целиком. Журналы приложений лежат в их папках.

## 2026-12-02 — Уборка монорепо: честные имена папок, картина по урокам курса

**Цель:** переименовать `apps/01…04-07` по смыслу, свести историю 8 уроков курса (тема урока, что сделано), доработать README.
**Решения:**
- Папки и пакеты: `01-currency-bot` → `currency-bot` (пакет `currency-converter-bot` → `currency-bot`), `02-supabase-lesson` → `edge-hello`, `03-supabase-lesson` → `village-bot`, `04-07-supabase-lesson` → `restaurant-bot`, админка — пакет `restaurant-admin`. Суффиксы скриптов: `:bot` → `:currency`, `:supabase` → `:hello`, остальные прежние.
- `project_id` в `config.toml` не трогаем: от него зависят имена Docker-томов, смена = пустая локальная БД.
- Архив и закрытые спеки ресторана не правим, старые пути там — история; пометка о переименовании в `docs/archive/README.md`. Действующие доки, CI, `.gitignore`, `CLAUDE.md` — правлены.
- Курс — 10 уроков, не 8. Карта «урок → тема → где сделано» — `COURSE.md` в корне (вариант A, один файл). Работа привязана к уроку по теме, а не по дате: проект шёл по своему роадмапу.
- Попутно: поле `workspaces` из корневого `package.json` убрано (pnpm читает `pnpm-workspace.yaml`); `ci.yml` выровнен с `guest-bot.yml` (pnpm 11.17.0, Node 24, actions v6/v7); строка S08 в роадмапе исправлена (GitHub Pages, prod = dev-проект); README для `edge-hello`.
- Проверено локально: `pnpm install` (lock — только переименования и дедуп postcss 8.5.28 → 8.5.29), конвертер typecheck + 37 тестов, слои бота и админки, админка typecheck/lint/юнит/build, бот `deno check` + 242 теста.
**Осталось:**
- Коммит и push; после push — CI обоих workflow зелёный, включая deploy.
- Vercel конвертера: проверить Root Directory в настройках проекта (был `apps/01-currency-bot`?).
