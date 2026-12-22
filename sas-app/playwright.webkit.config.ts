/** Lab only: the Web suites on Playwright WebKit (Safari's engine). Same tests, server and rules as playwright.web.config.ts. */
import { defineConfig, devices } from '@playwright/test';
import base from './playwright.web.config';

export default defineConfig({ ...base, use: { ...devices['Desktop Safari'], headless: true } });
