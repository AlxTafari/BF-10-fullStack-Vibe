# edge-hello: первая Edge Function (урок 2)

Знакомство с Supabase: локальный стек через Supabase CLI и одна Edge Function на Deno. Функция `hello` (`supabase/functions/hello/index.ts`) на любой запрос отвечает JSON с приветствием.

## Запуск

Нужны Supabase CLI и Docker. Команды из корня монорепо:

```bash
pnpm start:hello    # локальный Supabase в Docker
pnpm serve:hello    # функции с горячей перезагрузкой
curl -i http://127.0.0.1:54321/functions/v1/hello \
  -H "Authorization: Bearer <anon key из вывода supabase start>"
pnpm stop:hello
```

Выкладка в облачный проект: `pnpm link:hello`, потом `pnpm deploy:hello`.
