import { z } from "zod";
import type { Message, Part } from "@a2a-js/sdk";
import {
  HITL_APPROVE_OPTION_ID,
  HITL_REJECT_OPTION_ID,
  HITL_REQUEST_TYPE,
  HITL_RESPONSE_TYPE,
  HITL_TIMEOUT_TYPE,
  MAX_MESSAGE_TEXT_BYTES,
  type HitlAnswer,
  type HitlQuestion,
  type HitlRequestData,
  type HitlResponseData,
  type HitlTimeoutData
} from "@dynamicagents/g2a-protocol";
import { isRecord } from "../util/json.js";
import { dataOf, dataPart, textPart } from "../a2a/parts.js";
import { renderTurn, type TurnContext } from "../dispatch/turn.js";

/**
 * Human-in-the-loop (HITL) over A2A: how an agent asks a person something
 * through this gate, and how the answers get back.
 *
 * A2A carries the exchange but standardizes nothing inside it — a part's `data`
 * is arbitrary JSON — so the two sides must agree on what a `data` part holds and
 * what its `type` is called. That agreement is not ours to make alone: the names
 * and shapes live in `@dynamicagents/g2a-protocol`, the only thing a gate
 * and the agent runtime can both hold.
 *
 * What stays here is everything this side *enforces*, and nothing about Slack:
 * the protocol declares the shapes as types only, so this module validates them
 * with the schema library this side already carries. How a form looks is the
 * adapter's.
 *
 * Only the request is validated, because only the request arrives here. The
 * answer and the timeout are what this side *sends*; the side that reads them
 * is `@dynamicagents/agents-core/a2a`'s `readHumanReply`, so what either is
 * allowed to hold is stated there, once, and the deploying gate's HITL contract spec
 * drives that reader over what the builders here emit.
 *
 * Flow:
 * - An agent that needs a person emits a status update whose
 *   `status.message.parts` include a {@link HITL_REQUEST_TYPE} data part: a form
 *   of one or more questions. It asks as it works, and may hold several open at
 *   once, each matched by its `requestId`. `input-required` is the other half of
 *   the rule and not the trigger: it says the agent is idle, waiting on nothing
 *   but the questions it has already asked. Which update raises a prompt and
 *   which parks the row is enforced by the push-notification boundary, and
 *   explained there.
 * - The gate renders it, captures the answers, and resumes the task with
 *   a new message carrying a {@link HITL_RESPONSE_TYPE} data part.
 * - On TTL expiry the gate sends a {@link HITL_TIMEOUT_TYPE} data part instead.
 */

const nonEmpty = z.string().min(1);

const optionSchema = z.object({
  id: nonEmpty,
  label: nonEmpty,
  description: nonEmpty.optional(),
  example: nonEmpty.optional()
});

const questionBase = {
  id: nonEmpty,
  prompt: nonEmpty,
  header: nonEmpty.optional()
};

const questionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("choice"),
    ...questionBase,
    options: z.array(optionSchema).min(1),
    multiple: z.boolean().optional()
  }),
  z.object({ kind: z.literal("text"), ...questionBase }),
  z.object({
    kind: z.literal("approval"),
    ...questionBase,
    artifact: z.object({ id: nonEmpty, url: nonEmpty })
  })
]);

function distinct(ids: string[]): boolean {
  return new Set(ids).size === ids.length;
}

/** An agent → gate form: why it asks, and the questions to answer together. */
const hitlRequestSchema = z
  .object({
    type: z.literal(HITL_REQUEST_TYPE),
    /** Agent-chosen, unique per request — the gate's correlation key. */
    requestId: nonEmpty,
    prompt: nonEmpty.optional(),
    questions: z.array(questionSchema).min(1)
  })
  // An answer is keyed by question id and names options by id: two the same
  // and the answer cannot say which it means.
  .refine(
    (r) =>
      distinct(r.questions.map((q) => q.id)) &&
      r.questions.every(
        (q) => q.kind !== "choice" || distinct(q.options.map((o) => o.id))
      ),
    { error: "question ids, and each question's option ids, are distinct" }
  );

/**
 * The protocol's own shape, not `z.infer` of the schema above.
 *
 * Naming the contract type here is what makes {@link parseHitlRequest}'s return
 * annotation a proof: the schema's output has to be assignable to it, so a field
 * this validator drops, renames, or types differently from the contract fails
 * `tsc` rather than surviving as a parse that quietly returns less.
 */
export type HitlRequest = HitlRequestData;

/**
 * Find and validate a HITL request in an A2A message's parts. Returns `null`
 * when the message carries no (valid) HITL request data part — the caller then
 * falls back to treating the update as plain text, which the agent writes as
 * the form in words.
 */
export function parseHitlRequest(
  message: Message | undefined
): HitlRequest | null {
  if (!message) return null;
  for (const part of message.parts) {
    const data = dataOf(part);
    if (!isRecord(data) || data.type !== HITL_REQUEST_TYPE) continue;
    const parsed = hitlRequestSchema.safeParse(data);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** One question with its answer, in words: what a person picked and typed. */
export interface AnsweredQuestion {
  question: HitlQuestion;
  /** The picked options' labels; an approval's verdict as "Approved"/"Rejected". */
  picked: string[];
  text?: string;
}

/** Each question of `request` with its answer from `answers`, in question order. */
export function answeredQuestions(
  request: HitlRequest,
  answers: Record<string, HitlAnswer>
): AnsweredQuestion[] {
  return request.questions.flatMap((question) => {
    // Own keys only: an agent picks its question ids, and `constructor` would
    // otherwise find `Object.prototype`'s.
    const answer = Object.hasOwn(answers, question.id)
      ? answers[question.id]
      : undefined;
    if (!answer) return [];
    const picked = (answer.optionIds ?? []).map((id) => {
      if (question.kind === "approval") {
        return id === HITL_APPROVE_OPTION_ID ? "Approved" : "Rejected";
      }
      if (question.kind === "choice") {
        return question.options.find((o) => o.id === id)?.label ?? id;
      }
      return id;
    });
    return [
      { question, picked, ...(answer.text ? { text: answer.text } : {}) }
    ];
  });
}

/**
 * The answers in plain words, for the text part beside the data — what a client
 * that knows none of this reads. One question's answer stands alone; several
 * each follow their question.
 */
export function answersText(
  request: HitlRequest,
  answers: Record<string, HitlAnswer>
): string {
  const answered = answeredQuestions(request, answers);
  const words = (a: AnsweredQuestion) =>
    [a.picked.join(", "), a.text].filter(Boolean).join("\n");
  if (request.questions.length === 1) {
    return answered[0] ? words(answered[0]) : "";
  }
  return answered
    .map((a) => `${a.question.header ?? a.question.prompt}\n${words(a)}`)
    .join("\n\n");
}

/** A form's answers, and the turn they are sent in: who answered, where, when. */
export interface HitlReply {
  request: HitlRequest;
  answers: Record<string, HitlAnswer>;
  turn: TurnContext;
}

/**
 * The answers as the agent hands them to its model, as it does any message's
 * text: in words, in the `<turn>` wrapper every turn gets, naming whoever
 * answered. Anyone in the channel may, and that need not be whoever asked.
 */
export function replyText({ request, answers, turn }: HitlReply): string {
  return renderTurn(answersText(request, answers), turn);
}

/** The option ids a question takes: an approval's are the protocol's pair. */
function offeredOptions(question: HitlQuestion): string[] {
  if (question.kind === "choice") return question.options.map(({ id }) => id);
  return question.kind === "approval"
    ? [HITL_APPROVE_OPTION_ID, HITL_REJECT_OPTION_ID]
    : [];
}

/** Whether `answer` is a pick the question offers, words, or both. */
function takesAnswer(question: HitlQuestion, answer: HitlAnswer): boolean {
  const { optionIds, text } = answer;
  if (optionIds ? optionIds.length === 0 : text === undefined) return false;
  if (text !== undefined && !text.trim()) return false;
  const picked: string[] = optionIds ?? [];
  const offered = offeredOptions(question);
  const many = question.kind === "choice" && question.multiple === true;
  return (
    picked.every((id) => offered.includes(id)) && (many || picked.length <= 1)
  );
}

/**
 * Whether these answer the form: every question, with what it takes, and nothing
 * that was not asked. An agent holds an answer to the same, and one it refuses has
 * used the question up.
 */
export function isAnswered(
  request: HitlRequest,
  answers: Record<string, HitlAnswer>
): boolean {
  // Own keys only, as in `answeredQuestions`.
  return (
    Object.keys(answers).length === request.questions.length &&
    request.questions.every(
      (question) =>
        Object.hasOwn(answers, question.id) &&
        takesAnswer(question, answers[question.id])
    )
  );
}

/**
 * Whether the agent takes a message as long as these answers make it. It
 * measures the text part, so the headings, the wrapper and what the wrapper
 * escapes all count, in bytes.
 */
export function fitsMessage(text: string): boolean {
  const { byteLength } = new TextEncoder().encode(text);
  return byteLength <= MAX_MESSAGE_TEXT_BYTES;
}

/**
 * Build the parts of the resume message the gate sends back onto the task:
 * the answers in words and the structured answers.
 */
export function buildHitlResponseParts(
  reply: HitlReply,
  text = replyText(reply)
): Part[] {
  const data: HitlResponseData = {
    type: HITL_RESPONSE_TYPE,
    requestId: reply.request.requestId,
    answeredBy: reply.turn.author.id,
    answers: reply.answers
  };
  return [textPart(text), dataPart(data)];
}

/** Build the parts of the timeout message sent when a HITL prompt expires. */
export function buildHitlTimeoutParts(requestId: string): Part[] {
  const data: HitlTimeoutData = { type: HITL_TIMEOUT_TYPE, requestId };
  return [
    textPart("(No response was received within the allotted time.)"),
    dataPart(data)
  ];
}
