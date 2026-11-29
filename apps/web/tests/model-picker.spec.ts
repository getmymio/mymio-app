import { expect, test, type Page } from '@playwright/test';
import { checkpoint, HEART, mockHeart } from './heart-fixture';

const weights = [
  { ...checkpoint, filename: 'v1/model_1250000.safetensors', languages: ['English'] },
  { ...checkpoint, id: 'english-v0', name: 'English original Base', model: 'OmniVoice', filename: 'v0/model_1200000.safetensors', languages: ['English'] },
  { ...checkpoint, id: 'polish-base', name: 'Polish community Base', model: 'OmniVoice', filename: 'pl/model_270000.safetensors', languages: ['Polish'] },
  { ...checkpoint, id: 'french-base', name: 'French community Base', status: 'available', languages: ['French'] },
  { ...checkpoint, id: 'english-e2', name: 'English adapter', model: 'OmniVoice', is_adapter: true, languages: ['English'] },
];
async function pickerHeart(page: Page) {
  const heart = await mockHeart(page);
  await page.route(`${HEART}/api/checkpoints`, route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify(weights) }));
  return heart;
}

test('Studio applies the chosen hub weights and switches language without using an unrelated model', async ({ page }) => {
  const heart = await pickerHeart(page);
  await page.goto('/studio/?checkpoint=english-v0');
  const language = page.getByRole('combobox', { name: 'Speech language', exact: true });
  const model = page.getByRole('combobox', { name: 'Speech model', exact: true });
  await expect(model).toHaveValue('english-v0');
  await language.selectOption('English');
  await expect(model.locator('option')).toHaveCount(4);
  await expect(model.locator('option')).toContainText(['Choose installed weights', 'model_1250000.safetensors', 'model_1200000.safetensors', 'English adapter']);
  await language.selectOption('Polish');
  await expect(model).toHaveValue('polish-base');
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('To jest mój polski głos.');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect.poll(() => heart.requests.find(item => item.path === '/api/synthesize')?.body.checkpoint_id).toBe('polish-base');
  await language.selectOption('French');
  await expect(model).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
  await expect(page.locator('.model-picker-help').getByRole('link', { name: 'Browse models', exact: true })).toHaveAttribute('href', '/models/?language=French');
  await page.reload();
  await expect(model).toHaveValue('');
  await expect(language).toHaveValue('French');
  expect(page.url()).not.toContain('checkpoint=english-v0');
});

test('My Voices saves the exact selected language weights in a reusable profile', async ({ page }) => {
  const heart = await pickerHeart(page);
  await page.goto('/voices/');
  await page.getByRole('combobox', { name: 'Voice language', exact: true }).selectOption('Polish');
  await expect(page.getByRole('combobox', { name: 'Voice model', exact: true })).toHaveValue('polish-base');
  await page.getByRole('textbox', { name: 'Voice name', exact: true }).fill('Polski narrator');
  await page.getByRole('combobox', { name: 'Reference recording', exact: true }).selectOption('ref-test');
  await page.getByRole('button', { name: 'Save voice profile', exact: true }).click();
  await expect.poll(() => heart.profiles[0]?.checkpoint_id).toBe('polish-base');
});

test('Training offers compatible installed variants and excludes existing LoRA adapters', async ({ page }) => {
  const heart=await pickerHeart(page);
  await page.route(`${HEART}/api/health`, route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ status: 'ok', engine_available: true, training_available: true, device: 'cuda' }) }));
  await page.goto('/training/');
  await page.getByRole('button', { name: /Training setup/ }).click();
  const model = page.getByRole('combobox', { name: 'Base OmniVoice model', exact: true });
  await page.getByRole('combobox', { name: 'Training language', exact: true }).selectOption('en');
  await expect(model).toBeVisible();
  await expect(model.locator('option')).toHaveCount(4);
  await expect(model.locator('option')).toHaveText(['Choose an installed base model','OmniVoice','English original Base','Polish community Base']);
  await expect(model.locator('option')).not.toContainText(['English adapter','French community Base']);
  await model.selectOption('english-v0');
  await page.getByRole('combobox', { name: 'Training language', exact: true }).selectOption('pl');
  await expect(model).toHaveValue('english-v0');
  await model.selectOption('polish-base');
  await expect(model).toHaveValue('polish-base');
  await expect(model).toHaveAttribute('aria-describedby','training-base-model-help');
  expect(heart.requests).toEqual([]);
});

test('Studio summarizes the complete 646-language package without a page-height language dump',async({page})=>{
  await mockHeart(page);
  const favorites=['English','Polish','German','French','Italian','Swedish','Spanish'];
  const languages=[...favorites,'Dutch',...Array.from({length:638},(_,index)=>`Fixture language ${index+1}`)];
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[{...checkpoint,languages}]}));
  await page.goto('/studio/');
  const summary=page.getByLabel('Model language support',{exact:true});
  await expect(summary).toContainText('646 supported languages');
  for(const name of favorites)await expect(summary).toContainText(name);
  await expect(summary).not.toContainText('Fixture language');
  expect((await summary.innerText()).length).toBeLessThan(250);
  expect(await summary.evaluate(element=>element.getBoundingClientRect().height)).toBeLessThan(180);
  await page.getByRole('combobox',{name:'Speech language',exact:true}).selectOption('Dutch');
  await expect(summary).toContainText('Dutch');
  await expect(summary.getByRole('link',{name:'All supported languages',exact:true})).toHaveAttribute('href','/models/?language=Dutch');
  await page.setViewportSize({width:390,height:844});
  expect(await summary.evaluate(element=>element.getBoundingClientRect().height)).toBeLessThan(180);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});
