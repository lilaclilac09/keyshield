import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { dedupe: ['@solana/wallet-adapter-react'] },
  test: {
    include: [
      "tests/adversarial_audit.ts",
      "tests/bankrun_security.test.ts",
      "tests/proxy_fault_injection.test.ts",
      "**/*.{test,spec}.?(c|m)[jt]s?(x)",
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "src/infra/sync-worker/**",
      "src/demo-next/**",
      "tests/e2e/**",
      "src/desktop/e2e/**",
      "tests/perf/metrics.test.mjs",
      "src/mobile/src/screens/restoreValidation.test.ts",
      "src/mobile/src/screens/unlockServices.test.ts",
    ],
    testTimeout: 120000,
  },
});
