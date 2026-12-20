import {expect,test} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=voiceover';

test('reports an invalid footage replacement in the editor and keeps the current clip',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(entry);
  const input=page.locator('#studio-video-preview input[type=file]');
  const output=page.getByRole('tab',{name:'Preview & export',exact:true});
  const editor=page.getByRole('tab',{name:'Edit project',exact:true});
  await expect(page.getByRole('button',{name:'Add video',exact:true})).toBeEnabled();
  await input.setInputFiles({name:'current.mp4',mimeType:'video/mp4',buffer:Buffer.from('fixture picture')});
  await expect(output).toHaveAttribute('aria-selected','true');
  await editor.click();
  await input.setInputFiles({name:'incorrect.txt',mimeType:'text/plain',buffer:Buffer.from('fixture text')});
  const feedback=page.getByRole('alert').filter({hasText:'Choose an MP4 or WebM video.'});
  await expect(feedback).toBeVisible();
  await expect(feedback).toContainText('Your attached video is still in the project.');
  await expect(editor).toHaveAttribute('aria-selected','true');

  const chooser=page.waitForEvent('filechooser');
  await feedback.getByRole('button',{name:'Choose another video'}).click();
  await(await chooser).setFiles({name:'empty.mp4',mimeType:'video/mp4',buffer:Buffer.alloc(0)});
  await expect(page.getByRole('alert').filter({hasText:'This file is empty.'})).toBeVisible();
  await output.click();
  await expect(page.getByLabel('Original video preview: current.mp4')).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('opens the finished take from the editor in an audio-only preview',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(entry);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await page.getByRole('button',{name:'Open preview',exact:true}).click();
  const preview=page.locator('#studio-video-preview');
  await expect(preview).toBeFocused();
  await expect(preview.getByRole('heading',{name:'Voiceover preview',exact:true})).toBeVisible();
  await expect(preview.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await expect(preview).toContainText('estimated subtitle timings');
  await expect(preview.locator('.preview-stage')).toHaveCount(0);
  expect(heart.requests.map(request=>request.path)).toEqual(['/api/synthesize']);
});
