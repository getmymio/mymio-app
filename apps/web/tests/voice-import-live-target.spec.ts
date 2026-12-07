import {expect,test} from '@playwright/test';
import {mockVoiceImport} from './voice-import-fixture';
import {silentWav} from './heart-fixture';

const pagePath=`${process.env.MYMIO_LIVE_TEST_PREFIX??''}/voices/import/`;
const rangeLabel='Choose a different range (optional)';
const headers={'Access-Control-Allow-Origin':'*'};

test('long vocal take analysis is opt-in in Add voice',async({page})=>{
  const fixture=await mockVoiceImport(page);
  fixture.record.candidates.push({
    ...fixture.record.candidates[0],id:'vocal-long',start:.25,end:20.25,duration:20,parent_end:22,
    classification:'needs_review',vocal_reference:true,selected:false,
    speaker_purity:{version:1,status:'single_speaker',verified_file_sha256:'a'.repeat(64)},
  });
  await page.goto(pagePath);
  await page.getByLabel('YouTube video link').fill(fixture.source.url);
  const longer=page.getByRole('checkbox',{name:'Find a longer take for vocal swaps'});
  await expect(longer).not.toBeChecked();
  await longer.check();
  await expect(page.getByText('Looks for 12–25 seconds',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect.poll(()=>fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body).toMatchObject({
    options:{reference_seconds:20,sentence_seconds:10},
  });
  expect(fixture.record.publication?.candidate_ids).toEqual(['clip-a']);
  await page.getByRole('button',{name:'Review longer vocal take',exact:true}).click();
  const take=page.getByRole('article',{name:'Imported sample vocal-long',exact:true});
  await expect(take).toContainText('Longer vocal take');
  await expect(take.getByRole('checkbox',{name:'Select sample vocal-long',exact:true})).not.toBeChecked();
});

test('a delayed track uses its own start and end for the default, audition and final clip',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.source,{duration:23.4,audio_tracks:[
    {index:0,channels:1,sample_rate:48000,start_time:0,end_time:21.08},
    {index:1,channels:1,sample_rate:48000,start_time:3.2,end_time:18.1},
  ]});
  await page.goto(pagePath);await page.getByLabel('YouTube video link').fill(fixture.source.url);
  await page.getByRole('button',{name:'Check audio tracks and microphones'}).click();
  await expect(page.getByLabel('Selected import target')).toContainText('0:00.00 → 0:21.08');
  await page.getByRole('combobox',{name:'Audio track',exact:true}).selectOption('1');
  await expect(page.getByLabel('Selected import target')).toContainText('0:03.20 → 0:18.10');
  await page.getByRole('region',{name:'Choose a recording',exact:true}).getByText(rangeLabel,{exact:true}).click();
  await page.getByLabel('Import end seconds').fill('20');
  await expect(page.getByRole('button',{name:'Find and create voices',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:/Listen from/})).toBeDisabled();
  await page.getByRole('button',{name:'Whole audio track',exact:true}).click();
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect.poll(()=>fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body).toMatchObject({audio_track:1,start:3.2,end:18.1});
});

test('restores the inspected upload, time range and centre track before submitting on mobile',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.setViewportSize({width:390,height:800});
  Object.assign(fixture.source,{audio_tracks:[
    {index:0,channels:2,sample_rate:48000},
    {index:1,channels:6,sample_rate:48000,title:'Polish dialogue',channels_available:['left','right','center']},
  ]});
  await page.goto(pagePath);
  await page.getByLabel('YouTube video link').fill('https://youtu.be/AliceStream1');
  await page.getByRole('button',{name:'Upload audio or video',exact:true}).click();
  await page.getByLabel('Import audio or video file').setInputFiles({name:'dialogue.wav',mimeType:'audio/wav',buffer:silentWav(1)});
  await page.getByRole('button',{name:'Check audio tracks and microphones'}).click();
  await page.getByRole('combobox',{name:'Audio track',exact:true}).selectOption('1');
  await page.getByRole('combobox',{name:/Microphone channel/}).selectOption('center');
  const chooser=page.getByRole('region',{name:'Choose a recording',exact:true});
  await chooser.getByText(rangeLabel,{exact:true}).click();
  await page.getByLabel('Import start seconds').fill('25');
  await page.getByLabel('Import end seconds').fill('67');
  await expect(page.getByLabel('Selected import target')).toContainText('0:25.00 → 1:07.00');
  // Earlier versions saved the previous URL beside an upload and omitted the source mode.
  await page.evaluate(()=>{
    const key=Object.keys(sessionStorage).find(item=>item.startsWith('mymio:voice-import:v1:'))!;
    const draft=JSON.parse(sessionStorage.getItem(key)!);
    delete draft.mode;draft.url='https://youtu.be/AliceStream1';
    sessionStorage.setItem(key,JSON.stringify(draft));
  });
  await page.reload();
  await expect(page.getByRole('button',{name:'Upload audio or video',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByLabel('YouTube video link')).toHaveCount(0);
  const target=page.getByLabel('Selected import target');
  await expect(target).toContainText('Uploaded recording.wav');
  await expect(target).toContainText('0:25.00 → 1:07.00');
  await expect(target).toContainText('Track 2 · Polish dialogue · Centre dialogue');
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect.poll(()=>fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body).toMatchObject({
    source_id:fixture.source.id,audio_track:1,audio_channel:'center',start:25,end:67,
  });
  expect(fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body).not.toHaveProperty('url');
});

test('choosing another range after automatic publication returns to focused range controls',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto(pagePath);
  await page.getByLabel('YouTube video link').fill(fixture.source.url);
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();
  await page.getByText('Processing history and recovery',{exact:true}).click();
  await page.getByRole('button',{name:'Choose another range',exact:true}).click();
  await expect(page.getByLabel('Import start seconds')).toBeFocused();
  await expect(page.getByLabel('YouTube video link')).toHaveValue(fixture.source.url);
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toHaveCount(0);
  await expect(page.getByRole('list',{name:'Voice import progress'}).locator('[aria-current=step]')).toContainText('Choose a recording');
  expect(fixture.publicationCount).toBe(1);
});

test('allows import while history is delayed and retries just the failed optional list',async({page})=>{
  const fixture=await mockVoiceImport(page);
  let release!:()=>void,requests=0,configReads=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  page.on('request',req=>{if(new URL(req.url()).pathname.endsWith('/voice-import/config'))configReads++;});
  await page.route('**/api/voice-import/imports?view=summary',async route=>{
    requests++;
    if(requests===1){await gate;await route.fulfill({status:503,headers,json:{detail:'unavailable'}});}
    else await route.fulfill({status:200,headers,json:{imports:[]}});
  });
  await page.goto(pagePath,{waitUntil:'domcontentloaded'});
  await page.getByLabel('YouTube video link').fill(fixture.source.url);
  await expect(page.getByRole('button',{name:'Find and create voices',exact:true})).toBeEnabled();
  await expect.poll(()=>requests).toBe(1);release();
  const retry=page.getByRole('button',{name:'Retry saved imports'});
  await expect(retry).toBeVisible();const prior=configReads;
  await retry.click();await expect(retry).toHaveCount(0);
  await expect.poll(()=>requests).toBe(2);expect(configReads).toBe(prior);
  expect(fixture.prepareCount).toBe(0);
});

test('an inspected timestamped link starts at the matching point in the video',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.source,{suggested_start:123});
  await page.goto(pagePath);await page.getByLabel('YouTube video link').fill(fixture.source.url+'&t=2m3s');
  await expect(page.getByLabel('Selected import target')).toContainText('Up to 90 seconds from 2:03.00');
  await page.getByRole('button',{name:'Check audio tracks and microphones'}).click();
  await expect(page.getByLabel('Selected import target')).toContainText('2:03.00 → 3:33.00');
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect.poll(()=>fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body).toMatchObject({source_id:fixture.source.id,start:123,end:213});
});

test('shows the full export contents and uncompressed WAV estimate beside the support ZIP',async({page})=>{
  const fixture=await mockVoiceImport(page);
  fixture.record.export_estimate={wav_files:11,wav_bytes:2621440};
  await page.goto(pagePath);await page.getByLabel('YouTube video link').fill(fixture.source.url);
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await page.getByText(/View all results and unused speech/).click();
  await expect(page.getByRole('link',{name:'Export audio, transcripts and results'})).toHaveAttribute('href',/\/export$/);
  await expect(page.getByText('11 WAV files · about 2.5 MiB of audio before ZIP compression.')).toBeVisible();
  await expect(page.getByRole('link',{name:'Download diagnostic report',exact:true})).toHaveAttribute('href',/\/diagnostics$/);
  await expect(page.getByText('Diagnostics exclude recordings and transcript text.')).toBeVisible();
});
