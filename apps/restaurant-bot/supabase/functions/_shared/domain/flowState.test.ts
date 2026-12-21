import { assertEquals } from "@std/assert";
import { type BookingStep, type FlowState, type GuestRequestStep, isOtherStepAction } from "./flowState.ts";

const booking = (step: BookingStep) => ({ flow: "booking", step, draftId: "d", data: {}, touchedAt: "" }) as FlowState;
const request = (step: GuestRequestStep) => ({ flow: "guest_request", step, draftId: "d", data: {}, touchedAt: "" }) as FlowState;

Deno.test("isOtherStepAction: кнопка прошлого шага — чужая, своего — нет (BUG-003)", () => {
  assertEquals(isOtherStepAction(booking("guests"), "h=19"), true);
  assertEquals(isOtherStepAction(booking("hour"), "h=19"), false);
  assertEquals(isOtherStepAction(booking("period"), "d=2026-10-20"), true);
  assertEquals(isOtherStepAction(booking("guests"), "to_manager"), false);
  assertEquals(isOtherStepAction(booking("edit"), "edit"), true);
  assertEquals(isOtherStepAction(request("text"), "k=complaint"), true);
  assertEquals(isOtherStepAction(request("contact"), "skip"), false);
});

Deno.test("isOtherStepAction: общие и неизвестные кнопки решает сам шаг", () => {
  for (const action of ["back", "restart", "cancel", "мусор"]) {
    assertEquals(isOtherStepAction(booking("guests"), action), false);
    assertEquals(isOtherStepAction(request("text"), action), false);
  }
});
