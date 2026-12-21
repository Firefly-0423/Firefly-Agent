import { defineConfig } from "vitest/config";
import ordinary from "../../vitest.config.mts";
export default defineConfig({ ...ordinary, test: { ...ordinary.test, include:["src/main/agent/tools/p3-1-retrieval.acceptance.ts"], testTimeout:90_000 } });
