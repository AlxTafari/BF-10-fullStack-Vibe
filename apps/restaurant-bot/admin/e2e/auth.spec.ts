// Вход и guard маршрутов (S04). Юнит-тесты проверяют safeRedirect и схему формы по отдельности; здесь — что они
// собраны правильно: guard на _authed, возврат на исходный адрес, экран «нет доступа» для чужого аккаунта.
import { expect, login, skipWithoutDb, test } from "./support/fixtures";

skipWithoutDb();

test("без сессии защищённый адрес ведёт на вход, после входа возвращает на него же", async ({ page, manager }) => {
  await page.goto("/bookings?tab=confirmed");

  // Guard кладёт исходный адрес в ?redirect=.
  await expect(page).toHaveURL(/\/login\?redirect=/);
  await expect(page.getByRole("heading", { name: "Вход в админку" })).toBeVisible();

  await page.getByLabel("Email").fill(manager.email);
  await page.getByLabel("Пароль").fill(manager.password);
  await page.getByRole("button", { name: "Войти" }).click();

  await expect(page).toHaveURL(/\/bookings\?.*tab=confirmed/);
  await expect(page.getByRole("heading", { name: "Брони" })).toBeVisible();
});

test("неверный пароль: общая ошибка, остаёмся на форме", async ({ page, manager }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(manager.email);
  await page.getByLabel("Пароль").fill("wrong-password");
  await page.getByRole("button", { name: "Войти" }).click();

  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("внешний redirect игнорируется: после входа остаёмся в админке", async ({ page, manager }) => {
  // «//evil.example» браузер считает внешним адресом — safeRedirect должен заменить его на «/».
  await page.goto("/login?redirect=//evil.example/steal");
  await page.getByLabel("Email").fill(manager.email);
  await page.getByLabel("Пароль").fill(manager.password);
  await page.getByRole("button", { name: "Войти" }).click();

  // «/» сам переадресует на «/menu».
  await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/menu/);
});

test("уже вошёл: /login переадресует внутрь админки", async ({ page, manager }) => {
  await login(page, manager, "/bookings");
  await page.goto("/login");
  await expect(page).toHaveURL(/\/menu/);
});

test("аккаунт без ресторана видит «Нет доступа» и может выйти", async ({ page, world }) => {
  const outsider = await world.user("outsider");
  await page.goto("/bookings");
  await page.getByLabel("Email").fill(outsider.email);
  await page.getByLabel("Пароль").fill(outsider.password);
  await page.getByRole("button", { name: "Войти" }).click();

  await expect(page.getByRole("heading", { name: "Нет доступа к ресторану" })).toBeVisible();
  // Навигации админки нет — данных ресторана не показываем.
  await expect(page.getByRole("link", { name: "Брони" })).toHaveCount(0);

  await page.getByRole("button", { name: "Выйти" }).click();
  await expect(page).toHaveURL(/\/login/);
});
