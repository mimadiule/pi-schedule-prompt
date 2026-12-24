import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vitest/config";

// omp's sources assume the Bun runtime. Vitest/Vite does not provide:
//  - `import.meta.dir` (Bun-only) -> `import.meta.dirname`
//  - `import x from "./file" with { type: "text" }` (Bun text modules)
//  - plain .md/.html/etc. imports
// These hooks translate those so the real @oh-my-pi runtime modules can load.
function ompCompat() {
  return {
    name: "omp-compat",
    enforce: "pre" as const,
    load(id: string) {
      const file = id.split("?")[0] ?? "";
      if (/\.(html|md|txt|py|sh|cjs)$/.test(file)) {
        return `export default ${JSON.stringify(readFileSync(file, "utf-8"))};`;
      }
    },
    transform(code: string, id: string) {
      if (!id.includes("@oh-my-pi/")) return;
      let out = code.replace(/\bimport\.meta\.dir\b/g, "import.meta.dirname");
      out = out.replace(
        /import\s+(\w+)\s+from\s+"(\.{1,2}\/[^"]+)"\s+with\s+\{\s*type:\s*"text"\s*\};?/g,
        (_match, name: string, rel: string) => {
          const text = readFileSync(resolve(dirname(id), rel), "utf-8");
          return `const ${name} = ${JSON.stringify(text)};`;
        },
      );
      if (out === code) return;
      return { code: out, map: null };
    },
  };
}

export default defineConfig({
  plugins: [ompCompat()],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
