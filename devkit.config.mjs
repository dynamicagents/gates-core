/**
 * What the devkit checkers read here, a section per checker. The checkers are
 * the `@dynamicagents/devkit` devDependency; its README is the home of every
 * key below. This file is only what is this repository's.
 */
export default {
  references: {
    scan: ["src", "test"],
    loose: ["README.md", "wrangler.jsonc"]
  },

  exports: {
    /**
     * `@dynamicagents/gates-core/testing` is the spec harness. It is a separate
     * subpath precisely so it cannot enter a runtime graph.
     */
    realmExempt: ["./testing"]
  }
};
