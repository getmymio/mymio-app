import {test,expect} from '@playwright/test';
import {mockHeart,reference} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const switchView=async(page:import('@playwright/test').Page,name:'Simple'|'Advanced')=>{
 await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name,exact:true}).click();
 await expect(page.locator('.workspace')).toHaveAttribute('data-interface-mode',name.toLowerCase());
};

test('Simple Studio keeps the writing and preview workflow while Advanced retains custom project controls',async({page})=>{
 const heart=await mockHeart(page);
 heart.profiles.push({id:'narrator',name:'My narrator',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1});
 await page.goto('/studio/');
 const script=page.getByRole('textbox',{name:'Script',exact:true});
 await script.fill('Keep my words and detailed project settings.');
 await page.getByRole('spinbutton',{name:'Max. characters',exact:true}).fill('180');
 const pace=page.getByRole('slider',{name:'Speaking pace',exact:true});
 await pace.focus();for(let step=0;step<5;step++)await pace.press('ArrowRight');
 await switchView(page,'Simple');
 await expect(script).toHaveValue('Keep my words and detailed project settings.');
 await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeHidden();
 await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeHidden();
 await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
 await expect(page.locator('.parser-settings')).toBeHidden();
 await expect(page.locator('.studio-custom-voice')).toBeHidden();
 await expect(page.getByRole('region',{name:'Speaking styles',exact:true})).toBeHidden();
 await expect(page.getByRole('button',{name:'VTT',exact:true})).toBeHidden();
 await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
 await expect.poll(()=>heart.requests.some(item=>item.path==='/api/synthesize')).toBe(true);
 expect(heart.requests.find(item=>item.path==='/api/synthesize')?.body).toMatchObject({text:'Keep my words and detailed project settings.',speed:1.25});
 await switchView(page,'Advanced');
 await expect(page.getByRole('spinbutton',{name:'Max. characters',exact:true})).toHaveValue('180');
 await expect(page.getByRole('slider',{name:'Speaking pace',exact:true})).toHaveValue('1.25');
 await expect(script).toHaveValue('Keep my words and detailed project settings.');
});

test('Simple Studio explains a hidden invalid parser draft and reveals it without discarding the input',async({page})=>{
 await mockHeart(page);await page.goto('/studio/');
 const limit=page.getByRole('spinbutton',{name:'Max. characters',exact:true});
 await limit.fill('301');
 await switchView(page,'Simple');
 await expect(page.getByText('Finish the subtitle block length in Advanced before generating speech.',{exact:true})).toBeVisible();
 const notice=page.getByRole('note').filter({has:page.getByText('Custom subtitle settings are active',{exact:true})});
 await notice.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
 await expect(limit).toBeVisible();await expect(limit).toHaveValue('301');
});

test('Simple Sandbox can analyse and generate speech while retaining hidden test overrides and receipts',async({page})=>{
 const heart=await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');
 await page.getByRole('button',{name:'Text to speech',exact:true}).click();
 await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep my private test choices.');
 await page.getByText('Text cleanup & reading',{exact:true}).click();
 await page.getByLabel('Prepare text before speech',{exact:true}).check();
 await page.getByRole('spinbutton',{name:'Sandbox repair time limit',exact:true}).fill('7');
 await switchView(page,'Simple');
 await expect(page.getByRole('region',{name:'Sandbox test options',exact:true})).toBeHidden();
 await expect(page.locator('#sandbox-simple-options')).toBeVisible();
 await expect(page.getByText('Custom test settings are active',{exact:true})).toBeVisible();
 await page.getByText('Custom test settings are active',{exact:true}).click();
 await page.getByLabel('Clean up the message before reading',{exact:true}).uncheck();
 await page.getByRole('button',{name:'Generate preview',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Your voice preview',exact:true})).toBeFocused();
 await expect(page.locator('.sandbox-stages')).toBeHidden();
 await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
 await expect.poll(()=>heart.requests.some(item=>item.path==='/api/sandbox/render')).toBe(true);
 expect(heart.requests.find(item=>item.path==='/api/sandbox/prepare')?.body).toMatchObject({text:'Keep my private test choices.',analysis:{enabled:false,timeout_seconds:7}});
 await switchView(page,'Advanced');
 await expect(page.getByRole('spinbutton',{name:'Sandbox repair time limit',exact:true})).toHaveValue('7');
 await expect(page.locator('.sandbox-stages')).toBeVisible();
 await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep my private test choices.');
 expect(heart.liveRequests).toEqual([]);
});
