import type { TurnContext } from "../../src/dispatch/turn.js";

/** The `<turn>` an answer is sent in, where who answered does not matter. */
export const ANSWER_TURN: TurnContext = {
  author: { id: "U1", displayName: "Bea" },
  channel: "general",
  at: "2026-01-01T00:00:00.000Z"
};
