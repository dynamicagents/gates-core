import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import type { HitlPromptState, PostedHitlForm } from "../contract/adapter.js";
import {
  resumeAgentTask,
  timeoutAgentTask,
  type ResumeOutcome
} from "../dispatch/dispatch.js";
import type { TurnAuthor, TurnContext } from "../dispatch/turn.js";
import { getChannelName } from "../storage/channels.js";
import {
  cancelHitlFormsByToken,
  claimHitlAnswer,
  expireStaleHitlForms,
  getHitlForm,
  reopenHitlForm,
  type HitlFormRow
} from "../storage/hitl-forms.js";
import { adapter } from "../worker/install.js";
import { fitsMessage, isAnswered } from "./protocol.js";

/**
 * A human-in-the-loop prompt after it was shown: answered (first answer wins),
 * re-opened when the answer never reached the agent, closed when its task
 * ends, expired when nobody answers. Storage decides each transition; the
 * adapter is told afterwards, through `updateHumanPrompt`, what the prompt
 * should now say.
 *
 * Showing a prompt is the delivery's, in `notifications/hitl.ts`, since it is
 * driven by the agent's push.
 */

/** The prompt as the adapter posted it, or `null` if it never posted one. */
function postedForm(row: HitlFormRow): PostedHitlForm | null {
  if (!row.promptMessageId) return null;
  return {
    requestId: row.requestId,
    ref: { channelId: row.channelId, replyThreadId: row.replyThreadId },
    promptId: row.promptMessageId,
    request: row.requestJson,
    answeredBy: row.answeredBy,
    answers: row.answersJson
  };
}

/**
 * Change a shown prompt to say it no longer takes answers, and why. A no-op
 * for a prompt that was never posted. Best-effort: a failed update is logged,
 * never thrown, because the row is already settled in storage and the
 * resolution stands regardless of what the prompt still shows.
 */
export async function markHitlPromptResolved(
  row: HitlFormRow,
  state: HitlPromptState
): Promise<void> {
  const form = postedForm(row);
  if (!form) return;
  try {
    await adapter().updateHumanPrompt(form, state);
  } catch (err) {
    console.error("[hitl] failed to update resolved prompt", {
      requestId: row.requestId,
      state,
      err: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Close every prompt a task still has open, because the task is over and an
 * answer could no longer resume it. `state` says why: `closed` when the agent
 * ended the task on its own terms, `canceled` when a person or the processing
 * deadline stopped it.
 *
 * A prompt left `awaiting` on a finished task is not merely stale. Its controls
 * stay live, and an answer would claim it and send it to an agent that must
 * refuse a continuation on a terminal task. So would its own expiry, a week
 * later. Both would then warn that the task couldn't be continued, pinning it
 * on an agent that did nothing wrong.
 *
 * Idempotent: only rows still `awaiting` are closed and only those get their
 * prompt updated, so a retry of the caller repeats nothing a person would see.
 */
export async function closeOpenHitlPrompts(
  token: string,
  state: Extract<HitlPromptState, "closed" | "canceled">
): Promise<void> {
  const closed = await cancelHitlFormsByToken(token);
  for (const prompt of closed) {
    await markHitlPromptResolved(prompt, state);
  }
}

/** A person's answers to a prompt, as the adapter captured them. */
export interface HitlSubmission {
  /** Whoever answered. */
  author: TurnAuthor;
  /** One per question id. */
  answers: Record<string, HitlAnswer>;
}

/** The turn a person's answers are sent in: theirs, where the prompt is, now. */
async function answerTurn(
  { channelId }: HitlFormRow,
  author: TurnAuthor
): Promise<TurnContext> {
  return {
    author,
    channel: (await getChannelName(channelId)) ?? channelId,
    at: new Date().toISOString()
  };
}

/**
 * Whether the agent would take a message as long as these answers make it: all of
 * a form's, or those given so far. {@link answerHumanPrompt} asks this too. An
 * adapter asks it while the person can still shorten what they wrote.
 */
export async function answersFit(
  form: HitlFormRow,
  { author, answers }: HitlSubmission
): Promise<boolean> {
  const turn = await answerTurn(form, author);
  return fitsMessage({ request: form.requestJson, answers, turn });
}

/**
 * How a person's answer to a prompt ended.
 *
 * - `not-open`: someone else's answer won, or the prompt expired or closed
 *   first (`form` says which), or no such prompt exists. Nothing was sent.
 * - `unsendable`: the answers are not ones the form takes (`invalid`), a question
 *   left out say, or are longer than the agent takes. Nothing was sent, and the
 *   prompt is open still.
 * - `reopened`: every attempt to hand the answer over failed without a
 *   verdict, so the claim was undone and the prompt is open again. The
 *   adapter should ask again.
 * - `answered`: the answer stands. The agent took it, or refused it (the
 *   thread has been told), or it never arrived at a task that has since
 *   ended (`resume` is `undelivered`, and only the adapter can tell whoever
 *   wrote it). The prompt has been updated to `answered`.
 */
export type HumanAnswerOutcome =
  | { kind: "not-open"; form: HitlFormRow | null }
  | { kind: "unsendable"; form: HitlFormRow; reason: "invalid" | "too-long" }
  | { kind: "reopened"; form: HitlFormRow }
  | { kind: "answered"; form: HitlFormRow; resume: ResumeOutcome };

/**
 * Record a person's answer to a prompt and hand it to the task. First answer
 * wins through an atomic claim, so two people racing on one prompt, or a
 * platform redelivering one click, send exactly one answer.
 *
 * An answer the agent would refuse is found before the claim, which would spend
 * the question on it.
 */
export async function answerHumanPrompt(
  requestId: string,
  { author, answers }: HitlSubmission
): Promise<HumanAnswerOutcome> {
  const form = await getHitlForm(requestId);
  if (form?.status !== "awaiting") return { kind: "not-open", form };

  const request = form.requestJson;
  if (!isAnswered(request, answers)) {
    return { kind: "unsendable", form, reason: "invalid" };
  }
  const turn = await answerTurn(form, author);
  if (!fitsMessage({ request, answers, turn })) {
    return { kind: "unsendable", form, reason: "too-long" };
  }

  const claimed = await claimHitlAnswer(requestId, {
    answeredBy: author.id,
    answers
  });
  if (!claimed) {
    return { kind: "not-open", form: await getHitlForm(requestId) };
  }

  const resume: ResumeOutcome = await resumeAgentTask(claimed, {
    answers,
    turn
  }).catch((err: unknown) => {
    console.error("[hitl] resume failed before any verdict", {
      requestId,
      err: err instanceof Error ? err.message : String(err)
    });
    return "undelivered" as const;
  });

  if (resume === "undelivered" && (await reopenHitlForm(requestId))) {
    return { kind: "reopened", form: claimed };
  }
  await markHitlPromptResolved(claimed, "answered");
  return { kind: "answered", form: claimed, resume };
}

/**
 * Expire prompts past their TTL: flip each open row to `expired`, update its
 * prompt, and send a timeout onto its task so the agent can finalize. Per-row
 * failures are caught so one bad row never aborts the batch (the flip already
 * happened, so a retry would skip the rest). Called by the registry's alarm, set
 * for the next deadline.
 */
export async function expireHitlRequests(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const expired = await expireStaleHitlForms(now);
  for (const row of expired) {
    try {
      await markHitlPromptResolved(row, "expired");
      await timeoutAgentTask(row);
    } catch (err) {
      console.error("[hitl] failed to finalize an expired prompt", {
        requestId: row.requestId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
}
