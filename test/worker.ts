/**
 * The host Worker the test pool boots. Core is a library, so there is nothing
 * to serve; the pool only needs a module to own the bindings in
 * `wrangler.jsonc`, and to export the Workflow and Durable Object classes they
 * name, as a deploying gate's entry module does.
 *
 * No gate is installed here: each spec installs its own adapter.
 */
export { GateRegistry } from "../src/storage/registry.js";
export { MaintenanceWorkflow } from "../src/worker/maintenance.js";

export default {
  async fetch(): Promise<Response> {
    return new Response("gates-core test host", { status: 404 });
  }
} satisfies ExportedHandler;
