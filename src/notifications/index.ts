/**
 * `@dynamicagents/gates-core/notifications`: the push callback every agent
 * reports its task through, and the delivery of what it reports to the
 * channel. A deployment mounts the callback through the gate's `handle`; the
 * route is exported for an adapter that builds its own.
 */

export {
  NOTIFICATIONS_PATH,
  NOTIFICATION_TOKEN_HEADER,
  handleRemoteAgentNotification
} from "./remote.js";
export { TaskDeliveryValidationError, deliverTask } from "./shared.js";
export { deliverHitlRequest } from "./hitl.js";
