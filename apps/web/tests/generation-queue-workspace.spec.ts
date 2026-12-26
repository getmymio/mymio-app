import {expect,test} from '@playwright/test';
import {HEART} from './heart-fixture';
import {emitOperation,mockObservability,sourceState} from './observability-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX;

test('the Live workspace opens the generation queue on demand and shows speech engine progress',async({page})=>{
  test.skip(!livePrefix,'The queue is present in the packaged Live workspace.');
  const heart=await mockObservability(page);
  const counts={queued:1,held:2,reviewing:0,delivering:0,delivered:0,rejected:0,failed:0};
  const reads:string[]=[];
  const settings={paused:true,generation_paused:false,generate_while_paused:true,review_mode:'manual',display_seconds:8,cooldown_seconds:2,max_pending:100};
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/live/queue',async route=>{
    const view=new URL(route.request().url()).searchParams.get('view')??'full';
    reads.push(view);
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{settings,counts,active:null,items:[],classifier:null,
      generation:{active_id:null,ready_ids:[],waiting_ids:[],waiting_count:1}}});
  });

  await page.goto(livePrefix+'/voices/');
  const open=page.getByRole('button',{name:'Open generation queue',exact:true});
  const dialog=page.locator('#live-queue-side-panel');
  await expect(open).toHaveAccessibleDescription('3 alerts need attention');
  await expect(open).toHaveText('3');
  expect(reads).toEqual(['summary']);
  expect(await sourceState(page)).toEqual([]);
  await open.click();
  await expect(dialog).toBeVisible();
  await expect(page.getByRole('button',{name:'Close generation queue',exact:true})).toHaveAttribute('aria-expanded','true');
  await expect.poll(()=>reads.includes('operator')).toBe(true);
  const activeSources=async()=>(await sourceState(page)).filter(value=>value.opened&&!value.closed);
  await expect.poll(async()=>(await activeSources()).map(value=>new URL(value.url).searchParams.get('mode'))).toEqual(['operations']);

  await emitOperation(page,{id:'sandbox-qa',kind:'speech',label:'Private Sandbox preview',status:'running',stage:'Generating speech',
    progress:25,elapsed_seconds:6,progress_basis:'steps',details:{scope:'stage',chunk_index:2,chunk_total:4}});
  const engine=dialog.getByRole('region',{name:'Speech engine activity'});
  await expect(engine).toContainText('Private Sandbox preview');
  await expect(engine).toContainText('Chunk 2 of 4 · 25% of chunk');

  await page.locator('.sidebar').getByRole('link',{name:'Speech sandbox',exact:true}).click();
  await expect(page.locator('main')).toHaveAttribute('data-view','sandbox');
  await expect(dialog).toBeVisible();
  await page.getByRole('button',{name:'Close generation queue',exact:true}).click();
  await expect(dialog).toBeHidden();
  await expect(open).toHaveAttribute('aria-expanded','false');
  await expect.poll(async()=>(await activeSources()).length).toBe(0);
  expect(heart.requests).toEqual([]);
});
