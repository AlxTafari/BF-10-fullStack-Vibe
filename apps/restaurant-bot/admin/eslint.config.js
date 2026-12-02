import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["src/routeTree.gen.ts", "src/api/database.types.ts", "src/components/ui/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  reactHooks.configs.flat.recommended,
  // В фикстурах Playwright есть функция use(...) — правило хуков React принимает её за хук. React в e2e нет.
  { files: ["e2e/**"], rules: { "react-hooks/rules-of-hooks": "off" } },
);
