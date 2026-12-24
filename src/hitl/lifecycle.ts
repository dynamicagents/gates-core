import type { HitlPromptState, PostedHitlForm } from "../contract/adapter.js";
import {
  resumeAgentTask,
  timeoutAgentTask,
  type HitlSubmission,
  type ResumeOutcome
} from "../dispatch/dispatch.js";
import {
  cancelHitlFormsByToken,
  claimHitlAnswer,
  expireStaleHitlForms,
  getHitlForm,
  reopenHitlForm,
  sweepStaleHitlForms,
  type HitlFormRow
} from "../storage/hitl-forms.js";
import { adapter } from "../worker/install.js";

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
 * refuse a continuation on a terminal task. So would the expiry sweep, a week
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

/**
 * Undo a restore that lost a race with the task ending.
 *
 * Between re-opening a prompt and the adapter showing it open again, a final
 * status or a stop can close the task's open prompts, this one included, and
 * write the closed state first, which the restore would then paint over with
 * live controls. Call after the restore: read after writing, so whichever order
 * the two landed in, the closed state is last.
 */
export async function closeIfEnded(requestId: string): Promise<void> {
  const row = await getHitlForm(requestId);
  if (row?.status === "canceled") {
    await markHitlPromptResolved(row, "closed");
  }
}

/**
 * How a person's answer to a prompt ended.
 *
 * - `not-open`: someone else's answer won, or the prompt expired or closed
 *   first (`form` says which), or no such prompt exists. Nothing was sent.
 * - `reopened`: every attempt to hand the answer over failed without a
 *   verdict, so the claim was undone and the prompt is open again. The
 *   adapter should ask again, and then call {@link closeIfEnded}.
 * - `answered`: the answer stands. The agent took it, or refused it (the
 *   thread has been told), or it never arrived at a task that has since
 *   ended. The prompt has been updated to `answered`.
 */
export type HumanAnswerOutcome =
  | { kind: "not-open"; form: HitlFormRow | null }
  | { kind: "reopened"; form: HitlFormRow }
  | { kind: "answered"; form: HitlFormRow; resume: ResumeOutcome };

/**
 * Record a person's answer to a prompt and hand it to the task. First answer
 * wins through an atomic claim, so two people racing on one prompt, or a
 * platform redelivering one click, send exactly one answer.
 *
 * `sending`, when given, runs once the claim is won, beside the send rather
 * than before it: an adapter that shows the answer on its way does so without
 * spending the time the send has. It is awaited before the prompt's final
 * update, so it can never land on top of it, and its failure is logged and
 * ignored, since it is cosmetic.
 *
 * The adapter resolves the answer's `<turn>`, but who it names is core's to
 * hold: a built-in reads the speaker off that wrapper, so a turn naming anyone
 * but `answeredBy` is refused before the form is claimed.
 */
export async function answerHumanPrompt(
  requestId: string,
  submission: HitlSubmission,
  sending?: (claimed: HitlFormRow) => Promise<void>
): Promise<HumanAnswerOutcome> {
  if (submission.turn.author.id !== submission.answeredBy) {
    throw new Error(
      `BUG: an answer by ${submission.answeredBy} came in a turn naming ` +
        `${submission.turn.author.id}`
    );
  }
  const claimed = await claimHitlAnswer(requestId, submission);
  if (!claimed) {
    return { kind: "not-open", form: await getHitlForm(requestId) };
  }

  const shown = sending?.(claimed).catch((err: unknown) => {
    console.error("[hitl] failed to show the answer as sending", {
      requestId,
      err: err instanceof Error ? err.message : String(err)
    });
  });

  const resume: ResumeOutcome = await resumeAgentTask(
    claimed,
    submission
  ).catch((err: unknown) => {
    console.error("[hitl] resume failed before any verdict", {
      requestId,
      err: err instanceof Error ? err.message : String(err)
    });
    return "undelivered" as const;
  });

  if (resume === "undelivered" && (await reopenHitlForm(requestId))) {
    await shown;
    return { kind: "reopened", form: claimed };
  }
  await shown;
  await markHitlPromptResolved(claimed, "answered");
  return { kind: "answered", form: claimed, resume };
}

/**
 * Expire prompts past their TTL: flip each open row to `expired`, update its
 * prompt, and send a timeout onto its task so the agent can finalize. Per-row
 * failures are caught so one bad row never aborts the batch (the flip already
 * happened, so a retry would skip the rest). Old resolved rows are then swept
 * to bound the table.
 *
 * Nothing is flipped while no adapter is installed: an expired row is never
 * expired again, so a sweep that could neither update its prompt nor reach
 * its agent would lose the timeout for good. The rows are left for the next
 * run instead, and the failure is logged at error level.
 */
export async function expireHitlRequests(): Promise<void> {
  try {
    adapter();
  } catch (err) {
    console.error(
      "[maintenance] no adapter installed; open prompts are left for the next run",
      { err: err instanceof Error ? err.message : String(err) }
    );
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const expired = await expireStaleHitlForms(now);
  for (const row of expired) {
    try {
      await markHitlPromptResolved(row, "expired");
      await timeoutAgentTask(row);
    } catch (err) {
      console.error("[maintenance] failed to finalize expired HITL prompt", {
        requestId: row.requestId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  await sweepStaleHitlForms();
}
