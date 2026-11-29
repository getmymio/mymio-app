import { test, expect, type Page } from '@playwright/test';
import type { ProcessingStatus } from '../src/components/processing-settings';
import { HEART, mockHeart } from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' };
async function processingHeart(page: Page, patch: Partial<ProcessingStatus> = {}, put?: (device: ProcessingStatus['requested_device']) => Promise<{ detail: string; status: number } | void>) {
  await mockHeart(page);
  const state: ProcessingStatus = { requested_device: 'auto', cuda_enabled: false, effective_device: 'cpu', device: 'cpu', engine_available: true, training_available: false, cuda_available: false, mps_available: false, busy: false, message: null, ...patch };
  const puts: string[] = [];
  await page.route(`${HEART}/api/settings/processing**`, async route => {
    const method = route.request().method();
    if (method === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    if (method === 'PUT') {
      const body = route.request().postDataJSON();
      expect(Object.keys(body)).toEqual(['requested_device']);
      const choice = body.requested_device as ProcessingStatus['requested_device']; puts.push(choice);
      const failure = await put?.(choice);
      if (failure) { await route.fulfill({ status: failure.status, headers, contentType: 'application/json', body: JSON.stringify({ detail: failure.detail }) }); return; }
      const order=['cuda','rocm','xpu','mps'] as const;
      const selected=choice==='auto'?order.find(device=>state[`${device}_available`])??'cpu':choice;
      const effective=!state.engine_available?null:selected==='cpu'||state[`${selected}_available`]?selected:'cpu';
      Object.assign(state, { requested_device: choice, cuda_enabled: effective === 'cuda', effective_device: effective, device: effective ?? 'unavailable', training_available: effective === 'cuda', message: null });
    }
    await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(state) });
  });
  return { state, puts };
}
const panel = (page: Page) => page.getByRole('region', { name: 'Processing and training', exact: true });

test('offers available AMD and Intel speech devices with independent training guidance',async({page})=>{
  const heart=await processingHeart(page,{rocm_available:true,xpu_available:true,effective_device:'rocm',device:'rocm',training_reason:'Voice fine-tuning uses NVIDIA CUDA. Clone a voice from a recording on this computer.'});
  await page.goto(livePrefix+'/settings/#processing');
  const settings=panel(page),device=settings.getByRole('combobox',{name:'Processing device',exact:true});
  await expect(settings.locator('dd').nth(1)).toHaveText('AMD ROCm');
  await expect(device.getByRole('option',{name:'NVIDIA CUDA · unavailable',exact:true})).toHaveJSProperty('disabled',true);
  await expect(settings).toContainText('Clone a voice from a recording');
  await device.selectOption('xpu');
  await settings.getByRole('button',{name:'Save processing choice',exact:true}).click();
  await expect(settings.locator('dd').nth(1)).toHaveText('Intel XPU');
  expect(heart.puts).toEqual(['xpu']);
});

test('Automatic processing falls back to CPU and disables unavailable GPU acceleration', async ({ page }) => {
  const heart = await processingHeart(page);
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page), gpu = settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true });
  await expect(gpu).not.toBeChecked();
  await expect(gpu).toBeDisabled();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('CPU');
  await expect(settings.locator('dd').nth(2)).toHaveText('Unavailable on this processing setup');
  await expect(settings).toContainText('The installed PyTorch runtime can use CPU.');
  await expect(settings.getByRole('button', { name: 'Save processing choice', exact: true })).toBeDisabled();
  expect(heart.puts).toEqual([]);
  await page.getByRole('link', { name: 'Voice models & training', exact: true }).click();await page.getByRole('tab',{name:'Fine-tuning',exact:true}).click();
  await expect(page).toHaveURL(/\/models\/\?tab=training$/);
  await expect(page.getByRole('status', { name: 'Training readiness', exact: true })).toContainText('Prepare your recordings');
  await expect(page.getByRole('link', { name: 'Manage processing in Settings', exact: true }).first()).toHaveAttribute('href', (process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/settings/#processing');
});

test('Automatic CUDA is on by default and explicit CPU overrides persist only after acknowledgment', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const heart = await processingHeart(page, { cuda_available: true, effective_device: 'cuda', device: 'cuda', cuda_enabled: true, training_available: true }, async () => { await gate; });
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page), gpu = settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true });
  const save = settings.getByRole('button', { name: 'Save processing choice', exact: true });
  await expect(gpu).toBeChecked();
  await expect(gpu).toBeEnabled();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('NVIDIA CUDA');
  await expect(settings.locator('dd').nth(2)).toHaveText('Available on NVIDIA CUDA');
  expect(heart.puts).toEqual([]);
  await gpu.uncheck();
  await expect(settings.getByRole('status')).toContainText('Unsaved choice: CPU only');
  await save.click();
  await expect.poll(() => heart.puts).toEqual(['cpu']);
  await expect(gpu).toBeDisabled();
  await expect(settings.getByRole('button', { name: 'Refresh processing settings', exact: true })).toBeDisabled();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('NVIDIA CUDA');
  release();
  await expect(settings.locator('dd').nth(0)).toHaveText('CPU only');
  await expect(settings.locator('dd').nth(1)).toHaveText('CPU');
  await expect(settings.locator('dd').nth(2)).toHaveText('Unavailable on this processing setup');
  await page.reload();
  await expect(gpu).not.toBeChecked();
  await expect(gpu).toBeEnabled();
  await gpu.check();
  await expect(settings.locator('dd').nth(0)).toHaveText('CPU only');
  await save.click();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('NVIDIA CUDA');
  await page.reload();
  await expect(gpu).toBeChecked();
  expect(heart.puts).toEqual(['cpu', 'auto']);
});

test('keeps the confirmed processor and draft after busy and save errors, and refreshes busy jobs safely', async ({ page }) => {
  const failures = [{ status: 409, detail: 'Speech generation is running. Finish the current job before changing processing.' }, { status: 503, detail: 'The processor could not be released. Your saved CPU setting was kept.' }];
  const heart = await processingHeart(page, { requested_device: 'cpu', cuda_available: true }, async () => failures.shift());
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page), gpu = settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true });
  await gpu.check();
  await settings.getByRole('button', { name: 'Save processing choice', exact: true }).click();
  await expect(settings.getByRole('alert')).toContainText('Speech generation is running.');
  await expect(gpu).toBeChecked();
  await expect(settings.locator('dd').nth(0)).toHaveText('CPU only');
  await settings.getByRole('button', { name: 'Save processing choice', exact: true }).click();
  await expect(settings.getByRole('alert')).toContainText('processor could not be released');
  await expect(settings.locator('dd').nth(0)).toHaveText('CPU only');
  await expect(gpu).toBeChecked();
  heart.state.busy = true;
  await settings.getByRole('button', { name: 'Refresh processing settings', exact: true }).click();
  await expect(settings.getByRole('status').filter({ hasText: 'Speech or training is running.' })).toBeVisible();
  await expect(gpu).toBeChecked();
  await expect(settings.getByRole('button', { name: 'Save processing choice', exact: true })).toBeDisabled();
  heart.state.busy = false;
  await settings.getByRole('button', { name: 'Refresh processing settings', exact: true }).click();
  await settings.getByRole('button', { name: 'Save processing choice', exact: true }).click();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('NVIDIA CUDA');
});

test('reports a disconnected processing endpoint and retries without inventing saved settings', async ({ page }) => {
  await processingHeart(page);
  let unavailable = true;
  await page.route(`${HEART}/api/settings/processing**`, async route => { if (unavailable) await route.abort('connectionrefused'); else await route.fallback(); });
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page);
  await expect(settings.getByRole('alert')).toContainText('Mymio Heart is unreachable');
  await expect(settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true })).toHaveCount(0);
  await expect(settings.locator('dd')).toHaveCount(0);
  unavailable = false;
  await settings.getByRole('button', { name: 'Retry processing settings', exact: true }).click();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('CPU');
  await expect(settings.getByRole('alert')).toHaveCount(0);
});

test('Automatic Apple Metal acceleration is on without claiming CUDA training support', async ({ page }) => {
  const heart = await processingHeart(page, { effective_device: 'mps', device: 'mps', mps_available: true });
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page), gpu = settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true });
  await expect(gpu).toBeChecked();
  await expect(gpu).toBeEnabled();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('Apple Metal');
  await expect(settings.locator('dd').nth(2)).toHaveText('Unavailable on this processing setup');
  await expect(settings).toContainText('LoRA training needs a supported NVIDIA CUDA setup.');
  await gpu.uncheck();
  await expect(settings.locator('dd').nth(1)).toHaveText('Apple Metal');
  await settings.getByRole('button', { name: 'Discard processing draft', exact: true }).click();
  await expect(gpu).toBeChecked();
  expect(heart.puts).toEqual([]);
});

test('shows CPU fallback for an unavailable legacy GPU and can restore Automatic without pretending a GPU exists', async ({ page }) => {
  const heart = await processingHeart(page, { requested_device: 'cuda', message: 'NVIDIA CUDA is unavailable. Speech has fallen back to CPU.' });
  await page.goto(livePrefix+'/settings/#processing');
  const settings = panel(page), gpu = settings.getByRole('checkbox', { name: 'GPU acceleration', exact: true });
  await expect(gpu).not.toBeChecked();
  await expect(gpu).toBeDisabled();
  await expect(settings.locator('dd').nth(0)).toHaveText('NVIDIA CUDA');
  await expect(settings.locator('dd').nth(1)).toHaveText('CPU');
  await expect(settings).toContainText('NVIDIA CUDA is unavailable. Speech has fallen back to CPU.');
  expect(heart.puts).toEqual([]);
  await settings.getByRole('button', { name: 'Use automatic processing', exact: true }).click();
  await settings.getByRole('button', { name: 'Save processing choice', exact: true }).click();
  await expect(settings.locator('dd').nth(0)).toHaveText('Automatic (recommended)');
  await expect(settings.locator('dd').nth(1)).toHaveText('CPU');
  await page.reload();
  await expect(gpu).not.toBeChecked();
  await expect(gpu).toBeDisabled();
  expect(heart.puts).toEqual(['auto']);
});
