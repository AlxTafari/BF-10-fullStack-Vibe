import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// E2E админки в браузере (Playwright). Что покрыто и почему именно это — e2e/README.md.
//
// База — та же, что у интеграционных тестов tests/: .env в корне приложения (рядом с ботом). Локально это dev-проект
// Supabase, в CI — локальный стек раннера (job integration пишет .env из `supabase status`). Тесты создают свои
// рестораны и менеджеров и удаляют их после себя (e2e/support/world.ts).
const rootEnv = path.resolve(import.meta.dirname, "../.env");
try {
  process.loadEnvFile(rootEnv);
} catch {
  // Нет файла — тесты пропустятся сами (e2e/support/env.ts), конфиг при этом должен загрузиться.
}

const PORT = 4174;
const isCi = Boolean(process.env.CI);

// Браузерный бандл смотрит в ту же базу, что и тесты: VITE_* берутся из SUPABASE_* корневого .env. Переменные
// процесса у Vite главнее admin/.env.local, так что локальный .env.local сюда не подмешается.
const appEnv = {
  VITE_SUPABASE_URL: process.env.SUPABASE_URL ?? "",
  VITE_SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY ?? "",
};

export default defineConfig({
  testDir: "./e2e",
  // Все тесты делят одну базу и один Realtime-проект: параллельные воркеры мешали бы друг другу (как в tests/,
  // fileParallelism: false). Каждый тест всё равно получает свой ресторан — порядок не важен.
  workers: 1,
  fullyParallel: false,
  // Realtime после простоя отвечает с задержкой в десятки секунд (S07) — тестам с WebSocket нужен запас.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // Повтор только в CI: локально падение надо видеть сразу, а не маскировать вторым прогоном.
  retries: isCi ? 1 : 0,
  forbidOnly: isCi,
  reporter: isCi ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "ru-RU",
    // След (снимки DOM, сеть, консоль) — только у упавшего теста с повтором: разбирать падение в CI без него вслепую.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // CI проверяет то, что уедет на Pages: production-сборку с CSP (заодно ловит CSP, ломающий Realtime).
    // Локально — dev-сервер: быстрее и без пересборки на каждый прогон.
    command: isCi
      ? `pnpm build && pnpm exec vite preview --port ${PORT} --strictPort`
      : `pnpm exec vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    env: appEnv,
    // Порт свой (не 5173), чтобы не подхватить запущенный руками dev-сервер с другим .env.local.
    reuseExistingServer: !isCi,
    timeout: 120_000,
  },
});
