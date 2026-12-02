# Монорепо учебных проектов

[![CI](https://github.com/AlxTafari/BF-10-fullStack-Vibe/actions/workflows/ci.yml/badge.svg)](https://github.com/AlxTafari/BF-10-fullStack-Vibe/actions/workflows/ci.yml)
[![Guest bot](https://github.com/AlxTafari/BF-10-fullStack-Vibe/actions/workflows/guest-bot.yml/badge.svg)](https://github.com/AlxTafari/BF-10-fullStack-Vibe/actions/workflows/guest-bot.yml)

Проекты курса по вайбкодингу: три Telegram-бота и учебная Edge Function. Основной проект — гостевой бот ресторана с админкой.

## Проекты

| Папка | Описание | Бот | Стек |
|---|---|---|---|
| [currency-bot](apps/currency-bot/) | Находит валюту в тексте сообщения и отвечает курсом, кросс-курсом или конвертацией суммы | [@whatsupcurrencybot](https://t.me/whatsupcurrencybot) | Node, TypeScript, Fastify, Vercel |
| [edge-hello](apps/edge-hello/) | Знакомство с Supabase Edge Functions: функция `hello` | — | Supabase, Deno |
| [village-bot](apps/village-bot/) | Текстовая игра «Странная деревня»: персонаж, локации, хроника вестей с реакциями | [@pg_village_bot](https://t.me/pg_village_bot) | Supabase, Postgres, Edge Functions |
| [restaurant-bot](apps/restaurant-bot/) | Гостевой бот ресторана: меню, бронь, обращения, AI-ассистент с базой знаний (RAG), голос. [Админка](apps/restaurant-bot/admin/) менеджера: справочники, заявки, чат с гостями, база знаний, статистика AI | [@myrest_guest_bot](https://t.me/myrest_guest_bot) | Supabase, Edge Functions, pgvector, Gemini, Vite, React |

## Курс по урокам

Какая тема урока где сделана — в [COURSE.md](COURSE.md). Коротко:

| Урок | Тема | Проект |
|---|---|---|
| 1 | Telegram-бот | currency-bot |
| 2 | Supabase: что это, основы | edge-hello |
| 3 | Базы данных, Postgres | village-bot |
| 4 | WebSocket | restaurant-bot: Realtime в админке |
| 5 | Миграции, чат «вопрос — ответ» | restaurant-bot: чат гостей, ответы менеджера |
| 6 | Авторизация в Supabase | restaurant-bot: вход менеджера, RLS |
| 7 | AI через API | restaurant-bot: агент на Gemini |
| 8 | RAG, векторы | restaurant-bot: pgvector, индексация |
| 9 | RAG вместе с AI | restaurant-bot: поиск по базе знаний как tool агента |
| 10 | Тесты, e2e | restaurant-bot: сценарные, интеграционные, CI |

## Требования

- Node ≥ 20 (CI работает на 24)
- pnpm 10+ (`pnpm-workspace.yaml` использует `allowBuilds`)
- [Supabase CLI](https://supabase.com/docs/guides/cli) и Docker: для edge-hello, village-bot, restaurant-bot
- Deno: для проверок и тестов restaurant-bot

## Быстрый старт

```bash
pnpm install
```

Переменные окружения: в каждом проекте лежит `.env.example`, его нужно скопировать в `.env` (у админки в `.env.local`) и заполнить.

| Проект | Запуск |
|---|---|
| currency-bot | `pnpm dev:currency` |
| edge-hello | `pnpm start:hello`, потом `pnpm serve:hello` |
| village-bot | `pnpm start:village`, потом `pnpm serve:village` |
| restaurant-bot | `pnpm start:rest`, потом `pnpm serve:rest` |
| админка | `pnpm dev:admin`: http://localhost:5173 |

Все скрипты лежат в корневом `package.json`, суффикс указывает на проект: `:currency`, `:hello`, `:village`, `:rest`, `:admin`.

## Структура

```
apps/
  currency-bot/
  edge-hello/
  village-bot/
  restaurant-bot/
    admin/          # отдельный пакет workspace (restaurant-admin)
    docs/           # документация проекта, начинать с docs/STATE.md
.github/workflows/  # ci.yml для currency-bot, guest-bot.yml для restaurant-bot
COURSE.md           # карта курса: урок → тема → где сделано
LOG.md              # журнал работы над монорепо целиком
```
