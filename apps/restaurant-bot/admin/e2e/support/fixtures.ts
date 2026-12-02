// Фикстуры Playwright: test.extend добавляет к стандартным page/context свои объекты, которые тест получает
// параметром ({ page, manager }) — Playwright сам создаёт их перед тестом и убирает после.
import { type Page, test as base, expect } from "@playwright/test";
import { type Credentials, World, enabled, warmUpRealtime } from "./world";

interface TestFixtures {
  /** Данные теста в БД; удаляются после теста, даже упавшего. */
  world: World;
  /** Свежий менеджер со своим пустым рестораном. */
  manager: Credentials & { restaurantId: string; timezone: string };
}

interface WorkerFixtures {
  /**
   * Прогретый Realtime. Область — воркер, auto: прогрев один раз на прогон (и заново, если Playwright перезапустил
   * воркер после падения), тестам перечислять фикстуру не нужно. Без Realtime работают немногие тесты, а прогрев
   * уже горячего проекта — одна проба, около секунды.
   */
  realtime: void;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  realtime: [
    // Playwright требует деструктуризацию первым параметром, даже пустую.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      await warmUpRealtime();
      await use();
    },
    { scope: "worker", auto: true, timeout: 90_000 },
  ],
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = new World();
    await use(world);
    await world.cleanup();
  },
  manager: async ({ world }, use) => {
    await use(await world.manager());
  },
});

/**
 * Без SUPABASE_* в .env тесты файла пропускаются, а не падают (как tests/*.integration). Вызывать на верхнем
 * уровне spec-файла: test.skip вне теста действует на весь файл, из которого вызван.
 */
export function skipWithoutDb(): void {
  test.skip(!enabled, "нет SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY в .env");
}

export { expect };

/**
 * Вход через форму, как это делает менеджер. Ждём шапку админки: после неё сессия и ресторан загружены.
 * Кнопку ищем по тексту, а не по роли: если адрес открывает карточку (модальный Sheet), остальная страница
 * помечена aria-hidden и в дереве доступности шапки нет, хотя на экране она есть.
 */
export async function login(page: Page, creds: Credentials, path = "/bookings"): Promise<void> {
  await page.goto(path);
  await page.getByLabel("Email").fill(creds.email);
  await page.getByLabel("Пароль").fill(creds.password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(page.locator("header").getByText("Выйти")).toBeVisible();
}

/** Индикатор связи в шапке (role="status"). Оба канала (заявки и диалоги) подписаны — «онлайн». */
export const connection = (page: Page) => page.getByRole("status").filter({ hasText: "●" });
