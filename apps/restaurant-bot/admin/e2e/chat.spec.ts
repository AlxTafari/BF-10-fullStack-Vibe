// Чат гостей в админке (S06, S06b). Курсорную склейку страниц и RPC покрывают юнит-тесты (cursor.test) и
// tests/chat.integration; здесь — экран: непрочитанные гаснут после открытия, прокрутка вверх догружает старые,
// менеджер подключается, отвечает, видит недоставку и отключается.
//
// Edge Function manager-chat в этих тестах подменена (page.route): настоящая шлёт сообщение в Telegram, а гость
// тестовый. Заглушка делает в БД то же, что сервис managerChat: ставит/снимает handoff_until и записывает
// реплику с meta.manager. Саму функцию проверяют deno-тесты бота; здесь проверяется UI и его контракт с ней.
import type { Page, Route } from "@playwright/test";
import { deliveryError } from "../src/domain/handoff";
import { expect, login, skipWithoutDb, test } from "./support/fixtures";
import { type World, uniq } from "./support/world";

skipWithoutDb();

const MINUTE = 60_000;
const feedOf = (page: Page) => page.getByRole("log", { name: "Переписка" });

test("непрочитанные гаснут после открытия; прокрутка вверх догружает старые сообщения", async ({ page, manager, world }) => {
  const guest = uniq("Гость чата");
  const conv = await world.conversation(manager.restaurantId, guest);
  // 45 сообщений: страница — 30, значит первые 15 придут только догрузкой. Время по минутам — порядок однозначен.
  const start = Date.now() - 60 * MINUTE;
  const pad = (i: number) => String(i).padStart(2, "0");
  await world.messages(
    conv,
    Array.from({ length: 45 }, (_, i) => ({
      direction: i % 2 === 0 ? ("in" as const) : ("out" as const),
      text: `msg-${pad(i + 1)}`,
      created_at: new Date(start + i * MINUTE).toISOString(),
    })),
  );

  await login(page, manager, "/chats");
  const chatsNav = page.getByRole("link", { name: /Чаты/ });
  await expect(chatsNav.getByLabel("требуют внимания: 1")).toBeVisible();
  const item = page.getByRole("link", { name: new RegExp(guest) });
  await expect(item.getByLabel(/непрочитанных:/)).toBeVisible();

  await item.click();
  const feed = feedOf(page);
  await expect(feed.getByText("msg-45", { exact: true })).toBeVisible();
  // Открыт внизу, самые старые ещё не загружены.
  await expect(feed.getByText("msg-01", { exact: true })).toHaveCount(0);

  // Открыли и дочитали до низа — отметка прочтения уходит, бейджи гаснут без перезагрузки.
  await expect(chatsNav.getByLabel(/требуют внимания/)).toHaveCount(0);
  await expect(item.getByLabel(/непрочитанных:/)).toHaveCount(0);

  // Программная прокрутка тоже порождает scroll — как колесо мыши.
  await feed.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(feed.getByText("msg-01", { exact: true })).toBeAttached();
  // Новые при этом на месте: старые дописались сверху, а не заменили страницу.
  await expect(feed.getByText("msg-45", { exact: true })).toBeAttached();
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface ManagerChatBody {
  action: string;
  conversation_id: string;
  text?: string;
}

/**
 * Заглушка manager-chat. Ответы — в формате функции (ManagerReplyResult и т.п. в api/chatApi.ts).
 * Текст со словом «blocked» имитирует гостя, заблокировавшего бота: delivery = blocked, в историю не пишется.
 */
async function stubManagerChat(page: Page, world: World): Promise<ManagerChatBody[]> {
  const calls: ManagerChatBody[] = [];
  let handoffUntil: string | null = null;
  await page.route("**/functions/v1/manager-chat", async (route: Route) => {
    // Админка и Supabase на разных origin — браузер шлёт preflight.
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const body = route.request().postDataJSON() as ManagerChatBody;
    calls.push(body);
    const conversations = world.service.from("conversations");

    if (body.action === "join") {
      handoffUntil = new Date(Date.now() + 30 * MINUTE).toISOString();
      await conversations.update({ handoff_until: handoffUntil }).eq("id", body.conversation_id);
      return route.fulfill({ json: { handoffUntil, delivery: "sent" }, headers: CORS });
    }
    if (body.action === "reply") {
      if (body.text?.includes("blocked")) return route.fulfill({ json: { handoffUntil, delivery: "blocked" }, headers: CORS });
      await world.messages(body.conversation_id, [{ direction: "out", text: body.text ?? "", meta: { manager: true } }]);
      return route.fulfill({ json: { handoffUntil, delivery: "sent", recorded: true }, headers: CORS });
    }
    if (body.action === "leave") {
      handoffUntil = null;
      await conversations.update({ handoff_until: null }).eq("id", body.conversation_id);
      return route.fulfill({ json: { delivery: "sent" }, headers: CORS });
    }
    return route.fulfill({ status: 400, json: { error: "bad_request" }, headers: CORS });
  });
  return calls;
}

test("менеджер подключается, отвечает, видит недоставку и отключается", async ({ page, manager, world }) => {
  const conv = await world.conversation(manager.restaurantId);
  await world.messages(conv, [{ direction: "in", text: "Здравствуйте, можно вопрос?" }]);
  const calls = await stubManagerChat(page, world);

  await login(page, manager, `/chats/${conv}`);
  const feed = feedOf(page);
  await expect(feed.getByText("Здравствуйте, можно вопрос?")).toBeVisible();

  // Без подключения писать нельзя — поля ввода нет.
  const input = page.getByRole("textbox", { name: "Сообщение гостю" });
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: "Подключиться к чату" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Вы в чате" })).toBeVisible();

  // Enter отправляет; реплика приходит в ленту по Realtime (оптимистичной вставки нет) с подписью «Менеджер».
  const reply = uniq("Ответ менеджера");
  await input.fill(reply);
  await input.press("Enter");
  const bubble = feed.locator("div", { hasText: reply }).last();
  await expect(bubble).toBeVisible({ timeout: 30_000 });
  await expect(bubble).toContainText("Менеджер");
  await expect(input).toHaveValue("");

  // Недоставленное не теряется: причина видна, текст остаётся в поле для повтора.
  const blocked = `${uniq("Ответ")} blocked`;
  await input.fill(blocked);
  await page.getByRole("button", { name: "Отправить" }).click();
  await expect(page.getByRole("alert").filter({ hasText: deliveryError("blocked") ?? "" })).toBeVisible();
  await expect(input).toHaveValue(blocked);
  await expect(feed.getByText(blocked)).toHaveCount(0);

  await page.getByRole("button", { name: "Отключиться" }).click();
  await expect(page.getByRole("button", { name: "Подключиться к чату" })).toBeVisible();

  expect(calls.map((c) => c.action)).toEqual(["join", "reply", "reply", "leave"]);
  expect(calls.every((c) => c.conversation_id === conv)).toBe(true);
});
