import {test,expect} from '@playwright/test';
import {mockHeart,reference} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

for(const width of [1440,1024,390]){
 test(`Studio keeps script, voice and review in the same reading order at ${width}px`,async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'layout-voice',name:'Polish narrator',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1});
  await page.setViewportSize({width,height:980});
  await page.goto('/studio/');
  const script=page.locator('.studio-compose>.script-panel'),voice=page.locator('.studio-compose>.voice-panel'),preview=page.locator('.studio-review>.preview-panel');
  await expect(script.getByRole('textbox',{name:'Script',exact:true})).toBeEnabled();
  const boxes=await Promise.all([script.boundingBox(),voice.boundingBox(),preview.boundingBox()]);
  expect(boxes.every(Boolean)).toBe(true);
  expect(boxes[1]!.y).toBeGreaterThanOrEqual(boxes[0]!.y+boxes[0]!.height);
  expect(boxes[2]!.y).toBeGreaterThanOrEqual(boxes[1]!.y+boxes[1]!.height);
  expect(await page.locator('.studio-compose>section').evaluateAll(nodes=>nodes.map(node=>node.classList.contains('script-panel')?'script':'voice'))).toEqual(['script','voice']);
  await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption('layout-voice');
  await expect(page.locator('.studio-custom-voice')).not.toHaveAttribute('open','');
  await page.locator('.studio-custom-voice>summary').click();
  await expect(page.getByRole('combobox',{name:'Speech model',exact:true})).toHaveValue('omnivoice');
  await expect(page.getByRole('slider',{name:'Speaking pace',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(heart.requests).toEqual([]);
 });

 test(`Sandbox follows message, options, results and preview at ${width}px`,async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.setViewportSize({width,height:980});
  await page.goto('/sandbox/?tab=tts');
  const controls=page.locator('.sandbox-controls'),output=page.locator('.sandbox-output');
  await expect(page.getByRole('button',{name:'Run analysis',exact:true})).toBeEnabled();
  const left=await controls.boundingBox(),right=await output.boundingBox();
  expect(right!.y).toBeGreaterThanOrEqual(left!.y+left!.height);
  await page.getByRole('navigation',{name:'Sandbox workflow',exact:true}).getByRole('link',{name:'2 Adjust test options',exact:true}).click();
  await expect(page.locator('#sandbox-options')).toBeFocused();
  await page.getByRole('button',{name:'Run analysis',exact:true}).click();
  await expect(page.getByRole('heading',{name:'3. Follow the pipeline',exact:true})).toBeFocused();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(heart.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare']);
  expect(heart.liveRequests).toEqual([]);
 });
}
