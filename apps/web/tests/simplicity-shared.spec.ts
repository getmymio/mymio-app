import {test,expect} from '@playwright/test';
import {HEART,mockHeart,checkpoint,reference} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

const headers={'Access-Control-Allow-Origin':'*'};
const modes=(page:import('@playwright/test').Page)=>page.getByRole('group',{name:'Interface view',exact:true});

for(const width of [390,1440])test(`ready model has a visible continuation before optional browsing at ${width}px`,async({page})=>{
 const base=process.env.MYMIO_LIVE_TEST_PREFIX??'';
 const heart=await mockModelCatalog(page);await page.setViewportSize({width,height:900});await page.goto(base+'/models/');await modes(page).getByRole('button',{name:'Simple',exact:true}).click();
 const installed=page.getByRole('article',{name:'Weight OmniVoice',exact:true});
 await expect(installed).toContainText('On your device');
 const action=page.getByRole('link',{name:'Continue to My Voices',exact:true});
 await expect(action).toBeInViewport();
 await action.click();
 await expect(page).toHaveURL(new RegExp(base+'/voices/\\?checkpoint=omnivoice#create-voice-profile$'));
 await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toBeVisible();
 await page.goBack();
 await page.getByRole('combobox',{name:'Browse models by language',exact:true}).selectOption('fr');
 const french=page.getByRole('article',{name:'Weight French base weights',exact:true});
 await expect(action).toHaveCount(0);
 await expect(french).toContainText('1.20 GB');await expect(french).toContainText('CC-BY-4.0');
 expect(heart.downloads).toEqual([]);await french.getByRole('button',{name:'Download model',exact:true}).click();
 await expect.poll(()=>heart.downloads).toEqual(['french-base']);await expect(french.getByRole('button',{name:/Downloading/})).toBeDisabled();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('installed model does not claim ready when runtime needs repair',async({page})=>{
 const heart=await mockModelCatalog(page);await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,json:{status:'ok',engine_available:false,training_available:false,device:'cpu'}}));
 await page.goto('/models/');await modes(page).getByRole('button',{name:'Simple',exact:true}).click();
 const next=page.getByRole('complementary',{name:'Continue with a speech model',exact:true});
 await expect(next).toContainText('Finish speech setup');await expect(next.getByRole('link',{name:'Review speech setup',exact:true})).toHaveAttribute('href','/settings/?returnTo=%2Fmodels%2F#workspace-status');
 await expect(next.getByText('OmniVoice is ready',{exact:true})).toHaveCount(0);expect(heart.downloads).toEqual([]);
});

test('Simple defaults keep the full private style editor optional and retain its draft',async({page})=>{
 const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push({id:'saved',name:'Saved voice',checkpoint_id:checkpoint.id,reference_id:reference.id,speed:1});
 await page.goto('/settings/#voice-expression');const preview=page.getByRole('region',{name:'Private speaking style preview',exact:true});
 await expect(preview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toBeHidden();
 await preview.getByText('Try these saved settings',{exact:true}).click();await preview.getByRole('combobox',{name:'Delivery preview voice',exact:true}).selectOption('saved');
 await preview.getByRole('textbox',{name:'Delivery preview message',exact:true}).fill('Zachowaj moje słowa!');
 await expect(preview.getByRole('region',{name:'Speaking styles',exact:true})).toBeVisible();
 await preview.getByText('Try these saved settings',{exact:true}).click();await modes(page).getByRole('button',{name:'Advanced',exact:true}).click();
 await expect(preview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue('Zachowaj moje słowa!');
 const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});await navigation.getByRole('link',{name:'Performance',exact:true}).click();await navigation.getByRole('link',{name:'Speech defaults',exact:true}).click();
 await expect(preview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue('Zachowaj moje słowa!');expect(heart.requests).toEqual([]);
});

test('Simple private-style bookmark opens its optional editor directly',async({page})=>{
 const heart=await mockHeart(page,{interfaceMode:'simple'});await page.goto('/settings/#expression-private-preview');
 await expect(page.getByRole('textbox',{name:'Delivery preview message',exact:true})).toBeVisible();
 await expect(modes(page).getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');expect(heart.requests).toEqual([]);
});

test('healthy setup offers a first voice then an explicit return to the repaired task',async({page})=>{
 const heart=await mockHeart(page,{interfaceMode:'simple'});await page.route(HEART+'/api/references',route=>route.fulfill({headers,json:[]}));await page.goto('/settings/');
 const next=page.getByRole('complementary',{name:'Your next step',exact:true});await expect(next.getByRole('link',{name:'Create your first voice',exact:true})).toHaveAttribute('href','/voices/#your-voice');
 await page.goto('/settings/?returnTo=%2Fsandbox%2F%3Fprofile%3Dsaved#workspace-status');await expect(next.getByRole('link',{name:'Return to your task',exact:true})).toHaveAttribute('href','/sandbox/?profile=saved');
 await page.waitForTimeout(200);await expect(page).toHaveURL(/\/settings\//);await next.getByRole('link',{name:'Return to your task',exact:true}).click();await expect(page).toHaveURL(/\/sandbox\/\?profile=saved$/);expect(heart.requests).toEqual([]);
});

for(const target of ['https://example.com/','//example.com/','/voices/\\evil','/settings/'])test(`setup continuation rejects unrelated return target ${target}`,async({page})=>{
 await mockHeart(page,{interfaceMode:'simple'});await page.goto(`/settings/?returnTo=${encodeURIComponent(target)}`);
 const next=page.getByRole('complementary',{name:'Your next step',exact:true});await expect(next.getByRole('link',{name:'Return to your task',exact:true})).toHaveCount(0);await expect(next.getByRole('link',{name:'Create your first voice',exact:true})).toBeVisible();
});

test('help offers the relevant continuation and keeps its explicit close action',async({page})=>{
 const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push({id:'saved',name:'Saved voice',checkpoint_id:checkpoint.id,reference_id:reference.id,speed:1});
 await page.goto('/settings/');await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
 const help=page.getByRole('dialog',{name:'Getting started',exact:true});await expect(help.getByRole('link',{name:'Test a saved voice privately',exact:true})).toHaveAttribute('href','/sandbox/?tab=tts&voice=saved');await help.getByRole('button',{name:'Got it',exact:true}).click();await expect(help).toHaveCount(0);expect(heart.requests).toEqual([]);
});

test('repair and return retain the current Streamer section after navigation',async({page})=>{
 await mockHeart(page,{interfaceMode:'simple'});let ready=false;
 await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,json:{status:'ok',engine_available:ready,device:'cpu',training_available:false}}));
 await page.goto('/streamer/?tab=voices');const setup=page.getByRole('link',{name:'Review speech setup',exact:true});
 await expect.poll(async()=>new URL(await setup.getAttribute('href')??'', 'http://localhost').searchParams.get('returnTo')).toBe('/streamer/?tab=voices');
 await page.getByRole('tab',{name:'Moderation',exact:true}).click();
 await expect.poll(async()=>new URL(await setup.getAttribute('href')??'', 'http://localhost').searchParams.get('returnTo')).toBe('/streamer/?tab=moderation');
 await setup.click();ready=true;await page.getByRole('button',{name:'Check connection',exact:true}).click();
 await expect(page.getByRole('link',{name:'Return to your task',exact:true})).toHaveAttribute('href','/streamer/?tab=moderation');
});

test('same-page setup query updates do not keep a stale return destination',async({page})=>{
 await mockHeart(page,{interfaceMode:'simple'});await page.goto('/settings/?returnTo=%2Fsandbox%2F');
 const next=page.getByRole('complementary',{name:'Your next step',exact:true}).getByRole('link',{name:'Return to your task',exact:true});await expect(next).toHaveAttribute('href','/sandbox/');
 await page.evaluate(()=>history.pushState(null,'','?returnTo=%2Fstudio%2F'));await expect(next).toHaveAttribute('href','/studio/');await page.goBack();await expect(next).toHaveAttribute('href','/sandbox/');
});

test('unsupported installed weights are not treated as a working speech setup',async({page})=>{
 await mockHeart(page,{interfaceMode:'simple'});await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers,json:[{...checkpoint,id:'legacy',model:'OtherTTS'}]}));
 await page.goto('/settings/');const next=page.getByRole('complementary',{name:'Your next step',exact:true});await expect(next.getByRole('link',{name:'Choose a speech model',exact:true})).toBeVisible();await expect(next).not.toContainText('Speech setup is ready');
});
