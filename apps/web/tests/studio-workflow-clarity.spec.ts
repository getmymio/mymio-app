import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const sampleVideo={name:'My holiday video.mp4',mimeType:'video/mp4',buffer:Buffer.from('Unplayable local video fixture; no model or media export runs.')};
const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=voiceover';

test('navigates between the project and export by keyboard and returns from subtitle blocks to the script',async({page})=>{
 const heart=await mockHeart(page);
 await page.setViewportSize({width:320,height:900});
 await page.goto(entry);
 await expect(page.getByRole('heading',{name:'Voiceover project',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
 const tasks=page.getByRole('tablist',{name:'Studio tasks'});
 const edit=tasks.getByRole('tab',{name:'Edit project'});
 const output=tasks.getByRole('tab',{name:/Preview & export/});
 await expect(edit).toHaveAttribute('aria-selected','true');
 await page.getByRole('button',{name:/Subtitle blocks/}).click();
 const write=page.getByRole('button',{name:'Script editor',exact:true});
 await write.focus();await page.keyboard.press('Enter');
 await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeFocused();
 await expect(page.getByText('Example script — replace these words with your own.',{exact:true})).toBeVisible();
 await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toBeVisible();
 await edit.focus();await page.keyboard.press('ArrowRight');
 await expect(output).toBeFocused();await expect(output).toHaveAttribute('aria-selected','true');
 await expect(page.getByRole('region',{name:'Video and voiceover export'})).toBeVisible();
 await page.keyboard.press('ArrowLeft');await expect(edit).toBeFocused();
 await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
 expect(heart.requests).toEqual([]);
});

test('imports from the project toolbar, identifies the chosen file and explains what a project draft retains',async({page})=>{
 const heart=await mockHeart(page);await page.goto(entry);
 const edit=page.getByRole('tab',{name:'Edit project'});
 const output=page.getByRole('tab',{name:/Preview & export/});
 const chooser=page.waitForEvent('filechooser');
 await page.getByRole('button',{name:'Add video',exact:true}).click();
 await(await chooser).setFiles(sampleVideo);
 await expect(page.locator('.studio-imported-video')).toContainText(sampleVideo.name);
 await expect(page.locator('#studio-video-preview').getByRole('button',{name:/Replace video/})).toBeVisible();
 await expect(output).toHaveAttribute('aria-selected','true');
 await edit.click();
 await expect(page.locator('.studio-draft-scope')).toContainText('Add your video again after reopening.');
 await expect(page.getByRole('button',{name:'Replace video',exact:true})).toBeVisible();
 await output.click();
 await page.getByRole('button',{name:'Remove video',exact:true}).click();
 await expect(page.locator('.studio-imported-video')).toHaveCount(0);
 await edit.click();
 await expect(page.getByRole('button',{name:'Add video',exact:true})).toBeVisible();
 expect(heart.requests).toEqual([]);
});

test('explains both video export requirements and blocks invalid trim values without losing audio or settings',async({page})=>{
 const heart=await mockHeart(page);await page.goto(entry);
 const panel=page.getByRole('region',{name:'Video and voiceover export',exact:true});
 const output=page.getByRole('tab',{name:/Preview & export/});
 await output.click();
 await expect(panel.getByRole('list',{name:'Video export requirements',exact:true})).toContainText('Video needed');
 await expect(panel.getByRole('list',{name:'Video export requirements',exact:true})).toContainText('Voiceover needed');
 await page.getByRole('tab',{name:'Edit project'}).click();
 await page.getByRole('button',{name:'Quick test',exact:true}).click();
 await output.click();
 await expect(panel).toContainText('Voiceover ready');
 await expect(panel).toContainText('Quick test audio · compile for captions');
 await expect(panel.getByRole('button',{name:'Export voiceover video',exact:true})).toBeDisabled();
 await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles(sampleVideo);
 const exportButton=panel.getByRole('button',{name:'Export voiceover video',exact:true});
 await expect(exportButton).toBeEnabled();
 await expect(panel.getByText('Original video audio is muted.',{exact:false})).toBeVisible();
 await panel.getByRole('spinbutton',{name:'Clip start (seconds)',exact:true}).fill('3');
 const end=panel.getByRole('spinbutton',{name:'Clip end (seconds)',exact:true});
 await end.fill('1');await expect(end).toHaveAttribute('aria-invalid','true');
 await expect(exportButton).toBeDisabled();
 await expect(exportButton).toHaveAttribute('aria-describedby','studio-export-range-error');
 await end.fill('7');await expect(end).toHaveAttribute('aria-invalid','false');
 await expect(exportButton).toBeEnabled();
 await expect(page.locator('audio[aria-label="Voiceover playback"]')).toHaveAttribute('src',/speech-test/);
 expect(heart.requests.filter(request=>request.path==='/api/studio/export')).toEqual([]);
});
