import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const path = prefix + '/facecast-v2/index.html?tab=tracking';

test('V2 tracks lip contact and mouth stretch with the head tilted', async ({ page }) => {
  await page.goto(path);
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const aspect=1.6, width=.19;
      const mouth=(gap, angle=0)=>{
        const landmarks=[];
        const point=(x,y)=>({x:.50+(x*Math.cos(angle)-y*Math.sin(angle))/aspect,y:.52+x*Math.sin(angle)+y*Math.cos(angle)});
        landmarks[78]=point(-width*.5,0);
        landmarks[308]=point(width*.5,0);
        landmarks[13]=point(0,-width*gap*.5);
        landmarks[14]=point(0,width*gap*.5);
        return landmarks;
      };
      const classify=(landmarks, head, values)=>v2MouthSignals(landmarks,aspect,head,key=>values[key] ?? 0);
      const straight={yaw:0,pitch:0};
      const scores={jawOpen:.80,mouthStretchLeft:.74,mouthStretchRight:.70};
      const open=classify(mouth(.35),straight,scores);
      const tilted=classify(mouth(.35,.72),straight,scores);
      const contact={...scores,mouthClose:.85,mouthPressLeft:.84,mouthPressRight:.76};
      const closed=classify(mouth(.01,.72),straight,contact);
      const openWithIncorrectPressure=classify(mouth(.35),straight,contact);
      const turned=classify(mouth(.01),{yaw:.71,pitch:.42},scores);
      return {open,tilted,closed,openWithIncorrectPressure,turned};
    })()
  `)) as Record<string, { jaw: number; mouthWide: number; lipPress: number }>;

  expect(result.open.jaw).toBeGreaterThan(.9);
  expect(result.tilted.jaw).toBeCloseTo(result.open.jaw, 4);
  expect(result.tilted.mouthWide).toBeGreaterThan(.95);
  expect(result.closed.lipPress).toBeGreaterThan(.95);
  expect(result.closed.jaw).toBeLessThan(.17);
  expect(result.openWithIncorrectPressure.lipPress).toBeLessThan(.1);
  expect(result.turned.jaw).toBeGreaterThan(.9);
});

test('V2 microphone response rises smoothly and keeps visible lip contact', async ({ page }) => {
  await page.goto(path);
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const previous=current, threshold=settings.threshold;
      const previousMouth=[jaw,mouthWide,lipPress];
      try {
        settings.threshold=4;
        const samples=[.032,.04,.041,.08,.20].map(level=>v2MicrophoneOpening(level,.04));
        const advance=(camera, level, reset=true)=>{
          const now=performance.now()+1;
          if (reset) jaw=mouthWide=lipPress=0;
          current={analyser:{},nextAudioSample:Infinity,level,faceTime:camera?now:0,measured:camera?{
            head:{roll:0,yaw:0,pitch:0},eyes:[0,0],brows:[0,0],...camera
          }:null};
          updatePose(now,300);
          return {jaw,mouthWide,lipPress,micBounce:livePose().micBounce};
        };
        const audio=advance(null,.20);
        const pressed=advance({jaw:.02,mouthWide:.18,lipPress:.95},.20);
        const assisted=advance({jaw:.48,mouthWide:.84,lipPress:0},.20);
        const resting=advance(null,0,false);
        return {samples,audio,pressed,assisted,resting};
      } finally {
        current=previous;
        settings.threshold=threshold;
        [jaw,mouthWide,lipPress]=previousMouth;
      }
    })()
  `)) as { samples: number[]; audio: { jaw: number; micBounce: number }; pressed: { jaw: number; lipPress: number; micBounce: number };
    assisted: { jaw: number; mouthWide: number; micBounce: number }; resting: { jaw: number; mouthWide: number; lipPress: number; micBounce: number } };

  expect(result.samples.slice(0, 2)).toEqual([0, 0]);
  expect(result.samples[2]).toBeGreaterThan(0);
  expect(result.samples[2]).toBeLessThan(.03);
  expect(result.samples[3]).toBeGreaterThan(.4);
  expect(result.samples[4]).toBeGreaterThan(.88);
  expect(result.audio.jaw).toBeGreaterThan(.88);
  expect(result.audio.micBounce).toBeGreaterThan(.8);
  expect(result.pressed.jaw).toBeLessThan(.04);
  expect(result.pressed.lipPress).toBeGreaterThan(.9);
  expect(result.pressed.micBounce).toBe(0);
  expect(result.assisted.jaw).toBeGreaterThan(.48);
  expect(result.assisted.jaw).toBeLessThan(result.audio.jaw);
  expect(result.assisted.mouthWide).toBeGreaterThan(.8);
  expect(result.assisted.micBounce).toBe(0);
  expect(result.resting).toEqual({ jaw: 0, mouthWide: 0, lipPress: 0, micBounce: 0 });
});
