-- Три исправления бота:
--   1. BUG-005: conversations.state_epoch — метка поколения сценария. Долгий ход AI не перезаписывает то, что гость
--      или менеджер успел отменить, пока модель думала.
--   2. BUG-006: отмена брони гостем и её ожидающего изменения — одной транзакцией (RPC).
--   3. BUG-004: возврат личного адреса диалогам, у которых chat_id перезаписан группой.

-- ---------------------------------------------------------------- 1. Поколение сценария

-- Метка меняется при каждой записи state, кроме черновика от агента: тот пишет state только при условии
-- «метка та же, что в начале хода» (conversationsRepo.saveAgentDraftState). Сравнивать сам state нельзя: «сценария нет»
-- до хода и «сценарий отменён» во время хода — одно и то же {}.
-- uuid, а не счётчик: PostgREST не умеет «state_epoch + 1», а новое случайное значение пишется обычным update.
alter table conversations add column state_epoch uuid not null default gen_random_uuid();

-- Тело — как в 20261111120000_manager_handoff.sql, добавлена смена state_epoch рядом со сбросом state.
-- create or replace сохраняет выданные права.
create or replace function begin_manager_handoff(p_conversation_id uuid)
returns table (chat_id bigint, was_active boolean, handoff_until timestamptz)
language plpgsql security definer set search_path = ''
as $$
declare
    v_restaurant_id uuid;
    v_until         timestamptz;
begin
    select c.restaurant_id, c.handoff_until into v_restaurant_id, v_until
    from public.conversations c where c.id = p_conversation_id
    for update;
    if not found or not public.is_manager_of(v_restaurant_id) then
        raise exception 'not_found';
    end if;

    return query
    update public.conversations c
    set handoff_until = now() + interval '30 minutes',
        state = '{}'::jsonb,
        state_epoch = gen_random_uuid()
    where c.id = p_conversation_id
    returning c.chat_id, coalesce(v_until > now(), false), c.handoff_until;
end;
$$;

-- ---------------------------------------------------------------- 2. Отмена брони гостем

-- Обе записи или ни одной: сбой каскада откатывает и отмену исходной брони, повтор начинает с начала.
-- Порядок блокировок «исходная бронь → её изменение» — как в set_booking_status, иначе взаимная блокировка
-- с менеджером, который в этот момент подтверждает изменение.
-- null — отменять нечего: уже закрыта, прошла или чужая (id из callback_data подделывается, поэтому диалог — в условии).
-- Флаг app.notify_guest не ставится: гость отменил сам, уведомлять его не о чем.
create function cancel_booking_by_guest(p_id uuid, p_conversation_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
    v_booking          public.booking_requests;
    v_change_cancelled boolean;
begin
    update public.booking_requests
        set status = 'cancelled'
        where id = p_id
          and conversation_id = p_conversation_id
          and status in ('pending', 'confirmed')
          and booking_at > p_now
        returning * into v_booking;
    if not found then
        return null;
    end if;

    update public.booking_requests
        set status = 'cancelled'
        where replaces_id = p_id and status = 'pending';
    v_change_cancelled := found;

    return jsonb_build_object('booking', to_jsonb(v_booking), 'change_cancelled', v_change_cancelled);
end;
$$;

-- Вызывает только бот (service_role): владельца заявки проверяет p_conversation_id, а не JWT.
revoke execute on function cancel_booking_by_guest(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function cancel_booking_by_guest(uuid, uuid, timestamptz) to service_role;

-- Уже возникшие «висящие» изменения закрытых броней: подтвердить их нельзя (original_not_active), очередь они засоряют.
update booking_requests ch
    set status = 'cancelled'
    from booking_requests o
    where ch.replaces_id = o.id
      and ch.status = 'pending'
      and o.status in ('cancelled', 'declined');

-- ---------------------------------------------------------------- 3. Личный адрес диалога

-- id группы в Telegram отрицательный, id личного чата равен id пользователя — восстанавливается точно.
-- external_user_id > 0: тестовые гости живут с отрицательными id, их не трогаем.
update conversations
    set chat_id = external_user_id
    where channel = 'telegram' and external_user_id > 0 and chat_id < 0;
