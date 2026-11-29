import { expect, test, type Page } from '@playwright/test';
import { HEART, mockHeart, reference } from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const headers = { 'Access-Control-Allow-Origin': '*' };
const trainingReferences = [
  'The morning light came through the open window.',
  'Could you bring three books from the library?',
  'What a wonderful surprise for everyone today!',
].map((transcript,index)=>({...reference,id:`reference-${index+1}`,name:`Saved sample ${index+1}`,transcript,duration:8,language_id:'en'}));

async function preparedDataset(page:Page){
  const checks:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/references`,route=>route.fulfill({headers,json:trainingReferences}));
  await page.route(`${HEART}/api/training/preflight`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    checks.push(route.request().postDataJSON());
    await route.fulfill({headers,json:{ready:true,clip_count:3,distinct_transcripts:3,duration_seconds:24,duplicate_transcripts:0,language_ids:['en'],unknown_language_count:0,issues:[]}});
  });
  return checks;
}
async function chooseRecordings(page:Page){
  for(const recording of trainingReferences)await page.locator('.training-reference').filter({hasText:recording.name}).getByRole('checkbox').check();
}

for (const device of ['cpu', 'mps']) {
  test(`disables model training on ${device} while keeping recording and dataset preparation available`, async ({ page }) => {
    const heart=await mockHeart(page);
    const checks=await preparedDataset(page);
    await page.route(`${HEART}/api/health`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ status: 'ok', engine_available: true, training_available: false, device }) }));
    await page.goto(livePrefix+'/training/');
    await expect(page.getByRole('status', { name: 'Training readiness' })).toContainText('LoRA fine-tuning is unavailable');
    await expect(page.getByRole('button', { name: /Training setup/ })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Record prompt 1', exact: true })).toBeEnabled();
    await expect(page.getByRole('combobox', {name:'Training language',exact:true})).toBeEnabled();
    await expect(page.getByLabel('Training WAV file', { exact: true })).toBeEnabled();
    await expect(page.getByRole('link', { name: 'Manage processing in Settings', exact: true })).toHaveAttribute('href', livePrefix+'/settings/#processing');
    await chooseRecordings(page);
    await expect(page.locator('.count-badge').filter({ hasText: '3 selected' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue to setup', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Continue to setup', exact: true }).click();
    await expect(page.getByLabel('Adapter name',{exact:true})).toBeEnabled();
    await expect(page.getByRole('spinbutton',{name:'Training epochs',exact:true})).toBeEnabled();
    await page.getByRole('button',{name:'Check dataset',exact:true}).click();
    await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
    expect(checks).toHaveLength(1);
    expect(checks[0].reference_ids).toEqual(trainingReferences.map(item=>item.id));
    await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
    await expect(page.locator('#training-start-reasons li')).toHaveCount(1);
    await expect(page.locator('#training-start-reasons')).toContainText('LoRA training requires an available NVIDIA CUDA GPU');
    expect(heart.requests.filter(item=>item.path==='/api/training')).toEqual([]);
  });
}

test('updates GPU-only controls when CUDA support changes without losing the training draft', async ({ page }) => {
  const heart=await mockHeart(page);
  const checks=await preparedDataset(page);
  let supported = true;
  await page.route(`${HEART}/api/health`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ status: 'ok', engine_available: true, training_available: supported, device: supported ? 'cuda' : 'cpu' }) }));
  await page.goto(livePrefix+'/training/');
  await chooseRecordings(page);
  const setup = page.getByRole('button', { name: /Training setup/ });
  await expect(setup).toBeEnabled(); await setup.click();
  const name = page.getByLabel('Adapter name', { exact: true });
  await name.fill('My preserved training draft');
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();
  await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeEnabled();
  supported = false;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(setup).toBeEnabled();
  await expect(name).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start training', exact: true })).toBeDisabled();
  await expect(name).toHaveValue('My preserved training draft');
  await expect(page.getByRole('button', { name: 'Recordings', exact: true })).toBeEnabled();
  const epochs=page.getByRole('spinbutton',{name:'Training epochs',exact:true});
  await epochs.fill('2');
  await expect(page.getByText('Setup changed — check again',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();
  await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
  await expect(page.locator('#training-start-reasons li')).toHaveCount(1);
  expect(checks).toHaveLength(2);
  supported = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(setup).toBeEnabled(); await expect(name).toBeEnabled();
  await expect(name).toHaveValue('My preserved training draft');
  await expect(epochs).toHaveValue('2');
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeEnabled();
  expect(heart.requests.filter(item=>item.path==='/api/training')).toEqual([]);
});
