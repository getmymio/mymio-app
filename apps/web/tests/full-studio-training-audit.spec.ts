import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

for(const width of [390,320])for(const interfaceMode of ['simple','advanced'] as const){
  test(`Studio keeps script, voice, preview, timeline and export in reading order at ${width}px in ${interfaceMode}`,async({page})=>{
    const heart=await mockHeart(page,{interfaceMode});
    await page.setViewportSize({width,height:1000});
    await page.goto('/studio/');
    await expect(page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:interfaceMode==='simple'?'Simple':'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeEnabled();
    await expect(page.getByRole('button',{name:'Refresh connection',exact:true})).toBeEnabled();
    const sections=interfaceMode==='simple'?['.script-panel','.voice-panel','.studio-listen-download','.video-export-panel']:['.script-panel','.voice-panel','.preview-panel','.timeline-panel','.video-export-panel'];
    let precedingBottom=0;
    for(const selector of sections){
      const section=page.locator(selector);await expect(section).toBeVisible();
      const box=await section.boundingBox();
      expect(box,`${selector} must have a layout box`).not.toBeNull();
      expect(box!.y,`${selector} must follow the preceding editor section`).toBeGreaterThanOrEqual(precedingBottom);
      precedingBottom=box!.y+box!.height;
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(heart.requests).toEqual([]);
  });
}

test('mobile training stage changes return focus and the viewport to the workflow',async({page})=>{
  const heart=await mockHeart(page);
  await page.setViewportSize({width:390,height:900});
  await page.goto('/fine-tuning/');
  const steps=page.getByRole('navigation',{name:'Fine-tuning steps',exact:true});
  await steps.getByRole('button',{name:/Training setup/}).click();
  await page.getByRole('button',{name:'Recordings',exact:true}).click();
  await expect(steps).toBeFocused();
  await expect(steps.getByRole('button',{name:/Your recordings/})).toHaveAttribute('aria-current','step');
  await expect.poll(async()=>{const box=await steps.boundingBox();return Boolean(box&&box.y>=0&&box.y<450);}).toBe(true);
  await expect(page.getByRole('combobox',{name:'Training language',exact:true})).toBeInViewport();
  expect(heart.requests).toEqual([]);
});

test('Studio keeps a persistent speech error and the Polish draft until an explicit retry succeeds',async({page})=>{
  await mockHeart(page);
  let attempts=0;
  await page.route(`${HEART}/api/synthesize`,async route=>{
    if(++attempts===1)await route.fulfill({status:500,json:{detail:'The selected recording could not be prepared.'}});
    else await route.fulfill({json:{id:'speech-test',audio_url:'/api/audio/speech-test.wav',duration:1,sample_rate:24000}});
  });
  await page.goto('/studio/');
  const script='Cześć! Czy słyszysz całe zdanie? Jutro spróbujemy ponownie.';
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(script);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  const error=page.locator('#studio-speech-error');
  await expect(error).toHaveAttribute('role','alert');
  await expect(error).toContainText('Quick test failed. The selected recording could not be prepared.');
  await expect(error).toContainText('Your script and voice settings are kept.');
  await page.getByRole('button',{name:/Subtitle blocks/}).click();
  await expect(error).toBeVisible();
  await page.getByRole('button',{name:'Script editor',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(script);
  expect(attempts).toBe(1);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await expect(error).toHaveCount(0);
  expect(attempts).toBe(2);
});

test('unchanged evaluation examples cannot discard saved listening notes',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto('/fine-tuning/');
  await page.getByRole('button',{name:/Evaluate voice/}).click();
  const example=page.getByRole('button',{name:'Use example text',exact:true});
  await page.locator('.fine-tuning-notes-disclosure>summary').click();
  await page.getByLabel('Voice comparison notes',{exact:true}).fill('The first and last Polish words sound correct.');
  await page.getByLabel('Preferred comparison voice',{exact:true}).selectOption('base');
  await expect(example).toBeDisabled();
  await expect(page.getByLabel('Voice comparison notes',{exact:true})).toHaveValue('The first and last Polish words sound correct.');
  await expect(page.getByLabel('Preferred comparison voice',{exact:true})).toHaveValue('base');
  await page.getByLabel('Evaluation test text',{exact:true}).fill('Inne zdanie do porównania.');
  await expect(example).toBeEnabled();
  await example.click();
  await expect(page.getByLabel('Evaluation test text',{exact:true})).toHaveValue(/Czy możesz otworzyć okno/);
  await expect(example).toBeDisabled();
  expect(heart.requests).toEqual([]);
});
