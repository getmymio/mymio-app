import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockLanguageChat} from './live-language-fixture';
import {defaultAnalysis} from '../src/lib/donation-analysis';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
async function simple(page:Page){await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));}

for(const width of [1440,390]){
  test(`guides one provider at a time and keeps unsubmitted credentials when switching at ${width}px`,async({page})=>{
    await simple(page);const heart=await mockLiveExtras(page);await page.setViewportSize({width,height:1000});
    await page.goto('/streamer/?tab=connections');
    const elements=page.locator('#connect-streamelements'),labs=page.locator('#connect-streamlabs');
    await expect(elements).toBeVisible();await expect(labs).toBeHidden();
    await elements.getByText('Where to find StreamElements connection details',{exact:true}).click();
    await expect(elements.getByRole('region',{name:'StreamElements connection steps',exact:true})).toContainText('Show Secrets');
    await expect(elements.getByRole('link',{name:'Open StreamElements dashboard',exact:false})).toHaveAttribute('href','https://streamelements.com/dashboard/account/channels');
    await elements.getByRole('textbox',{name:'Channel ID',exact:true}).fill('private-draft-channel');await elements.getByLabel('Connection token',{exact:true}).fill('private-draft-token');
    await page.getByRole('navigation',{name:'Choose a streaming provider',exact:true}).getByRole('link',{name:/Streamlabs/}).click();
    await expect(labs).toBeVisible();await expect(elements).toBeHidden();await expect(labs).toContainText('Socket API token');
    await page.getByRole('navigation',{name:'Choose a streaming provider',exact:true}).getByRole('link',{name:/StreamElements/}).click();
    await expect(elements.getByRole('textbox',{name:'Channel ID',exact:true})).toHaveValue('private-draft-channel');await expect(elements.getByLabel('Connection token',{exact:true})).toHaveValue('private-draft-token');
    expect(heart.requests).toEqual([]);
  });

  test(`essential AI engine and persona setup work in Simple at ${width}px`,async({page})=>{
    await simple(page);const heart=await mockLanguageChat(page);heart.runtime.runtime_available=false;heart.personas.splice(0);heart.chatSettings.enabled=false;heart.chatSettings.persona_id=null;
    await page.setViewportSize({width,height:1000});await page.goto('/streamer/?tab=chat');
    const setup=page.getByRole('region',{name:'Guided AI reply setup',exact:true});
    await setup.getByRole('button',{name:'Install local chat engine',exact:true}).click();
    await expect.poll(()=>heart.jobs.length).toBe(1);expect(heart.jobs[0].kind).toBe('chat:runtime');
    heart.runtime.runtime_available=true;heart.jobs[0].status='complete';await page.reload();
    await setup.getByRole('button',{name:'Create persona',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Shape your AI persona',exact:true});await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox',{name:'Persona name',exact:true}).fill('Simple private persona');
    for(let step=0;step<5;step++){
      for(let question=1;question<=4;question++)await dialog.getByRole('textbox',{name:`Persona question ${step*4+question}`,exact:true}).fill('Warm and concise, with gentle humour.');
      if(step<4)await dialog.getByRole('button',{name:'Next questions',exact:true}).click();
    }
    await dialog.getByRole('button',{name:'Save AI persona',exact:true}).click();await expect(dialog).toBeHidden();
    expect(heart.chatSettings.enabled).toBe(false);expect(heart.personas[0].name).toBe('Simple private persona');
    await page.getByRole('button',{name:'Test persona',exact:true}).click();
    await expect(page.getByRole('dialog',{name:'Test your persona',exact:true})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');
  });
}

test('shared save stays visible beside a phone voice edit and states its full scope',async({page})=>{
  await simple(page);await mockLiveExtras(page);await page.setViewportSize({width:390,height:900});await page.goto('/streamer/?tab=voices');
  const voice=page.getByRole('combobox',{name:'Default voice',exact:true});await voice.selectOption('voice-live');await voice.scrollIntoViewIfNeeded();
  const save=page.getByRole('button',{name:'Save changes',exact:true});await expect(save).toBeEnabled();await expect(save).toBeInViewport({ratio:1});
  const footer=page.getByRole('complementary',{name:'Save shared alert settings',exact:true});await expect(footer).toContainText('Saves overlay design, voice rules and filters.');
  const written=page.waitForResponse(response=>response.url()===HEART+'/api/live/settings'&&response.request().method()==='PUT');
  await save.click();expect((await written).request().postDataJSON().default_profile_id).toBe('voice-live');await expect(footer).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('Simple model selection never downloads or turns on replies until explicitly requested',async({page})=>{
  await simple(page);const heart=await mockLanguageChat(page);heart.chatSettings.enabled=false;
  await page.goto('/streamer/?tab=chat');
  await page.getByRole('button',{name:'Choose model',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose your reply model',exact:true});
  await dialog.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('pl');expect(heart.requests).toEqual([]);expect(heart.jobs).toEqual([]);
  await dialog.getByRole('button',{name:'Choose Multilingual Backup',exact:true}).click();expect(heart.jobs).toEqual([]);
  await dialog.getByRole('button',{name:'Choose Polish Small',exact:true}).click();expect(heart.jobs).toEqual([]);
  await dialog.getByRole('button',{name:'Download selected model',exact:true}).click();await expect.poll(()=>heart.jobs.length).toBe(1);expect(heart.jobs[0].kind).toBe('chat:model:polish-small');
  await dialog.getByRole('button',{name:'Save model choice',exact:true}).click();await expect(dialog).toBeHidden();
  expect(heart.chatSettings.language).toBe('pl');expect(heart.chatSettings.model_by_language?.pl).toBe('polish-small');expect(heart.chatSettings.enabled).toBe(false);
});

test('a private persona test preserves the global Off switch and never adds a queue item',async({page})=>{
  await simple(page);const heart=await mockLanguageChat(page);heart.chatSettings.enabled=false;const initial=heart.items.length;
  await page.goto('/streamer/?tab=chat');const power=page.getByRole('switch',{name:'AI companion',exact:true});await expect(power).toHaveAttribute('aria-checked','false');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const live=page.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true});await expect(live).toBeDisabled();await expect(live).not.toBeChecked();
  await page.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('[q] What should we play?');await page.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  await expect(page.locator('.live-chat-thread')).toContainText('A measured reply');
  const sent=heart.requests.filter(request=>request.path==='/api/chat/reply');expect(sent).toHaveLength(1);expect(sent[0].body).toMatchObject({private_test:true,speak:false,persona_id:'language-host',message:'[q] What should we play?'});
  expect(heart.items).toHaveLength(initial);expect(heart.chatSettings.enabled).toBe(false);expect(heart.requests.some(request=>request.path==='/api/chat/settings')).toBe(false);await page.keyboard.press('Escape');await expect(power).toHaveAttribute('aria-checked','false');
});

test('Simple repair toggles show missing readiness and open the exact engine setup',async({page})=>{
  await simple(page);await mockLiveExtras(page);
  const settings={...structuredClone(defaultAnalysis),repair_diacritics:true};
  await page.route(`${HEART}/api/donation-analysis/**`,async route=>{
    const path=new URL(route.request().url()).pathname;
    const value=path.endsWith('/settings')?settings:path.endsWith('/status')?{runtime_available:false,repair_available:false,model_id:settings.model_id,models:[{id:settings.model_id,name:'Small repair model',ready:false,downloadable:true,language_codes:['pl']}]}:path.endsWith('/7tv')?{source:null,count:0,emotes:[],updated_at:null}:[];
    await route.fulfill({headers,json:value});
  });
  await page.goto('/streamer/?tab=analysis');const readiness=page.getByRole('status',{name:'Text repair readiness',exact:true});await expect(readiness).toContainText('Text repair needs a local engine');await expect(readiness).toContainText('original wording is kept');
  await readiness.getByRole('link',{name:'Set up text repair engine',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Chat persona',exact:true})).toHaveAttribute('aria-selected','true');await expect(page.getByRole('region',{name:'Guided AI reply setup',exact:true})).toContainText('Text repair uses the same local engine');
});

for(const reason of ['The selected model does not support Polish.','Voice training is using the local engine.']){
  test(`downloaded repair models never override unavailable service status: ${reason}`,async({page})=>{
    await simple(page);await mockLiveExtras(page);const settings={...structuredClone(defaultAnalysis),language:'pl',repair_diacritics:true};
    await page.route(`${HEART}/api/donation-analysis/**`,async route=>{
      const path=new URL(route.request().url()).pathname;
      const value=path.endsWith('/settings')?settings:path.endsWith('/status')?{runtime_available:true,repair_available:false,model_id:settings.model_id,models:[{id:settings.model_id,name:'Downloaded model',ready:true,downloadable:true,language_codes:['en']}],message:reason}:path.endsWith('/7tv')?{source:null,count:0,emotes:[],updated_at:null}:[];
      await route.fulfill({headers,json:value});
    });
    await page.goto('/streamer/?tab=analysis');const readiness=page.getByRole('status',{name:'Text repair readiness',exact:true});
    await expect(readiness).toContainText('Text repair is unavailable');await expect(readiness).toContainText(reason);await expect(readiness).not.toContainText('Text repair is ready');
    await expect(readiness.getByRole('button',{name:'Refresh repair availability',exact:true})).toBeEnabled();
  });
}

test('repair readiness applies only to the checked saved model and language, not a changed draft',async({page})=>{
  await simple(page);await mockLiveExtras(page);const settings={...structuredClone(defaultAnalysis),language:'pl',repair_diacritics:true};
  await page.route(`${HEART}/api/donation-analysis/**`,async route=>{
    const path=new URL(route.request().url()).pathname;
    const value=path.endsWith('/settings')?settings:path.endsWith('/status')?{runtime_available:true,repair_available:true,model_id:settings.model_id,models:[{id:settings.model_id,name:'Checked model',ready:true,downloadable:true,language_codes:['pl','fr']},{id:'other-model',name:'Other downloaded model',ready:true,downloadable:true,language_codes:['pl','fr']}]}:path.endsWith('/7tv')?{source:null,count:0,emotes:[],updated_at:null}:[];
    await route.fulfill({headers,json:value});
  });
  await page.goto('/streamer/?tab=analysis');const readiness=page.getByRole('status',{name:'Text repair readiness',exact:true});
  await expect(readiness).toContainText('Text repair is ready');await page.getByRole('combobox',{name:'Donation analysis language',exact:true}).selectOption('fr');
  await expect(readiness).toContainText('Model downloaded; check this draft');await expect(readiness).not.toContainText('Text repair is ready');
  await page.getByRole('combobox',{name:'Donation analysis language',exact:true}).selectOption('pl');await expect(readiness).toContainText('Text repair is ready');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await page.getByRole('combobox',{name:'Donation repair model',exact:true}).selectOption('other-model');await expect(readiness).toContainText('Model downloaded; check this draft');await expect(readiness).not.toContainText('Text repair is ready');
  await expect(readiness.getByRole('link',{name:'Check this draft in Private preview',exact:true})).toHaveAttribute('href','#donation-analysis-preview');
});

test('setup checks the installed URL once and requests a fresh alert after a saved design change',async({page})=>{
  await simple(page);const heart=await mockLiveExtras(page);
  await page.route(`${HEART}/api/integrations`,route=>route.fulfill({headers,json:[{provider:'streamelements',status:'connected',dispatch_status:'ready',dependencies_available:true}]}));
  await page.goto('/streamer/?tab=voices');await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption('voice-live');await page.getByRole('button',{name:'Save changes',exact:true}).click();
  const checklist=page.getByRole('button',{name:'Setup checklist',exact:true});
  const guide=page.getByRole('complementary',{name:'Stream setup progress',exact:true});
  await checklist.click();await expect(guide).toContainText('Next: Check message rules');
  await guide.getByRole('button',{name:'Check message rules',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Moderation',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('checkbox',{name:'I have checked my saved message rules',exact:true}).check();
  await page.getByRole('link',{name:'Add the browser source in OBS',exact:true}).click();
  const source=page.getByRole('region',{name:'OBS browser source',exact:true});const obs=source.getByRole('checkbox',{name:'I added this saved source in OBS',exact:true});await expect(obs).not.toBeChecked();
  await source.getByRole('button',{name:'Copy browser source URL',exact:true}).click();await expect(obs).not.toBeChecked();await obs.check();
  await source.getByRole('link',{name:'Next: Check a test alert',exact:true}).click();await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toHaveAttribute('aria-selected','true');await expect(page.locator('.sd-sandbox')).toHaveAttribute('open','');
  await page.locator('.sd-sandbox').getByRole('button',{name:'Trigger test alert',exact:true}).click();const checked=page.getByRole('checkbox',{name:'I checked this test alert in OBS',exact:true});await expect(checked).not.toBeChecked();await checked.check();await checklist.click();await expect(guide).toContainText('Stream setup checked');
  await page.reload();await checklist.click();await expect(guide).toContainText('Stream setup checked');await page.keyboard.press('Escape');
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  const nextTest=source.getByRole('link',{name:'Next: Check a test alert',exact:true});
  await expect(source.getByText('Test alert checked in OBS.',{exact:true})).toBeVisible();
  await page.getByLabel('Accent color',{exact:true}).fill('#224466');await expect(nextTest).toBeHidden();
  await page.getByRole('button',{name:'Save changes',exact:true}).click();await expect(obs).toBeChecked();
  await expect(nextTest).toBeVisible();await checklist.click();await expect(guide).toContainText('Next: Check a test alert');
  expect(heart.requests.some(request=>/approve|reject|pause|clear/.test(request.path))).toBe(false);
});

test('phone section navigation is compact and preserves all eight keyboard destinations',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:390,height:900});await page.goto('/streamer/');const nav=page.getByRole('tablist',{name:'Streamer sections',exact:true});
  await expect(nav.getByRole('tab')).toHaveCount(8);expect(await nav.evaluate(element=>element.clientHeight)).toBeLessThan(100);
  await nav.getByRole('tab',{name:'Dashboard',exact:true}).focus();await page.keyboard.press('End');await expect(nav.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeFocused();await expect(nav.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeInViewport({ratio:1});
  await page.keyboard.press('Home');await expect(nav.getByRole('tab',{name:'Dashboard',exact:true})).toBeFocused();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
