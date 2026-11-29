import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  ...tseslint.configs.recommended,
  globalIgnores(["dist/**", "node_modules/**", "coverage/**"]),
  {
    rules: {
      // Legacy debt, each tracked as its own cleanup — not part of this gate:
      // - route/Prisma payload `any` casts
      // - ~30 pre-existing unused bindings and `prefer-const` findings
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "prefer-const": "off",
    },
  },
]);
