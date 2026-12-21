import type { SupabaseClient } from "@supabase/supabase-js";
import { advanceBooking, bookingScreen, startBooking } from "../domain/bookingFlow.ts";
import { applyBookingDraft, type BookingDraftInput, type BookingDraftOutcome } from "../domain/bookingDraft.ts";
import {
  type AdvanceResult,
  type BookingState,
  type DraftOutcome,
  type FlowEnv,
  type FlowErrorCode,
  type FlowInput,
  type FlowState,
  type GuestRequestKind,
  type GuestRequestState,
  parseFlowState,
} from "../domain/flowState.ts";
import { advanceGuestRequest, guestRequestScreen, startGuestRequest } from "../domain/guestRequestFlow.ts";
import {
  applyGuestRequestDraft,
  type GuestRequestDraftField,
  type GuestRequestDraftInput,
} from "../domain/guestRequestDraft.ts";
import { clearStateIfDraft, findConversationById, saveAgentDraftState, setConversationState } from "../repositories/conversationsRepo.ts";
import { findBookingRequestByKey } from "../repositories/bookingRequestsRepo.ts";
import { findGuestRequestByKey } from "../repositories/guestRequestsRepo.ts";
import { getRestaurant } from "../repositories/restaurantsRepo.ts";
import { isHandoffActive } from "../domain/managerChat.ts";
import type { BookingRequestRow, ConversationRow, GuestRequestRow } from "../types.ts";
import { type BookingFieldErrors, createBookingRequest } from "./bookingRequests.ts";
import { getMyBooking } from "./myRequests.ts";
import { createGuestRequest, type GuestRequestFieldErrors } from "./guestRequests.ts";

/**
 * Живое состояние сценария из диалога. null — сценария нет: `{}`, битые данные
 * или сценарий брошен дольше FLOW_TTL (истёкшее состояние считаем отсутствующим).
 * Диалог уже прочитан в начале апдейта, лишний запрос не нужен.
 */
export function getFlowState(conversation: ConversationRow, now: Date = new Date()): FlowState | null {
  return parseFlowState(conversation.state, now);
}

/** Возвращает новую метку поколения сценария (state_epoch). */
export async function saveFlowState(client: SupabaseClient, conversationId: string, state: FlowState): Promise<string> {
  return await setConversationState(client, conversationId, state as unknown as Record<string, unknown>);
}

/**
 * Сбрасывает сценарий: state = {}. Вызывать и когда сценария нет: новая метка поколения не даст ходу агента,
 * который ещё идёт, записать черновик после отмены (BUG-005).
 */
export async function cancelFlow(client: SupabaseClient, conversationId: string): Promise<void> {
  await setConversationState(client, conversationId, {});
}

// ---------------------------------------------------------------- запуск и шаги сценария

/** Гость из текущего апдейта Telegram: для кнопок «Использовать мой @username» / «Использовать Telegram». */
export interface GuestIdentity {
  /** @username без @. */
  username: string | null;
  /** Имя из профиля Telegram. */
  firstName: string | null;
}

async function loadEnv(client: SupabaseClient, guest: GuestIdentity): Promise<FlowEnv> {
  const restaurant = await getRestaurant(client);
  if (!restaurant) throw new Error("ресторан не заведён");
  return {
    now: new Date(),
    timeZone: restaurant.timezone,
    openingHours: restaurant.opening_hours,
    username: guest.username,
    firstName: guest.firstName,
    newDraftId: () => crypto.randomUUID(),
  };
}

/** Начинает новый сценарий (перезаписывает прежний) и возвращает, что показать гостю. */
export async function startFlow(
  client: SupabaseClient,
  conversationId: string,
  flow: FlowState["flow"],
  guest: GuestIdentity,
): Promise<AdvanceResult> {
  const env = await loadEnv(client, guest);
  const result = flow === "booking" ? startBooking(env) : startGuestRequest(env);
  await saveFlowState(client, conversationId, result.state);
  return result;
}

/**
 * Начинает сценарий изменения существующей брони. null — менять нельзя (не своя, не активна,
 * уже изменение или изменение уже запрошено): вызывающий покажет карточку заново.
 */
export async function startChangeFlow(
  client: SupabaseClient,
  conversationId: string,
  bookingId: string,
  guest: GuestIdentity,
): Promise<AdvanceResult | null> {
  const env = await loadEnv(client, guest);
  const details = await getMyBooking(client, conversationId, bookingId, env.now);
  if (!details?.canChange) return null;
  const { booking } = details;
  const result = startBooking(env, {
    replacesId: booking.id,
    guests: booking.guests_count,
    name: booking.guest_name,
    contact: booking.contact,
    comment: booking.comment,
  });
  await saveFlowState(client, conversationId, result.state);
  return result;
}

/**
 * Экран текущего шага без изменений и записи — запасной ответ, когда агент не разобрал поправку на карточке (S09):
 * карточка та же, сверху причина. Не advance: тот дописал бы текст гостя в пожелания.
 */
export async function currentFlowScreen(
  client: SupabaseClient,
  state: FlowState,
  guest: GuestIdentity,
  error?: FlowErrorCode,
): Promise<AdvanceResult> {
  const env = await loadEnv(client, guest);
  const screen = state.flow === "booking" ? bookingScreen(state, env) : guestRequestScreen(state, env);
  return { state, reply: error ? { screen, error } : { screen } };
}

/**
 * Применяет ввод гостя к живому сценарию, сохраняет новое состояние, возвращает ответ.
 * epoch — новая метка поколения: если дальше текст разбирает агент, его ход начинается с неё. null — запись не делалась.
 */
export async function continueFlow(
  client: SupabaseClient,
  conversationId: string,
  state: FlowState,
  input: FlowInput,
  guest: GuestIdentity,
): Promise<AdvanceResult & { epoch: string | null }> {
  const env = await loadEnv(client, guest);
  const result = state.flow === "booking"
    ? advanceBooking(state, input, env)
    : advanceGuestRequest(state, input, env);
  // «Отправить» состояние не пишет: дальше submitFlow работает с ним в памяти. Иначе при двойном тапе отставший
  // обработчик (прочитал диалог до чужой отправки) записал бы уже отправленный черновик обратно, снова «выиграл» его
  // в clearStateIfDraft и ответил гостю второй раз (S07). При сбое вставки в БД остаётся сводка — повтор работает.
  const epoch = result.reply.screen.screen === "submit" ? null : await saveFlowState(client, conversationId, result.state);
  return { ...result, epoch };
}

// ---------------------------------------------------------------- черновик от агента (S09)

/**
 * Поля брони, разобранные агентом из фразы гостя, → тот же черновик, что у кнопок (§4.7). Заявку не создаёт.
 * current — живой сценарий на момент вызова (за ход агент может вызвать draft несколько раз, поэтому передаётся
 * последним известным, а не перечитывается из диалога).
 * epoch — метка поколения на начало хода. null в ответе — сценарий с тех пор изменили без агента, черновик не записан.
 */
export async function draftBookingFromAgent(
  client: SupabaseClient,
  conversationId: string,
  current: FlowState | null,
  input: BookingDraftInput,
  guest: GuestIdentity,
  epoch: string,
): Promise<BookingDraftOutcome | null> {
  const env = await loadEnv(client, guest);
  const outcome = applyBookingDraft(current, input, env);
  return await saveAgentDraft(client, conversationId, outcome.result.state, epoch) ? outcome : null;
}

/** То же для обращения менеджеру (§4.16). */
export async function draftGuestRequestFromAgent(
  client: SupabaseClient,
  conversationId: string,
  current: FlowState | null,
  input: GuestRequestDraftInput,
  guest: GuestIdentity,
  epoch: string,
): Promise<DraftOutcome<GuestRequestDraftField> | null> {
  const env = await loadEnv(client, guest);
  const outcome = applyGuestRequestDraft(current, input, env);
  return await saveAgentDraft(client, conversationId, outcome.result.state, epoch) ? outcome : null;
}

function saveAgentDraft(client: SupabaseClient, conversationId: string, state: FlowState, epoch: string): Promise<boolean> {
  return saveAgentDraftState(client, conversationId, state as unknown as Record<string, unknown>, epoch);
}

/**
 * Ход агента устарел, пока модель думала (BUG-005)? started — диалог в начале хода; inFlow — ответ несёт шаг сценария.
 * Менеджер подключился — бот молчит с любым ответом. Сценарий отменён или продвинут — молчит только ответ с шагом:
 * обычный ответ на вопрос («есть парковка?») нужен гостю, даже если он успел открыть меню.
 */
export async function isAgentTurnOutdated(client: SupabaseClient, started: ConversationRow, inFlow: boolean): Promise<boolean> {
  const current = await findConversationById(client, started.id);
  if (!current) return true;
  const now = new Date();
  if (isHandoffActive(current.handoff_until, now) && !isHandoffActive(started.handoff_until, now)) return true;
  return inFlow && current.state_epoch !== started.state_epoch;
}

// ---------------------------------------------------------------- отправка заявки

/**
 * `created` — эта обработка создала заявку (уведомить менеджера). `claimed` — эта обработка первой
 * закрыла черновик (ответить гостю). При двойном тапе гость получает ровно один ответ, а не серию.
 */
export type SubmitResult =
  | { ok: true; kind: "booking"; request: BookingRequestRow; created: boolean; claimed: boolean }
  | { ok: true; kind: "guest_request"; request: GuestRequestRow; created: boolean; claimed: boolean }
  | { ok: false; errors: BookingFieldErrors | GuestRequestFieldErrors };

/**
 * Создаёт заявку из подтверждённого черновика. Состояние сценария очищается только после
 * успешной вставки: если она упала (исключение), гость нажмёт «Отправить» ещё раз и получит ту же заявку.
 * `created: false` — заявка уже была (двойной тап, повторная доставка): уведомлять менеджера не нужно.
 */
export async function submitFlow(
  client: SupabaseClient,
  conversationId: string,
  state: FlowState,
): Promise<SubmitResult> {
  if (state.flow === "booking") {
    const d = (state as BookingState).data;
    const r = await createBookingRequest(client, {
      conversationId,
      draftId: state.draftId,
      date: d.date ?? "",
      time: d.time ?? "",
      guests: d.guests ?? 0,
      name: d.name ?? "",
      contact: d.contact ?? "",
      comment: d.comment ?? null,
      replacesId: (state as BookingState).change?.replacesId,
    });
    if (!r.ok) return r;
    const claimed = await clearStateIfDraft(client, conversationId, state.draftId);
    return { ok: true, kind: "booking", request: r.request, created: r.created, claimed };
  }

  const d = (state as GuestRequestState).data;
  const r = await createGuestRequest(client, {
    conversationId,
    draftId: state.draftId,
    // Неполные данные не маскируем «значениями по умолчанию»: отсутствующий тип отклонит валидация сервиса.
    kind: d.kind as GuestRequestKind,
    text: d.text ?? "",
    contact: d.contact ?? null,
  });
  if (!r.ok) return r;
  const claimed = await clearStateIfDraft(client, conversationId, state.draftId);
  return { ok: true, kind: "guest_request", request: r.request, created: r.created, claimed };
}

/**
 * Черновик уже отправлен? Нужно для кнопок старой сводки: «Отправить» после успешной отправки
 * (двойной тап, повторное нажатие) бот молча игнорирует, а не пишет «заявка неактуальна» —
 * иначе гость решит, что отправка не удалась, и создаст заявку заново.
 */
export async function isDraftSubmitted(client: SupabaseClient, conversationId: string, draftId: string): Promise<boolean> {
  const [booking, guest] = await Promise.all([
    findBookingRequestByKey(client, `booking:${conversationId}:${draftId}`),
    findGuestRequestByKey(client, `guest:${conversationId}:${draftId}`),
  ]);
  return booking !== null || guest !== null;
}
