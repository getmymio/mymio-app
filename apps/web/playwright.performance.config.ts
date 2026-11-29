import {defineConfig} from '@playwright/test';
import base from './playwright.config';

// Explicit, production-build benchmarks; they never share Next's dev server.
export default defineConfig({...base,testDir:'./benchmarks',webServer:undefined,timeout:60_000,use:{...base.use,actionTimeout:10_000}});
