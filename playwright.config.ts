import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: 'test',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  workers: 4,
  forbidOnly: Boolean(process.env.CI),
  // WebKit draws on the processor here, so give it time on a busy machine.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: { ...devices['iPhone 15'], viewport: { width: 390, height: 844 }, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'webkit',
      // One drawing thread per browser. The default is one per core, and then the browsers starve each other.
      use: { browserName: 'webkit', launchOptions: { env: { ...process.env, LP_NUM_THREADS: '1' } } },
    },
  ],
})
