// Realtime в браузере (S05, ADR-003). Интеграционные тесты проверяют доставку событий в Node и склейку кэша без
// сети; здесь — вся цепочка до экрана: строка без перезагрузки, toast, бейдж, заголовок вкладки, догрузка после
// обрыва (TESTER.md §14) и отсутствие висящих каналов после выхода и входа (§16).
import type { Page, WebSocket, WebSocketRoute } from "@playwright/test";
import { connection, expect, login, skipWithoutDb, test } from "./support/fixtures";
import { uniq } from "./support/world";

skipWithoutDb();

/** Toast sonner с данным текстом. */
const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });

test("новая бронь гостя появляется без перезагрузки: строка, toast, бейдж, заголовок", async ({ page, manager, world }) => {
  await login(page, manager, "/bookings");
  await expect(connection(page)).toHaveText("● онлайн", { timeout: 30_000 });
  await expect(page.getByText("Нет заявок, ожидающих ответа")).toBeVisible();

  const name = uniq("Анна");
  await world.booking(manager.restaurantId, { guest_name: name, guests_count: 3 });

  // Ни goto, ни reload: всё ниже приходит по WebSocket.
  await expect(page.getByRole("cell", { name })).toBeVisible({ timeout: 30_000 });
  await expect(toastWith(page, `Новая бронь: ${name}`)).toBeVisible();
  await expect(page.getByRole("link", { name: /Брони/ }).getByLabel("требуют внимания: 1")).toBeVisible();
  await expect(page).toHaveTitle("(1) Админка ресторана");

  // «Открыть» в toast ведёт на карточку этой брони.
  await toastWith(page, name).getByRole("button", { name: "Открыть" }).click();
  const sheet = page.getByRole("dialog", { name: "Бронь" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(name)).toBeVisible();
});

/**
 * Управляемый обрыв Realtime. context.setOffline() в Chromium гасит HTTP, но уже открытый WebSocket рвёт
 * ненадёжно — поэтому сокет Realtime идёт через routeWebSocket: тест сам закрывает соединение и, пока «сети нет»,
 * сразу закрывает попытки переподключения (supabase-js повторяет их сам: 1, 2, 5, 10 с).
 */
async function realtimeSwitch(page: Page) {
  let online = true;
  const live: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => {
    if (!online) {
      void ws.close();
      return;
    }
    // Без своих обработчиков сообщений Playwright просто пересылает кадры в обе стороны.
    ws.connectToServer();
    live.push(ws);
  });
  return {
    async offline() {
      online = false;
      await page.context().setOffline(true);
      for (const ws of live.splice(0)) await ws.close();
    },
    async online() {
      online = true;
      await page.context().setOffline(false);
    },
  };
}

test("обрыв сети: индикатор «нет связи», после возврата заявка догружается без toast", async ({ page, manager, world }) => {
  const network = await realtimeSwitch(page);
  await login(page, manager, "/bookings");
  await expect(connection(page)).toHaveText("● онлайн", { timeout: 30_000 });

  await network.offline();
  await expect(connection(page)).toHaveText("● нет связи, переподключаем…");

  // Заявка создана, пока менеджер без связи: событие INSERT до браузера не дойдёт никогда.
  const name = uniq("Офлайн");
  await world.booking(manager.restaurantId, { guest_name: name });
  await page.waitForTimeout(2_000);
  await expect(page.getByRole("cell", { name })).toHaveCount(0);

  await network.online();
  await expect(connection(page)).toHaveText("● онлайн", { timeout: 30_000 });
  // После SUBSCRIBED слой api перечитывает списки — так пропущенная заявка и появляется.
  await expect(page.getByRole("cell", { name })).toBeVisible();
  // Догрузка — не «новая заявка»: ни toast, ни звука. Даём toast шанс появиться, если он был бы.
  await page.waitForTimeout(1_500);
  await expect(toastWith(page, name)).toHaveCount(0);
});

/**
 * Активные подписки на канал по кадрам WebSocket — без доступа к supabase-клиенту приложения (его не выставляем
 * наружу ради теста). Протокол Phoenix: клиент шлёт phx_join / phx_leave с topic «realtime:<имя канала>».
 * Формат кадра у realtime-js 2.x (vsn 2.0.0) — массив [join_ref, ref, topic, event, payload]; объектный (vsn 1.0.0)
 * тоже разбираем, чтобы обновление библиотеки не сломало тест молча. Закрытый сокет уносит все свои каналы.
 */
function trackChannels(page: Page, channelPrefix: string): () => number {
  const active = new Map<WebSocket, number>();
  const parse = (payload: string | Buffer): { topic: string; event: string } | null => {
    if (typeof payload !== "string") return null;
    try {
      const msg: unknown = JSON.parse(payload);
      if (Array.isArray(msg)) return { topic: String(msg[2]), event: String(msg[3]) };
      if (msg && typeof msg === "object") {
        const { topic, event } = msg as { topic?: unknown; event?: unknown };
        return { topic: String(topic), event: String(event) };
      }
    } catch {
      // Не JSON (бинарный broadcast) — каналов не касается.
    }
    return null;
  };
  page.on("websocket", (ws) => {
    if (!ws.url().includes("/realtime/")) return;
    active.set(ws, 0);
    let closed = false;
    ws.on("framesent", ({ payload }) => {
      const msg = parse(payload);
      if (closed || !msg || !msg.topic.startsWith(`realtime:${channelPrefix}`)) return;
      if (msg.event === "phx_join") active.set(ws, (active.get(ws) ?? 0) + 1);
      if (msg.event === "phx_leave") active.set(ws, Math.max(0, (active.get(ws) ?? 0) - 1));
    });
    ws.on("close", () => {
      closed = true;
      active.set(ws, 0);
    });
  });
  return () => [...active.values()].reduce((sum, n) => sum + n, 0);
}

test("выход и повторный вход: ровно один канал заявок, ошибок в консоли нет", async ({ page, manager }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const requestsChannels = trackChannels(page, "requests:");

  await login(page, manager, "/bookings");
  await expect(connection(page)).toHaveText("● онлайн", { timeout: 30_000 });
  await expect.poll(requestsChannels).toBe(1);

  await page.getByRole("button", { name: "Выйти" }).click();
  // BUG-008: redirect — ровно исходный экран, не вложенный сам в себя /login?redirect=/login?…
  await expect(page).toHaveURL(/\/login\?redirect=%2Fbookings/);
  await expect.poll(requestsChannels).toBe(0);

  // Тот же SPA без перезагрузки — именно здесь утёк бы канал прошлой сессии.
  await page.getByLabel("Email").fill(manager.email);
  await page.getByLabel("Пароль").fill(manager.password);
  await page.getByRole("button", { name: "Войти" }).click();
  await expect(connection(page)).toHaveText("● онлайн", { timeout: 30_000 });
  // Вернулись туда, откуда вышли.
  await expect(page).toHaveURL(/\/bookings/);
  await expect.poll(requestsChannels).toBe(1);
  // Не «на миг стало 1»: держится.
  await page.waitForTimeout(2_000);
  expect(requestsChannels()).toBe(1);

  expect(errors).toEqual([]);
});
