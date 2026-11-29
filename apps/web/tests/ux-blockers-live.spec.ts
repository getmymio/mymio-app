import {test,expect} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';
import {openPersona} from './chat-dialog-helpers';
import {HEART} from './heart-fixture';

const invalidTiming=[
  {name:'Visible duration (seconds)',input:'',replacement:'3.5',reason:'Enter a visible duration from 2 to 120 seconds.'},
  {name:'Gap between alerts (seconds)',input:'',replacement:'0',reason:'Enter a gap from 0 to 60 seconds. Use 0 for no gap.'},
  {name:'Maximum pending alerts',input:'0',replacement:'25',reason:'Enter a whole number from 1 to 200 for maximum pending alerts.'},
];
for(const entry of invalidTiming){
  test(`explains and repairs a hidden ${entry.name} draft beside the queue save`,async({page})=>{
    const heart=await mockLiveExtras(page);await page.setViewportSize({width:390,height:900});
    await page.goto('/streamer/?tab=queue');
    const timing=page.getByRole('region',{name:'Queue timing and review',exact:true});
    const queueSettings=page.getByRole('button',{name:/^Queue settings/});
    const close=page.getByRole('button',{name:'Close queue settings',exact:true});
    await queueSettings.click();
    await timing.getByRole('spinbutton',{name:entry.name,exact:true}).fill(entry.input);
    await timing.getByRole('combobox',{name:'Review mode',exact:true}).selectOption('off');
    await close.click();
    const view=page.getByRole('group',{name:'Interface view',exact:true});
    await view.getByRole('button',{name:'Simple',exact:true}).click();
    await queueSettings.click();
    const guidance=timing.locator('#queue-settings-validation'),save=timing.getByRole('button',{name:'Save queue settings',exact:true});
    await expect(guidance).toContainText(entry.reason);await expect(save).toBeDisabled();
    await expect(save).toHaveAttribute('aria-describedby','queue-settings-validation');
    await timing.locator('form').evaluate(form=>form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
    expect(heart.requests.filter(request=>request.path==='/api/live/queue/settings')).toEqual([]);
    await timing.getByRole('button',{name:'Fix timing in Advanced',exact:true}).click();
    const field=timing.getByRole('spinbutton',{name:entry.name,exact:true});
    await expect(field).toBeFocused();await expect(field).toHaveValue(entry.input);await expect(field).toHaveAttribute('aria-invalid','true');
    await expect(timing.getByRole('combobox',{name:'Review mode',exact:true})).toHaveValue('off');
    await field.fill(entry.replacement);await expect(save).toBeEnabled();
    await expect(guidance).toHaveCount(0);
    await save.click();await expect(timing.getByText('Queue settings saved',{exact:true})).toBeVisible();
    expect(heart.settings.review_mode).toBe('off');
    expect(heart.requests.filter(request=>request.path==='/api/live/queue/settings')).toHaveLength(1);
  });
}

for(const width of [1440,390]){
  test(`completed persona answers explain the missing name and focus its repair at ${width}px`,async({page})=>{
    const heart=await mockLiveExtras(page);await page.setViewportSize({width,height:900});
    await page.goto('/streamer/?tab=chat');const setup=await openPersona(page);
    await expect(setup.getByRole('button',{name:'Next questions',exact:true})).toBeEnabled();
    await expect(setup.locator('#persona-step-help')).toContainText('continue with blank questions');
    for(let step=0;step<5;step++){
      for(let index=1;index<=4;index++)await setup.getByRole('textbox',{name:`Persona question ${step*4+index}`,exact:true}).fill(`Keep response ${step*4+index} concise.`);
      if(step<4)await setup.getByRole('button',{name:'Next questions',exact:true}).click();
    }
    const save=setup.getByRole('button',{name:'Save AI persona',exact:true});
    await expect(save).toBeDisabled();await expect(save).toHaveAttribute('aria-describedby','persona-save-help');
    await expect(setup.locator('#persona-save-help')).toContainText('Add a persona name before saving.');
    await expect(setup.locator('#persona-save-help')).toContainText('Your answers are kept');
    await setup.getByRole('button',{name:'Add persona name',exact:true}).click();
    const name=setup.getByRole('textbox',{name:'Persona name',exact:true});await expect(name).toBeFocused();await expect(name).toBeInViewport();
    await name.fill('Clear test host');await expect(save).toBeEnabled();
    await save.click();await expect.poll(()=>heart.personas.length).toBe(1);
    expect(heart.personas[0].name).toBe('Clear test host');expect(Object.keys(heart.personas[0].answers)).toHaveLength(20);
    expect(heart.personas[0].answers.q1).toBe('Keep response 1 concise.');expect(heart.personas[0].answers.q20).toBe('Keep response 20 concise.');
    expect(heart.requests.some(request=>request.path==='/api/chat/reply'||request.path.startsWith('/api/donations'))).toBe(false);
  });
}

test('persona total-length blocker states the exact repair and keeps all twenty answers',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('A compact persona');
  for(let step=0;step<5;step++){
    for(let index=1;index<=4;index++)await setup.getByRole('textbox',{name:`Persona question ${step*4+index}`,exact:true}).fill('a'.repeat(301));
    if(step<4)await setup.getByRole('button',{name:'Next questions',exact:true}).click();
  }
  const save=setup.getByRole('button',{name:'Save AI persona',exact:true});await expect(save).toBeDisabled();
  await expect(setup.locator('#persona-save-help')).toContainText('by 20 characters');
  await setup.getByRole('button',{name:'Previous questions',exact:true}).click();
  await setup.getByRole('textbox',{name:'Persona question 13',exact:true}).fill('a'.repeat(281));
  await setup.getByRole('button',{name:'Next questions',exact:true}).click();
  await expect(save).toBeEnabled();await expect(setup.getByRole('textbox',{name:'Persona question 20',exact:true})).toHaveValue('a'.repeat(301));
  expect(heart.personas).toHaveLength(0);expect(heart.requests).toEqual([]);
});

test('a submitted dashboard test explains held or paused playback and opens its queue',async({page})=>{
  const heart=await mockLiveExtras(page);heart.settings.paused=true;
  await page.setViewportSize({width:390,height:900});await page.goto('/streamer/');
  const testPanel=page.locator('.sd-sandbox');await testPanel.locator(':scope>summary').click();
  await expect(testPanel).toContainText('These tests enter your live queue and can appear in OBS.');
  await testPanel.getByRole('textbox',{name:'From',exact:true}).fill('Draft viewer');
  await testPanel.getByRole('spinbutton',{name:'Test donation amount',exact:true}).fill('7.50');
  await testPanel.getByRole('combobox',{name:'Test donation currency',exact:true}).selectOption('PLN');
  await expect(testPanel.getByRole('combobox',{name:'Test voice profile',exact:true})).toBeHidden();
  await testPanel.getByText('Voice and viewer tier',{exact:true}).click();
  await testPanel.getByRole('combobox',{name:'Test voice profile',exact:true}).selectOption('voice-live');
  await testPanel.getByRole('textbox',{name:'Donation message',exact:true}).fill('Check this held Polish test message.');
  await testPanel.getByRole('button',{name:'Trigger test alert',exact:true}).click();
  const feedback=testPanel.locator('#streamer-test-feedback');
  await expect(feedback).toContainText('Last test submitted');await expect(feedback).toContainText('held message, paused delivery or speech preparation');
  await expect(feedback).toContainText('Check this held Polish test message.');
  await testPanel.getByRole('textbox',{name:'Donation message',exact:true}).fill('A separate, unfinished test draft.');
  await expect(feedback).toContainText('Check this held Polish test message.');
  expect(heart.donations).toHaveLength(1);expect(heart.donations[0]).toMatchObject({text:'Check this held Polish test message.',is_test:true});
  await feedback.getByRole('button',{name:'Open review queue',exact:true}).click();
  await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toContainText('Upcoming alerts are paused');
  await expect(page.getByRole('article',{name:'Alert from First viewer',exact:true})).toBeVisible();
  expect(heart.requests.some(request=>request.path.endsWith('/approve'))).toBe(false);
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();await testPanel.locator(':scope>summary').click();
  await expect(testPanel.getByRole('textbox',{name:'Donation message',exact:true})).toHaveValue('A separate, unfinished test draft.');
  await expect(testPanel.getByRole('textbox',{name:'From',exact:true})).toHaveValue('Draft viewer');
  await expect(testPanel.getByRole('spinbutton',{name:'Test donation amount',exact:true})).toHaveValue('7.50');
  await expect(testPanel.getByRole('combobox',{name:'Test donation currency',exact:true})).toHaveValue('PLN');
  await expect(testPanel.getByRole('combobox',{name:'Test voice profile',exact:true})).toHaveValue('voice-live');
  await expect(testPanel.locator('#streamer-test-feedback')).toContainText('Check this held Polish test message.');
  expect(heart.donations).toHaveLength(1);
});

test('an unconfirmed dashboard test keeps its message and points to the queue before retrying',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.route(`${HEART}/api/donations`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'}});return;}
    await route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'The test submission response was interrupted.'}});
  });
  await page.goto('/streamer/');const testPanel=page.locator('.sd-sandbox');await testPanel.locator(':scope>summary').click();
  await testPanel.getByRole('textbox',{name:'Donation message',exact:true}).fill('Keep this test draft.');
  await testPanel.getByRole('button',{name:'Trigger test alert',exact:true}).click();
  await expect(testPanel.locator('#streamer-test-feedback')).toHaveAttribute('role','alert');
  await expect(testPanel.locator('#streamer-test-feedback')).toContainText('Check the review queue before retrying');
  await expect(testPanel.getByRole('textbox',{name:'Donation message',exact:true})).toHaveValue('Keep this test draft.');
  await expect(testPanel.getByRole('button',{name:'Trigger test alert',exact:true})).toBeEnabled();
  expect(heart.requests.some(request=>request.path.endsWith('/approve'))).toBe(false);
  await testPanel.locator('#streamer-test-feedback').getByRole('button',{name:'Open review queue',exact:true}).click();
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();await testPanel.locator(':scope>summary').click();
  await expect(testPanel.getByRole('textbox',{name:'Donation message',exact:true})).toHaveValue('Keep this test draft.');
  await expect(testPanel.locator('#streamer-test-feedback')).toContainText('Check the review queue before retrying');
});

test('a filtered dashboard test keeps the draft and gives a clear correction',async({page})=>{
  await mockLiveExtras(page);
  await page.route(`${HEART}/api/donations`,async route=>{
    if(route.request().method()!=='POST'){await route.fallback();return;}
    await route.fulfill({status:400,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'This message was blocked by your banned words.'}});
  });
  await page.goto('/streamer/?tab=dashboard&setup=test');
  const panel=page.locator('.sd-sandbox'),input=panel.getByRole('textbox',{name:'Donation message'});
  await input.fill('A filtered message.');
  await panel.getByRole('button',{name:'Trigger test alert'}).click();
  const feedback=panel.getByRole('alert');
  await expect(feedback).toContainText('This message was blocked by your banned words.');
  await expect(feedback).toContainText('Edit this test and send it again.');
  await expect(feedback.getByRole('button',{name:'Open review queue'})).toBeHidden();
  await expect(input).toHaveValue('A filtered message.');
});

test('a pending test stays locked across queue navigation and times out with safe recovery',async({page})=>{
  const heart=await mockLiveExtras(page);await page.clock.install();
  let release!:()=>void,submitted=0;const pending=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/donations`,async route=>{
    if(route.request().method()==='GET'){await route.fallback();return;}
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'}});return;}
    submitted++;await pending;try{await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{id:'late-test',user:'Milo',text:'A pending test.',amount:10,profile_id:null,created_at:'2026-11-10T00:00:00Z'}});}catch{}
  });
  try{
    await page.goto('/streamer/');const panel=page.locator('.sd-sandbox');await panel.locator(':scope>summary').click();
    await panel.getByRole('textbox',{name:'Donation message',exact:true}).fill('A pending test.');
    await panel.getByRole('button',{name:'Trigger test alert',exact:true}).click();await expect.poll(()=>submitted).toBe(1);
    await page.getByRole('tab',{name:'Review queue',exact:true}).click();await page.getByRole('tab',{name:'Dashboard',exact:true}).click();await panel.locator(':scope>summary').click();
    await expect(panel.getByRole('button',{name:'Trigger test alert',exact:true})).toBeDisabled();
    await page.clock.fastForward(45001);
    await expect(panel.getByRole('button',{name:'Trigger test alert',exact:true})).toBeEnabled();
    await expect(panel.locator('#streamer-test-feedback')).toContainText('within 45 seconds');
    await expect(panel.locator('#streamer-test-feedback')).toContainText('Check the review queue before retrying');
    await expect(panel.getByRole('textbox',{name:'Donation message',exact:true})).toHaveValue('A pending test.');
    expect(submitted).toBe(1);expect(heart.requests.some(request=>request.path.endsWith('/approve'))).toBe(false);
  }finally{release();}
});
