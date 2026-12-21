import type { SupabaseClient } from "@supabase/supabase-js";
import type { BookingRequestRow, NewBookingRequest } from "../types.ts";
import { findByIdempotencyKey, insertIdempotent } from "./insertIdempotent.ts";

export function insertBookingRequest(
  client: SupabaseClient,
  row: NewBookingRequest,
): Promise<{ request: BookingRequestRow; created: boolean }> {
  return insertIdempotent<BookingRequestRow>(client, "booking_requests", row);
}

export function findBookingRequestByKey(client: SupabaseClient, key: string): Promise<BookingRequestRow | null> {
  return findByIdempotencyKey<BookingRequestRow>(client, "booking_requests", key);
}

export async function markBookingNotified(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client
    .from("booking_requests")
    .update({ manager_notified_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

// ---------------------------------------------------------------- «Мои заявки»
// Все выборки гостя фильтруются по conversation_id: id из callback_data подделывается, чужая заявка не должна находиться.

export async function listBookingsForConversation(
  client: SupabaseClient,
  conversationId: string,
  limit: number,
): Promise<BookingRequestRow[]> {
  const { data, error } = await client
    .from("booking_requests")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("booking_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as BookingRequestRow[];
}

export async function findBookingForConversation(
  client: SupabaseClient,
  id: string,
  conversationId: string,
): Promise<BookingRequestRow | null> {
  const { data, error } = await client
    .from("booking_requests")
    .select("*")
    .eq("id", id)
    .eq("conversation_id", conversationId)
    .maybeSingle();
  if (error) throw error;
  return data as BookingRequestRow | null;
}

/** Без проверки владельца — только для служебных нужд (текст уведомления менеджеру). */
export async function findBookingById(client: SupabaseClient, id: string): Promise<BookingRequestRow | null> {
  const { data, error } = await client.from("booking_requests").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  return data as BookingRequestRow | null;
}

export async function findPendingChange(client: SupabaseClient, originalId: string): Promise<BookingRequestRow | null> {
  const { data, error } = await client
    .from("booking_requests")
    .select("*")
    .eq("replaces_id", originalId)
    .eq("status", "pending")
    .maybeSingle();
  if (error) throw error;
  return data as BookingRequestRow | null;
}

/**
 * Отмена гостем вместе с ожидающим изменением — одной транзакцией (RPC cancel_booking_by_guest, BUG-006).
 * Условия внутри RPC: живой статус, бронь в будущем, своя заявка.
 * null — отменять нечего (уже отменена, прошла, чужая): повторное нажатие не даёт второго уведомления.
 */
export async function cancelBookingWithChange(
  client: SupabaseClient,
  id: string,
  conversationId: string,
  nowIso: string,
): Promise<{ booking: BookingRequestRow; changeCancelled: boolean } | null> {
  const { data, error } = await client.rpc("cancel_booking_by_guest", {
    p_id: id,
    p_conversation_id: conversationId,
    p_now: nowIso,
  });
  if (error) throw error;
  const result = data as { booking: BookingRequestRow; change_cancelled: boolean } | null;
  return result && { booking: result.booking, changeCancelled: result.change_cancelled };
}

/** Гость получил сообщение о решении менеджера (notify-guest). */
export async function markBookingGuestNotified(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client
    .from("booking_requests")
    .update({ guest_notified_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}
