// Данные для e2e: свой ресторан и свой менеджер на каждый тест, запись в БД сервисным ключом (мимо RLS — так
// «гость» и «бот» создают заявки и сообщения, не трогая интерфейс). Всё созданное удаляется в cleanup():
// ресторан каскадом уносит заявки, диалоги и сообщения, пользователь удаляется через Auth Admin API.
import { type SupabaseClient, createClient } from "@supabase/supabase-js";

const AUTH_OPTS = { auth: { persistSession: false, autoRefreshToken: false } } as const;

export const env = {
  url: process.env.SUPABASE_URL ?? "",
  anonKey: process.env.SUPABASE_ANON_KEY ?? "",
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
};
/** Без ключей в .env тесты пропускаются (как tests/*.integration), а не падают. */
export const enabled = Boolean(env.url && env.anonKey && env.serviceKey);

export const serviceClient = (): SupabaseClient => createClient(env.url, env.serviceKey, AUTH_OPTS);

const runId = Math.random().toString(36).slice(2, 8);
let counter = 0;
/** Уникальная метка для имён: найти «свою» строку в списке и не спутать с данными соседних тестов. */
export const uniq = (prefix: string) => `${prefix}-${runId}-${++counter}`;

const HOUR = 3_600_000;

export interface Credentials {
  email: string;
  password: string;
}

export interface BookingSeed {
  guest_name?: string;
  /** Через сколько часов от «сейчас» бронь. Будущее — иначе подтвердить нельзя (booking_in_past). */
  inHours?: number;
  guests_count?: number;
  status?: "pending" | "confirmed" | "declined" | "cancelled";
  replaces_id?: string | null;
}

export class World {
  readonly service = serviceClient();
  readonly restaurantIds: string[] = [];
  readonly userIds: string[] = [];

  /** Пользователь Auth с подтверждённой почтой. Регистрация в проекте закрыта — только через Admin API. */
  async user(label: string): Promise<Credentials & { id: string }> {
    const email = `e2e-${uniq(label)}@example.test`;
    const password = `pw-${crypto.randomUUID()}`;
    const created = await this.service.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw new Error(`e2e user ${label}: ${created.error?.message}`);
    this.userIds.push(created.data.user.id);
    return { email, password, id: created.data.user.id };
  }

  async restaurant(): Promise<{ id: string; timezone: string }> {
    const res = await this.service
      .from("restaurants")
      .insert({ name: uniq("e2e-restaurant") })
      .select("id, timezone")
      .single();
    if (res.error) throw new Error(`e2e restaurant: ${res.error.message}`);
    this.restaurantIds.push(res.data.id);
    return res.data;
  }

  /** Менеджер своего ресторана — то, с чем работает почти каждый тест. */
  async manager(): Promise<Credentials & { restaurantId: string; timezone: string }> {
    const restaurant = await this.restaurant();
    const user = await this.user("manager");
    const link = await this.service.from("restaurant_managers").insert({ user_id: user.id, restaurant_id: restaurant.id });
    if (link.error) throw new Error(`e2e manager link: ${link.error.message}`);
    return { email: user.email, password: user.password, restaurantId: restaurant.id, timezone: restaurant.timezone };
  }

  /**
   * Бронь «от гостя». Без conversation_id: триггер notify_guest_on_booking_decision тогда никому не пишет —
   * смена статуса в тесте не уходит в настоящий Telegram.
   */
  async booking(restaurantId: string, seed: BookingSeed = {}) {
    const res = await this.service
      .from("booking_requests")
      .insert({
        restaurant_id: restaurantId,
        guest_name: seed.guest_name ?? uniq("Гость"),
        contact: "+30 231 000 0000",
        booking_at: new Date(Date.now() + (seed.inHours ?? 48) * HOUR).toISOString(),
        guests_count: seed.guests_count ?? 2,
        status: seed.status ?? "pending",
        replaces_id: seed.replaces_id ?? null,
        idempotency_key: uniq("e2e-booking"),
      })
      .select("*")
      .single();
    if (res.error) throw new Error(`e2e booking: ${res.error.message}`);
    return res.data as { id: string; guest_name: string; booking_at: string; guests_count: number; status: string };
  }

  async bookingStatus(id: string): Promise<string> {
    const res = await this.service.from("booking_requests").select("status").eq("id", id).single();
    if (res.error) throw new Error(`e2e booking status: ${res.error.message}`);
    return res.data.status as string;
  }

  /** Диалог гостя в Telegram. external_user_id отрицательный — настоящих пользователей Telegram с таким нет. */
  async conversation(restaurantId: string, displayName = uniq("Гость чата")): Promise<string> {
    counter += 1;
    const res = await this.service
      .from("conversations")
      .insert({
        restaurant_id: restaurantId,
        external_user_id: -(100_000 + counter + (Date.now() % 100_000)),
        chat_id: -counter,
        display_name: displayName,
      })
      .select("id")
      .single();
    if (res.error) throw new Error(`e2e conversation: ${res.error.message}`);
    return res.data.id;
  }

  async messages(
    conversationId: string,
    rows: Array<{ direction: "in" | "out"; text: string; created_at?: string; meta?: Record<string, unknown> }>,
  ): Promise<void> {
    const res = await this.service.from("messages").insert(rows.map((r) => ({ conversation_id: conversationId, kind: "text", ...r })));
    if (res.error) throw new Error(`e2e messages: ${res.error.message}`);
  }

  async cleanup(): Promise<void> {
    if (this.restaurantIds.length > 0) await this.service.from("restaurants").delete().in("id", this.restaurantIds);
    for (const id of this.userIds) await this.service.auth.admin.deleteUser(id);
  }
}

/**
 * Прогрев Realtime (S07, см. tests/chat.integration.test.ts). После простоя SUBSCRIBED приходит раньше, чем сервер
 * реально начинает отдавать postgres_changes: первое событие теряется или идёт десятки секунд. Браузерный тест
 * этого не переживёт — заявка, чьё событие потерялось, в списке не появится вовсе. Поэтому до тестов шлём пробы
 * из Node в отдельном ресторане, пока одна не дойдёт. Пробы чужие для менеджеров тестов: их не видно в админке.
 */
export async function warmUpRealtime(): Promise<void> {
  const world = new World();
  const manager = await world.manager();
  const client = createClient(env.url, env.anonKey, AUTH_OPTS);
  try {
    const signIn = await client.auth.signInWithPassword({ email: manager.email, password: manager.password });
    if (signIn.error) throw new Error(`warm-up sign in: ${signIn.error.message}`);
    client.realtime.setAuth(signIn.data.session.access_token);

    let received = false;
    const channel = client.channel(uniq("e2e-warmup")).on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "booking_requests", filter: `restaurant_id=eq.${manager.restaurantId}` },
      () => {
        received = true;
      },
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("warm-up: подписка не стала SUBSCRIBED за 20 с")), 20_000);
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    for (let probe = 0; probe < 12 && !received; probe++) {
      await world.booking(manager.restaurantId, { guest_name: `warmup ${probe}` });
      const until = Date.now() + 5_000;
      while (!received && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
    }
    await client.removeChannel(channel);
    if (!received) throw new Error("Realtime не прогрелся за 60 с: проект Supabase недоступен?");
  } finally {
    await world.cleanup();
  }
}
