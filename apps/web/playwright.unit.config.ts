import {defineConfig} from '@playwright/test';

// Pure text contracts need neither a browser nor a running model/application.
export default defineConfig({testDir:'./tests',testMatch:'**/*.unit.spec.ts',workers:1,reporter:'list',timeout:10000});
