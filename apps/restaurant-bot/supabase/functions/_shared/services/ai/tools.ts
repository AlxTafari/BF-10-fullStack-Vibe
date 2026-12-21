// Реестр tools агента (S09): имя → схема для модели + вызов сервиса ядра (ADR-004: сервисы про AI не знают,
// адаптер — здесь). Tools читают данные; draftBooking и draftGuestRequest пишут только черновик сценария
// (conversations.state) — то же, что гость может сделать кнопками. flagThreat ставит пометку диалогу для менеджера —
// единственная запись по решению агента, от имени гостя она ничего не делает. Создание брони и обращения — только
// кнопкой гостя «Отправить» под карточкой; reply — финальный ответ, не данные.
//
// Аргументы приходят от модели, а значит, косвенно от гостя: проверяем каждый, как ввод пользователя.
// Ответы tools — только гостевые данные. Блюдо в стоп-листе отдаётся с available: false во всех tools (S10 §4.3,
// вместо правила S09 «стоп-лист = отсутствующее блюдо»): гость получает информацию о блюде и узнаёт, что сейчас
// оно закончилось. Неопубликованные отсекает уже репозиторий.
import type { SupabaseClient } from "@supabase/supabase-js";
import { EU_ALLERGEN_CODES, isAllergenCode } from "../../domain/allergens.ts";
import { KNOWLEDGE_QUERY_MAX_LENGTH } from "../../domain/knowledgeSearch.ts";
import { SUGGESTION_KINDS } from "../../domain/aiSuggestions.ts";
import { formatLocalDateTime } from "../../domain/zonedTime.ts";
import type { Embedder, LlmToolCall, LlmToolSchema } from "../../llm/types.ts";
import type { BookingDraftInput } from "../../domain/bookingDraft.ts";
import { type AdvanceResult, type FlowState, GUEST_REQUEST_KINDS } from "../../domain/flowState.ts";
import { isContactRequired } from "../../domain/guestRequestFlow.ts";
import { FLAG_REASON_MAX_LENGTH, flagThreat } from "../conversations.ts";
import { getFaqAnswer, listFaq } from "../faq.ts";
import { draftBookingFromAgent, draftGuestRequestFromAgent, type GuestIdentity } from "../flow.ts";
import { type KnowledgeMatch, searchKnowledge } from "../knowledgeSearch.ts";
import { type DishSummary, filterMenuByAllergens, getDishDetails, listMenuCategories, searchMenu } from "../menu.ts";
import { getMyBooking, listMyRequests } from "../myRequests.ts";
import { getRestaurantInfo } from "../restaurantInfo.ts";

/**
 * Сценарий диалога внутри хода. state — живой черновик (вначале — из conversations.state), draft tools его
 * обновляют; changed — последний результат draft за ход: обработчик покажет под ответом кнопки этого шага.
 */
export interface FlowHolder {
  state: FlowState | null;
  changed: AdvanceResult | null;
  /**
   * Очередь draft-вызовов: агент выполняет вызовы раунда параллельно, а два draft одного раунда читают и пишут один
   * черновик — второй затёр бы поля первого. Через очередь каждый видит результат предыдущего.
   */
  queue: Promise<unknown>;
  /** Метка поколения сценария на начало хода: черновик пишется, только пока она не сменилась (BUG-005). */
  epoch: string;
  /** Метка сменилась, черновик отклонён: ход больше не нужен, агент его заканчивает. */
  outdated: boolean;
}

/** Выполняет fn после предыдущих draft-вызовов хода. Сбой одного не останавливает очередь. */
function inDraftQueue<T>(flow: FlowHolder, fn: () => Promise<T>): Promise<T> {
  const run = flow.queue.then(fn);
  flow.queue = run.catch(() => {});
  return run;
}

export interface ToolContext {
  client: SupabaseClient;
  conversationId: string;
  /** Ресторан диалога (conversation.restaurant_id): по нему ищет searchKnowledge — не от модели и не «первый в БД». */
  restaurantId: string;
  now: Date;
  /** Конец хода агента (epoch ms): searchKnowledge оставляет до него время на ответ модели. */
  deadline: number;
  /** Эмбеддинги для searchKnowledge; null — нет ключа, поиск отвечает search_unavailable. */
  embed: Embedder | null;
  /** Гость Telegram: для кнопок «Использовать мой @username» / «Использовать Telegram» на шагах черновика. */
  guest: GuestIdentity;
  flow: FlowHolder;
}

type ToolResult = Record<string, unknown>;

/** Черновик не записан: сценарий изменили без агента. Модель этого не увидит — ход на этом заканчивается (agent.ts). */
const DRAFT_OUTDATED: ToolResult = { error: "draft_outdated" };

interface ToolDefinition {
  schema: LlmToolSchema;
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

/**
 * Финальный ответ агента: текст + кнопки одним вызовом (S09). Агент (agent.ts) заканчивает на нём ход,
 * сервисов он не вызывает. Кнопки — поле ответа, а не отдельный tool: модель не может пообещать кнопку
 * и забыть её выбрать, и ход стоит на один вызов модели меньше.
 */
export const REPLY = "reply";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Строка-аргумент: обрезанная, непустая, не длиннее max. Иначе undefined. */
function stringArg(args: Record<string, unknown>, key: string, max = 200): string | undefined {
  const value = args[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function idArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = stringArg(args, key, 36);
  return value && UUID.test(value) ? value.toLowerCase() : undefined;
}

const invalid = (what: string): ToolResult => ({ error: "invalid_arguments", details: what });

/**
 * Строка для черновика: без обрезки по длине — слишком длинное имя или текст должен отклонить валидатор поля
 * с понятной ошибкой (name_too_long), а не молча пропасть. Предел — только от мусора огромного размера.
 */
function draftString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value.slice(0, 5000) : undefined;
}

/** Что увидит гость под ответом: агенту — чтобы не обещал лишнего и не дублировал кнопки текстом. */
const guestSees = (ready: boolean) =>
  ready ? "summary card with a Send button: ask the guest to check it and press Send" : "buttons of the current step";

/**
 * Блюдо для модели: id нужен ей для getDishDetails и кнопки «Карточка блюда», гостю она его не показывает.
 * available: false — блюдо в стоп-листе (сейчас закончилось), промпт говорит, как об этом сказать.
 */
const dishForModel = (d: DishSummary) => ({ id: d.id, name: d.name, price: d.price, currency: d.currency, available: d.isAvailable });
const dishesForModel = (items: DishSummary[]) => items.map(dishForModel);

/** Результат поиска по базе знаний для модели: текст документа и состав подборки или текущие поля блюда. */
const knowledgeForModel = (m: KnowledgeMatch) =>
  m.source === "document"
    ? { source: "document", id: m.id, title: m.title, type: m.type, text: m.content, dishes: m.dishes }
    : { source: "dish", id: m.id, name: m.name, price: m.price, currency: m.currency, available: m.available };

const TOOLS: ToolDefinition[] = [
  {
    schema: {
      name: "getRestaurantInfo",
      description: "Restaurant name, description, address, phone and opening hours.",
      parameters: { type: "object", properties: {} },
    },
    async run(ctx) {
      const info = await getRestaurantInfo(ctx.client);
      return info ? { ...info } : { error: "not_found" };
    },
  },
  {
    schema: {
      name: "listFaq",
      description: "List of frequently asked questions (parking, kids, pets, payment, etc.). Use getFaqAnswer for the answer.",
      parameters: { type: "object", properties: {} },
    },
    async run(ctx) {
      return { questions: await listFaq(ctx.client) };
    },
  },
  {
    schema: {
      name: "getFaqAnswer",
      description: "Answer to one FAQ question by its id from listFaq.",
      parameters: {
        type: "object",
        properties: { faqId: { type: "string", description: "id from listFaq" } },
        required: ["faqId"],
      },
    },
    async run(ctx, args) {
      const faqId = idArg(args, "faqId");
      if (!faqId) return invalid("faqId must be an id from listFaq");
      const answer = await getFaqAnswer(ctx.client, { faqId });
      return answer ? { ...answer } : { error: "not_found" };
    },
  },
  {
    schema: {
      name: "listMenuCategories",
      description: "Menu categories (e.g. soups, hot dishes, desserts). Use searchMenu with categoryId to list a category.",
      parameters: { type: "object", properties: {} },
    },
    async run(ctx) {
      return { categories: await listMenuCategories(ctx.client) };
    },
  },
  {
    schema: {
      name: "searchMenu",
      description:
        "Menu dishes by a word from the dish name (query, in the menu's language) and/or by category. " +
        "For broad questions (\"what hot dishes do you have\") use categoryId from listMenuCategories. " +
        "available: false = sold out right now (stop list).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "word or part of the dish name, at least 2 letters" },
          categoryId: { type: "string", description: "id from listMenuCategories" },
        },
      },
    },
    async run(ctx, args) {
      const query = stringArg(args, "query", 100);
      const categoryId = idArg(args, "categoryId");
      if (!query && !categoryId) return invalid("pass query or categoryId");
      const result = await searchMenu(ctx.client, { query, categoryId });
      if (!result.ok) return invalid("query is too short or empty");
      return { dishes: dishesForModel(result.items), hasMore: result.hasMore };
    },
  },
  {
    schema: {
      name: "getDishDetails",
      description:
        "Full dish card: description, ingredients, allergens, portion, nutrition per portion. " +
        'allergens: list of EU allergen codes; [] means the restaurant stated "no allergens"; null means NOT specified. ' +
        "available: false = sold out right now (stop list).",
      parameters: {
        type: "object",
        properties: { dishId: { type: "string", description: "id from searchMenu or filterMenuByAllergens" } },
        required: ["dishId"],
      },
    },
    async run(ctx, args) {
      const dishId = idArg(args, "dishId");
      if (!dishId) return invalid("dishId must be an id from searchMenu");
      const dish = await getDishDetails(ctx.client, { dishId });
      if (!dish) return { error: "not_found" };
      // Стоп-лист — флаг available, как в остальных tools (см. шапку файла).
      const { is_available, ...card } = dish.card;
      return { id: dishId, ...card, available: is_available, category: dish.categoryName };
    },
  },
  {
    schema: {
      name: "filterMenuByAllergens",
      description:
        "Splits menu dishes by the guest's allergens: free (allergens specified, none of the given), " +
        "contains (has at least one), notSpecified (allergens unknown: never call these safe). " +
        "Map the guest's words to codes: nuts = tree nuts, peanuts separately, cereals_gluten = gluten, milk = lactose/dairy.",
      parameters: {
        type: "object",
        properties: {
          allergens: {
            type: "array",
            description: "EU allergen codes to avoid",
            items: { type: "string", enum: [...EU_ALLERGEN_CODES] },
          },
          categoryId: { type: "string", description: "optional: only this category, id from listMenuCategories" },
        },
        required: ["allergens"],
      },
    },
    async run(ctx, args) {
      const raw = Array.isArray(args.allergens) ? args.allergens : [];
      const allergens = [...new Set(raw.filter((c): c is string => typeof c === "string").filter(isAllergenCode))];
      if (allergens.length === 0) return invalid("allergens must be a non-empty list of EU allergen codes");
      const categoryId = idArg(args, "categoryId");
      const result = await filterMenuByAllergens(ctx.client, { allergens, categoryId });
      return {
        free: dishesForModel(result.free),
        contains: dishesForModel(result.contains),
        notSpecified: dishesForModel(result.unknown),
        truncated: result.truncated,
      };
    },
  },
  {
    schema: {
      name: "searchKnowledge",
      description:
        "Search the restaurant's knowledge base by meaning: history, team, concept, dish collections and wishes " +
        "(\"something light\", \"in tomato with cheese\"), drinks and wine pairing, events, service (banquets, payment, " +
        "delivery), seasonal offers. Also finds dishes by description, not only by name. Results: documents " +
        "(text; for a collection, dishes = its current dishes) and dishes. Empty results = nothing relevant found.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "what the guest is looking for, a short phrase in the guest's words" },
        },
        required: ["query"],
      },
    },
    async run(ctx, args) {
      const query = stringArg(args, "query", KNOWLEDGE_QUERY_MAX_LENGTH);
      if (!query) return invalid(`query must be a non-empty phrase up to ${KNOWLEDGE_QUERY_MAX_LENGTH} characters`);
      const found = await searchKnowledge(
        { client: ctx.client, embed: ctx.embed },
        { restaurantId: ctx.restaurantId, query, deadline: ctx.deadline },
      );
      // Причину (нет времени, таймаут, сбой) модели знать незачем: ответ один — отвечать остальными tools.
      if (!found.ok) return { error: "search_unavailable" };
      return { results: found.results.map(knowledgeForModel) };
    },
  },
  {
    schema: {
      name: "listMyRequests",
      description: "The guest's own table bookings (with status) and messages to the manager.",
      parameters: { type: "object", properties: {} },
    },
    async run(ctx) {
      const list = await listMyRequests(ctx.client, ctx.conversationId);
      return {
        bookings: list.bookings.map((b) => ({
          id: b.id,
          status: b.status,
          // Время брони — в зоне ресторана, как гость его и называл; UTC модель путает.
          at: formatLocalDateTime(new Date(b.booking_at), list.timeZone),
          guests: b.guests_count,
          isChangeRequest: b.replaces_id !== null,
        })),
        requests: list.requests.map((r) => ({ kind: r.kind, text: r.text, status: r.status })),
      };
    },
  },
  {
    schema: {
      name: "getMyBooking",
      description: "Details of one of the guest's bookings by id from listMyRequests: status, whether it can still be changed or cancelled.",
      parameters: {
        type: "object",
        properties: { bookingId: { type: "string", description: "id from listMyRequests" } },
        required: ["bookingId"],
      },
    },
    async run(ctx, args) {
      const bookingId = idArg(args, "bookingId");
      if (!bookingId) return invalid("bookingId must be an id from listMyRequests");
      // Чужая заявка — null по построению: сервис ищет только в диалоге этого гостя.
      const details = await getMyBooking(ctx.client, ctx.conversationId, bookingId, ctx.now);
      if (!details) return { error: "not_found" };
      const b = details.booking;
      return {
        status: b.status,
        at: formatLocalDateTime(new Date(b.booking_at), details.timeZone),
        guests: b.guests_count,
        comment: b.comment,
        hasPendingChange: details.pendingChange !== null,
        canCancel: details.canCancel,
        canChange: details.canChange,
      };
    },
  },
  {
    schema: {
      name: "draftBooking",
      description:
        "Fill the table booking draft with what the guest said. It does NOT create a booking: when the draft is complete the " +
        "guest sees a summary card and sends it with a button. Pass only values the guest actually gave in this conversation; " +
        "never invent a name, a phone or a username. Call it again to add or correct fields. Result: accepted, errors per field, " +
        "missing (ask the guest only for these), freeHours when the time was rejected. errors.contact = no_telegram_username: " +
        "the guest has no Telegram username, ask for a phone.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD; resolve 'tomorrow', 'on Friday' from the current local date" },
          time: { type: "string", description: "HH:00, whole hours only, 24h: 'at 7 pm' = 19:00" },
          guests: { type: "integer", description: "number of guests" },
          name: { type: "string", description: "name for the booking" },
          contact: { type: "string", description: "phone number or @username exactly as the guest gave it; never a placeholder" },
          useTelegram: {
            type: "boolean",
            description: "true when the guest wants to be contacted via their Telegram without naming the username " +
              "(\"по Телеграму\", \"в телеге\", \"по юзернейму\"): their real @username is filled in for you",
          },
          comment: { type: "string", description: "wishes the guest mentioned: high chair, window table, occasion (all of them, replaces the previous value)" },
        },
      },
    },
    async run(ctx, args) {
      const input: BookingDraftInput = {
        date: draftString(args, "date"),
        time: draftString(args, "time"),
        guests: typeof args.guests === "number" || typeof args.guests === "string" ? args.guests : undefined,
        name: draftString(args, "name"),
        contact: draftString(args, "contact"),
        useTelegram: args.useTelegram === true,
        comment: draftString(args, "comment"),
      };
      const o = await inDraftQueue(ctx.flow, async () => {
        const outcome = await draftBookingFromAgent(ctx.client, ctx.conversationId, ctx.flow.state, input, ctx.guest, ctx.flow.epoch);
        if (!outcome) {
          ctx.flow.outdated = true;
          return null;
        }
        ctx.flow.state = outcome.result.state;
        ctx.flow.changed = outcome.result;
        return outcome;
      });
      if (!o) return DRAFT_OUTDATED;
      const ready = o.result.state.step === "confirm";
      return {
        draft: o.result.state.data,
        accepted: o.accepted,
        errors: o.errors,
        missing: o.missing,
        ...(o.freeHours ? { freeHours: o.freeHours } : {}),
        ready,
        guestSees: guestSees(ready),
      };
    },
  },
  {
    schema: {
      name: "draftGuestRequest",
      description:
        "Prepare a message to the restaurant manager: when the guest asks for a human or the manager, complains, leaves " +
        "feedback, or asks something your tools have no data for. It does NOT send anything: the guest sends it with a button. " +
        "text: the guest's request in their words (a short faithful summary is fine, keep the facts). contact is required for " +
        "manager_request; for feedback and complaint the guest may skip it with a button. errors.contact = no_telegram_username: " +
        "the guest has no Telegram username, ask for a phone.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...GUEST_REQUEST_KINDS], description: "manager_request = question or call the manager" },
          text: { type: "string", description: "the request text, in the guest's language" },
          contact: { type: "string", description: "phone number or @username exactly as the guest gave it; never a placeholder" },
          useTelegram: {
            type: "boolean",
            description: "true when the guest wants to be contacted via their Telegram without naming the username: " +
              "their real @username is filled in for you",
          },
        },
      },
    },
    async run(ctx, args) {
      const input = {
        kind: draftString(args, "kind"),
        text: draftString(args, "text"),
        contact: draftString(args, "contact"),
        useTelegram: args.useTelegram === true,
      };
      const o = await inDraftQueue(ctx.flow, async () => {
        const outcome = await draftGuestRequestFromAgent(ctx.client, ctx.conversationId, ctx.flow.state, input, ctx.guest, ctx.flow.epoch);
        if (!outcome) {
          ctx.flow.outdated = true;
          return null;
        }
        ctx.flow.state = outcome.result.state;
        ctx.flow.changed = outcome.result;
        return outcome;
      });
      if (!o) return DRAFT_OUTDATED;
      const state = o.result.state;
      const ready = state.step === "confirm";
      return {
        draft: state.data,
        accepted: o.accepted,
        errors: o.errors,
        missing: o.missing,
        contactOptional: state.flow === "guest_request" && !!state.data.kind && !isContactRequired(state.data.kind),
        ready,
        guestSees: guestSees(ready),
      };
    },
  },
  {
    schema: {
      name: "flagThreat",
      description:
        "Flag this conversation for the manager: ONLY for an explicit threat of violence against staff or other guests, or of " +
        "damage to the restaurant. Not for profanity, rudeness, complaints or jokes; if in doubt, do not flag. " +
        "It does not reply to the guest: still answer calmly with reply.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "one short sentence for the manager: what was threatened, in Russian" },
        },
        required: ["reason"],
      },
    },
    async run(ctx, args) {
      const reason = stringArg(args, "reason", FLAG_REASON_MAX_LENGTH);
      if (!reason) return invalid(`reason must be a non-empty sentence up to ${FLAG_REASON_MAX_LENGTH} characters`);
      const { alreadyFlagged } = await flagThreat(ctx.client, ctx.conversationId, reason);
      return { flagged: true, alreadyFlagged };
    },
  },
  {
    schema: {
      name: REPLY,
      description:
        "Your final answer to the guest: the text and up to 3 buttons under it. Every turn ends with exactly one reply call, " +
        "made alone, after you have the tool results you need. actions: dish needs dishId of a dish you mentioned; " +
        "booking = book a table, menu = open the menu, my_requests = guest's bookings, manager = write to the manager, " +
        "main_menu = main menu. Pass an empty list if no button fits.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "answer to the guest, plain text, in the guest's language" },
          actions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: [...SUGGESTION_KINDS] },
                dishId: { type: "string", description: "only for kind = dish" },
              },
              required: ["kind"],
            },
          },
        },
        required: ["text", "actions"],
      },
    },
    // reply разбирает агент (agent.ts): это конец хода, а не запрос данных. Сюда он попадает, только если
    // пришёл вместе с другими tools — тогда он отклоняется, модель повторит его после результатов.
    run() {
      return Promise.resolve({ error: "reply_ignored", details: "call reply alone, after you have seen the tool results" });
    },
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.schema.name, t]));

export const TOOL_SCHEMAS: LlmToolSchema[] = TOOLS.map((t) => t.schema);

/**
 * Выполняет вызов модели. Не бросает: неизвестный tool, негодные аргументы и сбой сервиса — это результат
 * для модели ({ error }), она скажет «нет данных» или попробует иначе. Текст ошибки сервиса модели не уходит.
 */
export async function runTool(ctx: ToolContext, call: LlmToolCall): Promise<ToolResult> {
  const tool = BY_NAME.get(call.name);
  if (!tool) return { error: "unknown_tool" };
  try {
    return await tool.run(ctx, call.args ?? {});
  } catch (error) {
    console.error(`tool ${call.name} failed:`, error instanceof Error ? error.name : "unknown");
    return { error: "unavailable" };
  }
}
