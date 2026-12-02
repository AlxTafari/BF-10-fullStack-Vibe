// Изменение брони в админке (S05 §5, шаги 11–13; TESTER.md). Матрицу переходов и каскады проверяет
// tests/status-rpc.integration.test.ts на уровне RPC; здесь — что экран показывает «Было → Стало», связь исходной
// брони с её изменением, подтверждающие диалоги и что после кнопки в БД именно тот итог, который обещан.
// Брони без conversation_id — гостю в Telegram ничего не уходит (см. support/world.ts).
import type { Locator, Page } from "@playwright/test";
import { guestsLabel } from "../src/domain/plural";
import { formatInZone } from "../src/domain/time";
import { expect, login, skipWithoutDb, test } from "./support/fixtures";
import { type World, uniq } from "./support/world";

skipWithoutDb();

/** Значение поля карточки: <dt>Было</dt><dd>…</dd>. */
const field = (sheet: Locator, label: string) => sheet.locator(`dt:text-is("${label}") + dd`);
const sheetOf = (page: Page) => page.getByRole("dialog", { name: "Бронь" });

/** Подтверждённая бронь на 2 гостей и запрос на её изменение: на сутки позже и на 4 гостей. */
async function seedChange(world: World, restaurantId: string) {
  const name = uniq("Мария");
  const original = await world.booking(restaurantId, { guest_name: name, inHours: 48, guests_count: 2, status: "confirmed" });
  const change = await world.booking(restaurantId, { guest_name: name, inHours: 72, guests_count: 4, replaces_id: original.id });
  return { name, original, change };
}

/** Кнопка в карточке → подтверждающий диалог → та же кнопка в диалоге. */
async function act(page: Page, label: string) {
  await sheetOf(page).getByRole("button", { name: label }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: label }).click();
}

test("запрос на изменение: метка в списке, «Было → Станет», подтверждение отменяет исходную", async ({ page, manager, world }) => {
  const { name, original, change } = await seedChange(world, manager.restaurantId);
  const tz = manager.timezone;

  await login(page, manager, "/bookings");
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("изменение");

  await row.click();
  const sheet = sheetOf(page);
  await expect(sheet.getByText("запрос на изменение")).toBeVisible();
  await expect(field(sheet, "Было")).toHaveText(`${formatInZone(original.booking_at, tz)}, ${guestsLabel(2)}`);
  await expect(field(sheet, "Станет")).toHaveText(`${formatInZone(change.booking_at, tz)}, ${guestsLabel(4)}`);

  // Исходная бронь знает о своём ожидающем изменении и ведёт на него.
  await page.goto(`/bookings/${original.id}?tab=confirmed`);
  await expect(sheet.getByText("Есть ожидающий запрос на изменение")).toBeVisible();
  await sheet.getByRole("link", { name: `${formatInZone(change.booking_at, tz)}, ${guestsLabel(4)}` }).click();
  await expect(field(sheet, "Станет")).toBeVisible();

  await act(page, "Подтвердить изменение");
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Статус: подтверждена" })).toBeVisible();

  // Одной транзакцией: изменение подтверждено, исходная отменена.
  await expect.poll(() => world.bookingStatus(change.id)).toBe("confirmed");
  expect(await world.bookingStatus(original.id)).toBe("cancelled");
});

test("отклонение изменения: исходная бронь остаётся подтверждённой", async ({ page, manager, world }) => {
  const { original, change } = await seedChange(world, manager.restaurantId);

  await login(page, manager, `/bookings/${change.id}?tab=pending`);
  await act(page, "Отклонить");
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Статус: отклонена" })).toBeVisible();

  await expect.poll(() => world.bookingStatus(change.id)).toBe("declined");
  expect(await world.bookingStatus(original.id)).toBe("confirmed");

  // В карточке исходной брони ожидающего изменения больше нет.
  await page.goto(`/bookings/${original.id}?tab=confirmed`);
  const sheet = sheetOf(page);
  await expect(sheet.getByText("Подтверждена")).toBeVisible();
  await expect(sheet.getByText("Есть ожидающий запрос на изменение")).toHaveCount(0);
});

test("отмена исходной брони каскадом отменяет её ожидающее изменение", async ({ page, manager, world }) => {
  const { name, original, change } = await seedChange(world, manager.restaurantId);

  await login(page, manager, `/bookings/${original.id}?tab=confirmed`);
  await act(page, "Отменить бронь");
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Статус: отменена" })).toBeVisible();

  await expect.poll(() => world.bookingStatus(original.id)).toBe("cancelled");
  expect(await world.bookingStatus(change.id)).toBe("cancelled");

  // Изменение ушло и из «Ожидают» (список вкладки читается заново при переходе на неё).
  // Закрываем карточку явно и ждём, пока она скроется: пока Sheet открыт, страница под ним aria-hidden.
  // (Escape сразу после подтверждающего диалога иногда достаётся ему, а не карточке.)
  await sheetOf(page).getByRole("button", { name: "Close" }).click();
  await expect(sheetOf(page)).toBeHidden();
  await page.getByRole("link", { name: "Ожидают" }).click();
  await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(0);
  await expect(page.getByText("Нет заявок, ожидающих ответа")).toBeVisible();
});
