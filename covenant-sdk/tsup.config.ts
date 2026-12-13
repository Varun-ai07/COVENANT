import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/v2.ts"],
  format: ["cjs", "esm"],
  // Bundle the shared-types package into both the JS and the .d.ts output.
  // @covenant/shared-types is a private workspace package that is not (and
  // cannot be) published to npm, so the published SDK must not reference it.
  dts: { resolve: ["@covenant/shared-types"] },
  noExternal: ["@covenant/shared-types"],
  clean: true,
});
