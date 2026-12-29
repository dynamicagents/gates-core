import tseslint from "typescript-eslint";

const LINTED_FILES = ["src/**/*.ts", "test/**/*.ts"];

/**
 * The boundary. Core calls the installed adapter and built-ins; it never imports an
 * adapter, the built-in agents or the agent runtime. A platform's type reaching core
 * would make every future adapter carry Slack's shape, and `@dynamicagents/agents-core`
 * here would tie the gate to the agent runtime's release train.
 */
const BOUNDARY_MESSAGE =
  "gates-core is platform-agnostic: reach a platform through the GateAdapter " +
  "contract (src/contract/adapter.ts), never by importing it.";

export default tseslint.config(
  {
    extends: [...tseslint.configs.recommended],
    files: LINTED_FILES,
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      // A storage statement (`sql`…``) is a tagged template run for its side
      // effect; the rule stays for everything else.
      "no-unused-expressions": "off",
      "@typescript-eslint/no-unused-expressions": [
        "error",
        { allowTaggedTemplates: true }
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_"
        }
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "chat", message: BOUNDARY_MESSAGE },
            { name: "slackify-markdown", message: BOUNDARY_MESSAGE },
            { name: "@dynamicagents/agents-core", message: BOUNDARY_MESSAGE },
            { name: "@dynamicagents/core", message: BOUNDARY_MESSAGE },
            {
              name: "@dynamicagents/gates-adapters",
              message: BOUNDARY_MESSAGE
            },
            { name: "@dynamicagents/gates-builtins", message: BOUNDARY_MESSAGE }
          ],
          patterns: [
            {
              group: [
                "@chat-adapter/*",
                "chat/*",
                "slackify-markdown/*",
                "@dynamicagents/agents-core/*",
                "@dynamicagents/core/*",
                "@dynamicagents/gates-adapters/*",
                "@dynamicagents/gates-builtins/*"
              ],
              message: BOUNDARY_MESSAGE
            }
          ]
        }
      ]
    }
  },
  {
    // Type-aware pass: enables @deprecated detection without switching the
    // whole config to recommendedTypeChecked and its stricter rule set.
    files: LINTED_FILES,
    plugins: { "@typescript-eslint": tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/no-deprecated": "error"
    }
  },
  {
    ignores: [
      "dist/",
      "node_modules/",
      ".wrangler/",
      "worker-configuration.d.ts"
    ]
  }
);
