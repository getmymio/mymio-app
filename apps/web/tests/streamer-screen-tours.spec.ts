import {expect, test, type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX ?? '';

async function checkTour(page:Page, destination:string) {
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const tour=page.getByRole('dialog').filter({has:page.locator('[data-tour="streamer-'+destination+'"]')});
  const stage=tour.locator('.streamer-story-stage');
  await expect(stage).toBeVisible();
  await expect(stage).toHaveAttribute('lang','en');
  await expect(stage).toHaveAttribute('data-beat','0');
  await expect(tour.getByRole('button',{name:'Pause',exact:true})).toBeVisible();
  await tour.getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(tour).toBeHidden();
}

test('a first streamer gets private rehearsal directions and can keep the default voice setup simple',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:1440,height:900});
  await page.route(HEART+'/api/live/queue?view=summary',route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},json:{settings:{paused:false},active:null,
      counts:{held:0,queued:0,reviewing:0,delivered:0,failed:0,rejected:0,delivering:0}},
  }));
  await page.goto(app+'/streamer/');
  await expect(page.getByRole('link',{name:'Try a private donation'})).toBeVisible();
  await checkTour(page,'first-alert');
  await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
  await checkTour(page,'voice-rules');
  expect(heart.requests).toEqual([]);
});

test('Streamer walkthroughs follow the active task and keep pending alerts and drafts intact',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(app+'/streamer/');
  await expect(page.getByRole('heading',{name:'2 alerts need your approval'})).toBeVisible();
  await checkTour(page,'dashboard-held');
  await page.getByRole('button',{name:'New goal',exact:true}).click();
  await page.getByRole('textbox',{name:'Goal name',exact:true}).fill('New microphone');
  await checkTour(page,'goal');
  await expect(page.getByRole('textbox',{name:'Goal name',exact:true})).toHaveValue('New microphone');
  await page.getByRole('button',{name:'Close goal editor'}).click();
  await page.getByRole('button',{name:'Set up test alert',exact:true}).click();
  await checkTour(page,'obs-test');

  await page.getByRole('tab',{name:'Review queue',exact:true}).click();
  const queueView=page.getByRole('combobox',{name:'Queue view'});
  await expect(queueView).toHaveValue('review');
  await checkTour(page,'queue');
  await queueView.selectOption('audio');
  await checkTour(page,'voice-errors');
  const remaining=heart.items.filter(item=>item.status==='held');
  expect(remaining).toHaveLength(2);
  expect(heart.requests).toEqual([]);
  expect(heart.donations).toEqual([]);
});

test('all Streamer setup tabs show their own guide and respect the selected provider and section',async({page})=>{
  await mockLiveExtras(page);
  await page.goto(app+'/connections/');
  const providers=page.getByRole('navigation',{name:'Choose a streaming provider'});
  await providers.getByRole('link',{name:/Streamlabs/}).click();
  await checkTour(page,'connect-labs');
  await providers.getByRole('link',{name:/StreamElements/}).click();
  await checkTour(page,'connect-elements');

  for (const [tab,destination] of [
    ['Voice Rules','amount-rules'],
    ['Chat persona','persona'],
    ['Donation analysis','analysis'],
    ['Moderation','moderation'],
    ['Overlay & OBS','overlay'],
  ]) {
    await page.getByRole('tab',{name:tab,exact:true}).click();
    await checkTour(page,destination);
  }
  await page.getByRole('navigation',{name:'Overlay setup steps'}).getByRole('link',{name:'Add to OBS'}).click();
  await checkTour(page,'obs-source');
});

test('the on-air alert and goal sources stay free of operator walkthroughs',async({page})=>{
  await mockHeart(page);
  for (const query of ['','?widget=goal&id=sample','?widget=total&currency=GBP','?widget=recent']) {
    await page.goto(app+'/overlay/'+query);
    await expect(page.locator(query ? '.goal-overlay-canvas' : '.obs-overlay')).toBeAttached();
    await expect(page.getByRole('button',{name:'Show me how',exact:true})).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('the overlay walkthrough plays a draft change in order and leaves the real alert alone',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.setViewportSize({width:1440,height:900});
  await page.clock.install({time:new Date('2026-01-01T10:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T10:00:02Z'));
  await page.goto(app+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const player=page.getByRole('dialog').filter({has:page.locator('[data-tour="streamer-overlay"]')});
  const stage=player.locator('.streamer-story-stage');
  const art=stage.locator('[data-panel="preview"] [data-template]');
  const writes:string[]=[];
  page.on('request',request=>{
    if(new URL(request.url()).pathname.startsWith('/api/')&&['POST','PUT','PATCH','DELETE'].includes(request.method())){
      writes.push(request.method()+' '+new URL(request.url()).pathname);
    }
  });
  await expect(stage).toHaveAttribute('data-scene','choose-a-design');
  await expect(stage).toHaveAttribute('data-beat','0');
  await expect(art).toHaveAttribute('data-template','clear-caption');
  await player.getByLabel('Walkthrough speed').selectOption('2');
  await page.clock.runFor(1650);
  await expect(stage).toHaveAttribute('data-beat','1');
  await expect(art).toHaveAttribute('data-template','shiba-mail');
  await expect(art.locator('svg.avatar-shiba')).toBeVisible();
  await player.getByRole('button',{name:'Pause',exact:true}).click();
  await page.clock.runFor(4000);
  await expect(stage).toHaveAttribute('data-beat','1');
  await player.getByRole('button',{name:'Play',exact:true}).click();
  await page.clock.runFor(1500);
  await expect(stage).toHaveAttribute('data-beat','2');
  await expect(stage.locator('[data-panel="preview"]')).toContainText('Unsaved draft');
  await page.clock.runFor(1500);
  await expect(stage).toHaveAttribute('data-scene','reorder-the-card');
  await expect(stage).toHaveAttribute('data-beat','0');
  await page.clock.runFor(1500);
  await expect(stage.locator('[data-panel="order"] .story-row strong')).toHaveText(['Supporter and amount','Amount badge','Spoken message']);
  await player.getByRole('button',{name:'Previous step'}).click();
  await expect(art).toHaveAttribute('data-template','clear-caption');
  await player.getByRole('button',{name:'Close walkthrough'}).click();
  await expect(page.getByLabel('Show in preview')).toHaveValue('live');
  expect(writes).toEqual([]);
  expect(heart.requests).toEqual([]);
  expect(heart.donations).toEqual([]);
});

test('the review diagram holds the example at the gate, then routes a rejected alert away from OBS',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.clock.install({time:new Date('2026-01-01T12:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
  await page.goto(app+'/streamer/?tab=queue');
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const guide=page.locator('dialog[open]').filter({has:page.locator('[data-tour="streamer-queue"]')});
  const diagram=guide.locator('[data-live-illustration="delivery"]');
  await expect(diagram).toHaveAttribute('data-delivery-state','held');
  await expect(diagram).toContainText('No alert on screen');
  const packet=diagram.locator('.lp-packet');
  const position=()=>packet.evaluate(el=>getComputedStyle(el).transform);
  const before=await position();
  await page.clock.runFor(700);
  expect(await position()).not.toBe(before);
  await page.clock.runFor(6400);
  await expect(diagram).toHaveAttribute('data-delivery-state','queued');
  await expect(diagram).toContainText('No alert on screen');
  await page.clock.runFor(4050);
  await expect(diagram).toHaveAttribute('data-delivery-state','rejected');
  await expect(diagram).toContainText('Kept off stream');
  expect(heart.items.filter(item=>item.status==='held')).toHaveLength(2);
  expect(heart.requests).toEqual([]);
});

test('the sound demonstration lowers the background while the example voice plays and follows pause',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.clock.install({time:new Date('2026-01-01T12:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
  await page.goto(app+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Sound mix',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'Overlay sound mix',exact:true});
  await editor.getByRole('button',{name:'Show me how',exact:true}).click();
  const guide=page.locator('dialog[open]').filter({has:page.locator('[data-tour="streamer-overlay-sound"]')});
  const stage=guide.locator('[data-audio-illustration="mix-timeline"]');
  const meter=(track:string)=>stage.locator(`[data-channel="${track}"] .story-mix-meter i`).evaluate(el=>new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
  await expect(stage).toHaveAttribute('data-mix','intro');
  await page.clock.runFor(6200);
  await expect(stage).toHaveAttribute('data-mix','mixed');
  const backgroundBefore=await meter('bed');
  expect(backgroundBefore).toBeCloseTo(.18,2);
  expect(await meter('voice')).toBeCloseTo(0,2);
  await page.clock.runFor(1400);
  expect(await meter('bed')).toBeLessThan(backgroundBefore/2);
  expect(await meter('voice')).toBeGreaterThan(.60);
  await guide.getByRole('button',{name:'Pause',exact:true}).click();
  const cursor=stage.locator('.story-mix-cursor');
  const before=await cursor.evaluate(el=>getComputedStyle(el).left);
  await page.clock.runFor(2000);
  expect(await cursor.evaluate(el=>getComputedStyle(el).left)).toBe(before);
  await guide.getByRole('button',{name:'Play',exact:true}).click();
  await page.clock.runFor(1650);
  expect(await meter('voice')).toBeCloseTo(0,2);
  expect(await meter('bed')).toBeCloseTo(backgroundBefore,2);
  expect(heart.donations).toEqual([]);
  expect(heart.requests).toEqual([]);
});

test.describe('English directions in a non-English browser',()=>{
  test.use({locale:'pl-PL',reducedMotion:'reduce'});

  test('the sound guide finishes silently with three independent levels and can replay',async({page})=>{
    const heart=await mockLiveExtras(page);
    await page.clock.install({time:new Date('2026-01-01T12:00:00Z')});
    await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
    await page.goto(app+'/streamer/?tab=overlay');
    await page.getByRole('button',{name:'Sound mix',exact:true}).click();
    const editor=page.getByRole('dialog',{name:'Overlay sound mix',exact:true});
    await editor.getByRole('button',{name:'Show me how',exact:true}).click();
    const guide=page.getByRole('dialog').filter({has:page.locator('[data-tour="streamer-overlay-sound"]')});
    const stage=guide.locator('.streamer-story-stage');
    await expect(stage).toHaveAttribute('lang','en');
    await expect(stage).toHaveAttribute('data-scene','balance-the-sound');
    await expect(stage.locator('[data-kind="wave"] h4')).toHaveText(['Intro sound','Cloned voice','Background track']);
    await expect(stage.locator('[data-panel="intro"]')).toContainText('chime.wav');
    const played=await page.evaluateHandle(()=>{
      const events:string[]=[];
      document.addEventListener('play',event=>{
        if(event.target instanceof HTMLMediaElement)events.push(event.target.currentSrc);
      },true);
      return events;
    });
    await guide.getByLabel('Walkthrough speed').selectOption('2');
    await page.clock.runFor(3200);
    await expect(stage).toHaveAttribute('data-beat','2');
    await expect(stage.locator('[data-panel="bed"]')).toContainText('Quieter during speech');
    await expect(stage.locator('[data-panel="voice"]')).toContainText('Thank you for the stream!');
    await page.clock.runFor(2000);
    await expect(stage).toHaveAttribute('data-beat','3');
    await expect(stage.locator('[data-panel="bed"]')).toContainText('Alert ended');
    await page.clock.runFor(8500);
    await expect(guide.getByText('Walkthrough complete',{exact:true})).toBeVisible();
    await guide.getByRole('button',{name:'Replay',exact:true}).click();
    await expect(stage).toHaveAttribute('data-scene','balance-the-sound');
    await expect(stage).toHaveAttribute('data-beat','0');
    await guide.getByRole('button',{name:'Close walkthrough'}).click();
    await expect(editor).toBeVisible();
    expect(await played.jsonValue()).toEqual([]);
    await played.dispose();
    expect(heart.requests).toEqual([]);
    expect(heart.donations).toEqual([]);
  });
});
