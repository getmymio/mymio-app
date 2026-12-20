import {expect, test, type Page} from '@playwright/test';
import {HEART, mockHeart, silentWav} from './heart-fixture';

const root = '/api/greenroom';
const route = (process.env.MYMIO_LIVE_TEST_PREFIX ?? '') + '/sandbox/';
const headers = {
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Headers':'Content-Type, X-Mymio-Greenroom',
  'Access-Control-Allow-Methods':'GET, POST, OPTIONS',
};

async function mockRehearsal(page: Page, startingOnAir = false) {
  const heart = await mockHeart(page, {interfaceMode:'simple'});
  const recording = {
    id:'local-practice',
    status:'recording',
    duration_seconds:60,
    remaining_seconds:54,
    message:'OBS is recording privately.',
  };
  const ready = {
    ...recording,
    status:'ready',
    remaining_seconds:0,
    message:'Recording ready.',
    filename:'private-rehearsal.mkv',
    playback_url:`${root}/take/track-1`,
    download_url:`${root}/take/download`,
    tracks:[
      {index:0, label:'Recording track 1', peak_dbfs:-20, playback_url:`${root}/take/track-1`},
      {index:1, label:'Recording track 2', peak_dbfs:-80, playback_url:`${root}/take/track-2`},
    ],
  };
  const calls: {path:string; body:unknown; header:string | undefined}[] = [];
  const state = {
    connected:true,
    message:'Connected to local OBS.',
    broadcasting:startingOnAir,
    recording:false,
    scene:'Gameplay',
    rehearsal:null as null | typeof recording | typeof ready,
  };
  await page.route(`${HEART}${root}/**`, async request => {
    const path = new URL(request.request().url()).pathname;
    const method = request.request().method();
    if (method === 'OPTIONS') return request.fulfill({status:204, headers});
    if (path === `${root}/source`) return request.fulfill({json:{connected:true}, headers});
    if (method === 'POST') {
      calls.push({path, body:request.request().postDataJSON(), header:request.request().headers()['x-mymio-greenroom']});
      if (path === `${root}/cues`) return request.fulfill({json:{sent:true}, headers});
      const starting = path === `${root}/rehearsals`;
      state.recording = starting;
      state.rehearsal = starting ? recording : ready;
      return request.fulfill({json:state, headers});
    }
    if (path === `${root}/checks`) {
      return request.fulfill({headers, json:{
        ...state,
        checks:[{id:'mic', label:'Audio inputs', state:'warning', detail:'USB microphone is muted.'}],
        inputs:[{name:'USB microphone', muted:true, tracks:[1, 2], monitor:'off', active:true}],
        stats:{local_latency_ms:4, fps:60, render_skipped_frames:0, encoding_skipped_frames:0},
      }});
    }
    if (path.startsWith(`${root}/take/`)) {
      const body = silentWav(5);
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.request().headers().range ?? '');
      const from = range ? Number(range[1]) : 0;
      const through = range?.[2] ? Math.min(body.length - 1, Number(range[2])) : body.length - 1;
      return request.fulfill({
        status:range ? 206 : 200,
        headers:{...headers, 'Accept-Ranges':'bytes', ...(range ? {'Content-Range':`bytes ${from}-${through}/${body.length}`} : {})},
        contentType:'audio/wav',
        body:body.subarray(from, through + 1),
      });
    }
    return request.fulfill({json:state, headers});
  });
  return {calls, heart, state};
}

test('Greenroom checks OBS, recovers an active rehearsal and reviews its audio tracks', async ({page}) => {
  const {calls, heart} = await mockRehearsal(page);
  await page.goto(route);
  await expect(page.getByRole('heading', {name:'Greenroom', exact:true})).toBeVisible();
  await expect(page.getByRole('tab', {name:'Rehearsal', exact:true})).toHaveAttribute('aria-selected', 'true');
  const setup = page.getByRole('region', {name:'Check OBS', exact:true});
  await expect(setup.getByRole('status')).toContainText('OBS is connected');
  await setup.getByRole('button', {name:'Run OBS checks'}).click();
  await expect(setup.getByRole('list', {name:'OBS checks'})).toContainText('USB microphone is muted.');
  await setup.getByText('OBS audio inputs and tracks', {exact:true}).click();
  await expect(setup.getByRole('row', {name:/USB microphone Muted 1, 2 Off/})).toBeVisible();
  await setup.getByText('Connection and stream delivery', {exact:true}).click();
  await expect(setup.getByText(/OBS is off air/)).toBeVisible();

  const sample = page.getByRole('button', {name:'Sample donation', exact:true});
  await expect(sample).toHaveCount(0);
  await page.getByLabel('Rehearsal length').selectOption('60');
  await page.getByRole('button', {name:'Start private recording'}).click();
  await expect(page.getByRole('progressbar', {name:'Rehearsal elapsed time'})).toHaveAttribute('max', '60');
  await page.reload();
  await expect(page.getByText('54 sec left')).toBeVisible();
  await page.getByLabel('Test amount').fill('12.5');
  await page.getByLabel('Currency').selectOption('PLN');
  await sample.click();
  await expect(page.getByText('Sample donation sent to the rehearsal source.')).toBeVisible();
  await page.getByRole('button', {name:'Sample chat', exact:true}).click();
  await expect(page.getByText('Sample chat message sent to the rehearsal source.')).toBeVisible();
  await page.getByRole('button', {name:'Test tone', exact:true}).click();
  await expect(page.getByText('Audio test tone sent to the rehearsal source.')).toBeVisible();
  await page.getByRole('button', {name:'Finish recording'}).click();
  const review = page.getByRole('region', {name:'Review the recording'});
  await expect(review.getByRole('heading')).toBeFocused();
  const player = review.locator('video');
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
  await player.evaluate((video: HTMLVideoElement) => {video.currentTime = 2;});
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(2);
  await review.getByLabel('Listen to audio track').selectOption('1');
  await expect(player).toHaveAttribute('src', /track-2$/);
  await expect.poll(() => player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(2);
  await expect(review.getByText(/Recording track 2 is silent or very quiet/)).toBeVisible();
  await expect(review.getByRole('link', {name:'Download recording'})).toHaveAttribute('href', /take\/download$/);
  expect(calls).toEqual([
    {path:`${root}/rehearsals`, body:{duration_seconds:60}, header:'1'},
    {path:`${root}/cues`, body:{kind:'donation', amount:12.5, currency:'PLN'}, header:'1'},
    {path:`${root}/cues`, body:{kind:'chat'}, header:'1'},
    {path:`${root}/cues`, body:{kind:'sound'}, header:'1'},
    {path:`${root}/rehearsals/local-practice/stop`, body:null, header:'1'},
  ]);
  expect(heart.requests.filter(request => request.path.startsWith('/api/live/'))).toEqual([]);
});

test('Greenroom offers read-only checks while OBS is on air', async ({page}) => {
  const {calls} = await mockRehearsal(page, true);
  await page.goto(route + '?tab=rehearsal');
  await expect(page.getByText('OBS is broadcasting', {exact:true})).toBeVisible();
  await expect(page.getByRole('button', {name:'Start private recording'})).toBeDisabled();
  await page.getByRole('button', {name:'Run OBS checks'}).click();
  await expect(page.getByRole('list', {name:'OBS checks'})).toBeVisible();
  expect(calls).toEqual([]);
});

test('the private OBS source renders a cue and clears without opening the live event feed', async ({page}) => {
  await mockHeart(page);
  let source: import('@playwright/test').WebSocketRoute | undefined;
  const socketPaths: string[] = [];
  await page.routeWebSocket(url=>url.port==='8765',socket=>{
    const path = new URL(socket.url()).pathname;
    socketPaths.push(path);
    if(path==='/ws/greenroom-source')source=socket;
  });
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX ?? '')+'/overlay/?widget=greenroom');
  await expect.poll(()=>Boolean(source)).toBe(true);
  expect([...new Set(socketPaths)]).toEqual(['/ws/greenroom-source']);
  source!.send(JSON.stringify({kind:'chat',id:'example',duration:5,donation:null}));
  await expect(page.getByText('The chat overlay is showing up.')).toBeVisible();
  source!.send(JSON.stringify({kind:'clear'}));
  await expect(page.getByText('The chat overlay is showing up.')).toHaveCount(0);
});
