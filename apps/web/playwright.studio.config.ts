import {defineConfig} from '@playwright/test';
import base from './playwright.config';

const origin='http://127.0.0.1:3001';
const entry='/studio/editor/';
process.env.MYMIO_STUDIO_TEST_ENTRY=entry;

export default defineConfig({
  ...base,
  testMatch:'**/studio-{setup-return,job-recovery,narration-handoff,workflow-clarity}.spec.ts',
  use:{...base.use,baseURL:origin},
  webServer:{
    ...base.webServer,
    command:process.platform==='win32'?'npm.cmd run dev --workspace @mymio/studio':'npm run dev --workspace @mymio/studio',
    url:origin+entry,
  },
});
