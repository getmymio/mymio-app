import {test,expect} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';
import {mockProcessingPresets} from './processing-presets-fixture';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const screenshots=resolve(__dirname,'../../../.runtime/verification/ui-declutter-streamer');
mkdirSync(screenshots,{recursive:true});

test('keeps stream operations clear and opens setup only when asked',async({page})=>{
  const fixture=await mockLiveExtras(page);await page.goto(livePrefix+'/streamer/');
  await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('complementary',{name:'Stream setup progress',exact:true})).toHaveCount(0);
  await expect(page.getByRole('combobox',{name:'Live processing preset',exact:true})).not.toBeVisible();
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toHaveCount(0);
  await page.screenshot({path:resolve(screenshots,'dashboard-desktop.png')});
  await page.getByRole('button',{name:'Setup checklist',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream setup',exact:true});
  await expect(dialog).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('overflow','hidden');
  await dialog.getByRole('button',{name:'Choose alert voice',exact:true}).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('tab',{name:'Voice Rules',exact:true})).toHaveAttribute('aria-selected','true');
  expect(fixture.requests).toEqual([]);
});

test('retains preset selection across its dialog without applying anything',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.goto(livePrefix+'/streamer/');
  await expect(page.getByRole('combobox',{name:'Live processing preset',exact:true})).not.toBeVisible();
  const opener=page.getByRole('button',{name:'Processing presets',exact:true});
  await opener.click();const dialog=page.getByRole('dialog',{name:'Processing presets',exact:true});
  const picker=dialog.getByRole('combobox',{name:'Live processing preset',exact:true});
  await picker.selectOption('polish-clean');
  await dialog.getByRole('button',{name:'Close processing presets',exact:true}).click();
  await expect(opener).toBeFocused();
  await opener.click();await expect(picker).toHaveValue('polish-clean');
  expect(fixture.presetRequests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
});

test('only shows the shared save bar for unsaved changes and keeps those changes across sections',async({page})=>{
  const fixture=await mockLiveExtras(page);await page.goto(livePrefix+'/streamer/?tab=moderation');
  const bar=page.getByRole('complementary',{name:'Save shared alert settings',exact:true});
  await expect(bar).toHaveCount(0);
  const words=page.getByLabel('Banned words or phrases',{exact:true});await words.fill('unfinished phrase');
  await expect(bar.getByRole('button',{name:'Save changes',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:'Connections',exact:true}).click();
  await expect(bar).toBeVisible();
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  await expect(words).toHaveValue('unfinished phrase');
  const discard=bar.getByRole('button',{name:'Discard draft',exact:true});
  const confirmation=page.getByRole('dialog',{name:'Discard Streamer draft?',exact:true});
  await discard.click();
  await expect(confirmation).toContainText('changes in other Streamer sections');
  await confirmation.getByRole('button',{name:'Keep editing',exact:true}).click();
  await expect(discard).toBeFocused();
  await expect(words).toHaveValue('unfinished phrase');
  await discard.click();
  await confirmation.getByRole('button',{name:'Discard unsaved changes',exact:true}).click();
  await expect(bar).toHaveCount(0);expect(fixture.requests).toEqual([]);
});

test('places private persona testing and action tools in separate retained dialogs',async({page})=>{
  const fixture=await mockLiveExtras(page);
  fixture.personas.push({id:'friendly-persona',name:'Friendly companion',language:'en',answers:{},
    created_at:'2026-11-15T12:00:00Z',updated_at:'2026-11-15T12:00:00Z',personalization:'prompt',is_ai:true});
  fixture.chatSettings.persona_id='friendly-persona';
  await page.goto(livePrefix+'/streamer/?tab=chat');
  await expect(page.getByRole('region',{name:'Try your AI persona',exact:true})).not.toBeVisible();
  await expect(page.getByRole('textbox',{name:'Message for AI persona',exact:true})).not.toBeVisible();
  await expect(page.getByRole('heading',{name:'Friendly companion',exact:true})).toBeVisible();
  await page.screenshot({path:resolve(screenshots,'persona-overview-desktop.png')});
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const testDialog=page.getByRole('dialog',{name:'Test your persona',exact:true});
  const message=testDialog.getByRole('textbox',{name:'Message for AI persona',exact:true});
  await message.fill('A private unfinished question');
  await testDialog.getByRole('button',{name:'Close persona test',exact:true}).click();
  await page.getByRole('button',{name:'Action tags & prompts',exact:true}).click();
  const actions=page.getByRole('dialog',{name:'Action tags & prompts',exact:true});
  await expect(actions).toBeVisible();
  await expect(message).not.toBeVisible();
  await actions.getByRole('button',{name:'Close action tags',exact:true}).click();
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  await expect(message).toHaveValue('A private unfinished question');
  expect(fixture.requests).toEqual([]);
  await testDialog.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  await expect.poll(()=>fixture.requests.filter(item=>item.path==='/api/chat/reply').length).toBe(1);
  expect(fixture.requests.find(item=>item.path==='/api/chat/reply')!.body).toMatchObject({message:'A private unfinished question',speak:false});
  await expect(testDialog).toContainText('Welcome! Let us make this a calm and friendly stream.');
  await testDialog.getByRole('button',{name:'Close persona test',exact:true}).click();
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  await expect(testDialog).toContainText('Welcome! Let us make this a calm and friendly stream.');
});

test('keeps the review queue focused and preserves timing drafts when the settings dialog closes',async({page})=>{
  const fixture=await mockLiveExtras(page);await page.setViewportSize({width:390,height:844});
  await page.goto(livePrefix+'/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue',exact:true});
  await expect(queue.getByRole('article')).toHaveCount(2);
  await expect(queue.getByText('Automatic review is unavailable.',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('region',{name:'Queue timing and review',exact:true})).not.toBeVisible();
  await page.screenshot({path:resolve(screenshots,'queue-mobile.png')});
  await queue.getByRole('button',{name:'Queue settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Queue settings',exact:true});
  const gap=dialog.getByRole('spinbutton',{name:'Gap between alerts (seconds)',exact:true});
  await gap.fill('2.5');
  await dialog.getByRole('button',{name:'Close queue settings',exact:true}).click();
  await queue.getByRole('button',{name:'Queue settings (unsaved)',exact:true}).click();
  await expect(gap).toHaveValue('2.5');expect(fixture.requests).toEqual([]);
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
});

test('shows provider help on request and keeps connection setup free of unrelated checklists',async({page})=>{
  const fixture=await mockLiveExtras(page);await page.goto(livePrefix+'/streamer/?tab=connections');
  const help=page.getByRole('region',{name:'StreamElements connection steps',exact:true});
  await expect(help).not.toBeVisible();
  await expect(page.getByRole('heading',{name:'Before your next stream',exact:true})).toHaveCount(0);
  await page.getByText('Where to find StreamElements connection details',{exact:true}).click();
  await expect(help).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Channel ID',exact:true})).toBeVisible();
  expect(fixture.requests).toEqual([]);
});

test('the text-repair handoff does not expose unrelated persona forms',async({page})=>{
  const fixture=await mockLiveExtras(page);await page.goto(livePrefix+'/streamer/?tab=chat&setup=repair');
  await expect(page.getByRole('heading',{name:'Prepare the text repair engine',exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).not.toBeVisible();
  await expect(page.getByRole('button',{name:'Test persona',exact:true})).not.toBeVisible();
  await page.getByRole('button',{name:'Open persona settings',exact:true}).click();
  await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).toBeVisible();
  expect(fixture.requests).toEqual([]);
});
