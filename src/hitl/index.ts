/**
 * `@dynamicagents/gates-core/hitl`: what an adapter needs to show an agent's question
 * and hand back a person's answer. The wire's own names and shapes are
 * `@dynamicagents/g2a-protocol`'s.
 */

export {
  answeredQuestions,
  answersText,
  type AnsweredQuestion,
  type HitlRequest
} from "./protocol.js";
export {
  answerHumanPrompt,
  answersFit,
  type HitlSubmission,
  type HumanAnswerOutcome
} from "./lifecycle.js";
export {
  getHitlForm,
  getHitlFormByPlatformRef,
  hitlDraftOf,
  saveHitlDraft,
  saveHitlFormPlatformRef,
  type HitlDraft,
  type HitlFormRow
} from "../storage/hitl-forms.js";
