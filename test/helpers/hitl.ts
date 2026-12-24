import {
  HITL_REQUEST_TYPE,
  type HitlOption,
  type HitlRequestData
} from "@dynamicagents/g2a-protocol";
import type { TurnContext } from "../../src/dispatch/turn.js";

/**
 * The `<turn>` an answer by `id` is sent in, as the channel resolves it when it
 * takes the answers.
 */
export function answerTurn(id: string): TurnContext {
  return {
    author: { id, displayName: "Bea" },
    channel: "general",
    at: "2026-01-01T00:00:00.000Z"
  };
}

/** {@link answerTurn} for U1, where who answered does not matter to the spec. */
export const ANSWER_TURN: TurnContext = answerTurn("U1");

/** A one-question form picking among `options` — Approve and Reject by default. */
export function choiceForm(
  requestId: string,
  prompt = "Proceed?",
  options: HitlOption[] = [
    { id: "approve", label: "Approve" },
    { id: "reject", label: "Reject" }
  ]
): HitlRequestData {
  return {
    type: HITL_REQUEST_TYPE,
    requestId,
    questions: [{ kind: "choice", id: "q1", prompt, options }]
  };
}

/** A one-question form asking a person to approve an artifact. */
export function approvalForm(
  requestId: string,
  prompt = "Approve the plan?"
): HitlRequestData {
  return {
    type: HITL_REQUEST_TYPE,
    requestId,
    questions: [
      {
        kind: "approval",
        id: "q1",
        prompt,
        artifact: { id: "plan-1", url: "https://agents.example/a/tok" }
      }
    ]
  };
}
