/**
 * The gatekeeper path every agent POSTs A2A Task snapshots to: remote agents
 * and the built-ins alike.
 *
 * Deliberately **not** in the protocol package. It is not a shared constant at
 * all: the gatekeeper hands each agent the full callback URL in the
 * `taskPushNotificationConfig`, and the agent POSTs to whatever it was given. No
 * remote ever spells this path, so nothing can drift from it.
 *
 * A module of its own so dispatch, which hands the URL out, does not import
 * the callback handler that serves it.
 */
export const NOTIFICATIONS_PATH = "/a2a/notifications";
