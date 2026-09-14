import type { HomesteadConfig } from "./index.ts"

export default {
  setup: [{ label: "install", run: ["bun", "install"] }],
} satisfies HomesteadConfig
