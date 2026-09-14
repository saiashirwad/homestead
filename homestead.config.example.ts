import type { HomesteadConfig } from "./index.ts"

export default {
  ports: [{ key: "PORT", base: 3000 }],
  env: {
    source: ".env",
    fallback: ".env.example",
    derive: ({ branch }) => ({ DATABASE_NAME: branch.replace(/\W/g, "_") }),
  },
  setup: [{ label: "install", run: ["bun", "install"] }],
  teardown: [],
} satisfies HomesteadConfig
