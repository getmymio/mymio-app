import {expect,test} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {newVideoDraft} from '../src/lib/studio-video';
import {compileParagraphs,findRetakes,keepWordList,paragraphs,reorderParagraphs,scopeSpeech} from '../src/lib/studio-speech-plan';
import {removedTime,rippleTranscriptCuts,speechPreviewRanges,transcriptCleanup} from '../src/lib/studio-transcript-cuts';

const cuts=[{key:'one',title:'Opening',start:0,end:8},{key:'two',title:'Replay',start:0,end:8}];
const cues=[{start:.3,end:1.4,text:'Record clean audio.'},{start:2,end:3.5,text:'Record clean audio.'},{start:4,end:5.5,text:'Then click Save.'}];
const windows=[{start:0,end:8}];

test('an occurrence can be cut without shortening its replay or previewing unrelated footage',()=>{
  const hole=scopeSpeech({start:3,end:4},cuts,'two');
  expect(removedTime(cuts,[hole])).toBe(1);
  expect(removedTime(cuts,[scopeSpeech(hole,cuts,'one')])).toBe(1);
  expect(removedTime(cuts,[scopeSpeech(hole,cuts,'one',true)])).toBe(2);
  expect(removedTime(cuts,[scopeSpeech({start:3,end:4},cuts,'one',true)])).toBe(2);
  expect(rippleTranscriptCuts(cuts,[hole],()=>'new')).toEqual([cuts[0],{...cuts[1],end:3},{...cuts[1],key:'new',start:4}]);
  const preview=speechPreviewRanges(cuts,[hole]);
  expect(preview).toHaveLength(2);
  expect(preview[0].start).toBeCloseTo(2.15);
  expect(preview[0].end).toBeCloseTo(3);
  expect(preview[1].start).toBeCloseTo(4);
  expect(preview[1].end).toBeCloseTo(5.15);
  expect(speechPreviewRanges(cuts,[{start:3,end:4,cutKey:'gone'}])).toEqual([]);
});

test('retakes respect corrections, numbers, windows and repeated take boundaries',()=>{
  expect(findRetakes(cues,cuts,windows)).toHaveLength(1);
  expect(findRetakes(cues,[{...cuts[0],end:2},{...cuts[1],start:2}],windows)).toEqual([]);
  expect(findRetakes(cues,cuts,[{start:1,end:6}])).toEqual([]);
  const pair=(left:string,right:string)=>findRetakes([{...cues[0],text:left},{...cues[1],text:right}],cuts,windows)[0];
  expect(pair('Click on the','Click on the Export button.')).toMatchObject({suggested:2,conflict:false});
  expect(pair('Do enable the camera.','Do not enable the camera.')).toMatchObject({suggested:null,conflict:true});
  expect(pair('Koszt wynosi około 99 zł','Koszt wynosi około 999 zł')).toMatchObject({suggested:null,conflict:true});
  expect(pair('We saved 5%.','We saved 5.')).toMatchObject({suggested:null,conflict:true});
  expect(pair('Odbiór jutro.','Poprawka, we wtorek.')).toMatchObject({suggested:null,conflict:true});
});

test('reordering paragraphs keeps every source interval intact and respects a locked middle',()=>{
  const uses=cuts.slice(0,1);
  const locked=paragraphs(uses,cues,[{start:2,end:3}]);
  expect(reorderParagraphs(locked,0,2)).toBe(locked);
  const parts=paragraphs(uses,cues,[]);
  expect(compileParagraphs(parts,uses,()=> 'added')).toEqual(uses);
  let count=0;
  const moved=compileParagraphs(reorderParagraphs(parts,0,2),uses,()=>String(++count));
  expect(moved).toHaveLength(2);
  expect(moved[0].start).toEqual(moved[1].end);
  expect(moved[0].end).toBe(8);
  expect(moved[1].start).toBe(0);
  expect(new Set(moved.map(c=>c.key)).size).toBe(2);
});

test('quiet edges and measured gaps are required for cleanup recommendations',()=>{
  const word={start:.2,end:.5,text:'Um'},last={start:1.5,end:2,text:' hello'};
  const cue={start:.2,end:2,text:'Um hello',words:[word,last]};
  const measured=(gapPeak:number)=>({...cue,speechEvidence:[
    {...word,before:-60,after:-60,confidence:.99},{...last,before:-60,after:-60,gapStart:.5,gapPeak,confidence:.92},
  ]});
  const checks=(item:typeof cue)=>transcriptCleanup([item],windows,'en',cuts,.9).map(s=>s.clear);
  expect(checks(cue)).toEqual([false,false]);
  expect(checks(measured(-5))).toEqual([true,false]);
  expect(checks(measured(-50))).toEqual([true,true]);
});

test('each language recognizes standalone hesitations without flagging conversational words',()=>{
  const markers={en:'uh',pl:'yyy',de:'ähm',fr:'euh',it:'ehm',sv:'öh',es:'eh'};
  for(const [language,marker] of Object.entries(markers)){
    const terms=[marker,'no','tak','wiesz','like','uh-oh','Yap','nie','5','Roma'];
    const words=terms.map((text,i)=>({start:.4*i,end:.4*i+.25,text}));
    const line={start:0,end:4,words,text:terms.join(' ')};
    const result=transcriptCleanup([line],windows,language,cuts,.6);
    expect(result.map(item=>item.label)).toEqual([marker]);
    expect(keepWordList('Yap, '+marker.toUpperCase()).has(marker)).toBe(true);
  }
});

test('reviewing a repeated take never changes the timeline until accepted and is undoable',async({page})=>{
  await mockHeart(page);
  const id='d'.repeat(32),base='/api/studio/video/sources',item=base+'/'+id;
  const source={id,name:'Replay.mp4',duration:8,width:320,height:180,has_audio:true,media_url:item+'/media'};
  const draft={...newVideoDraft(id),cues,cuts,windows,language:'en'};
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+item,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(8)}));
  await page.route(HEART+'/api/studio/video/retake-advice',r=>r.fulfill({json:{keep:2}}));
  await page.addInitScript(({key,draft})=>localStorage.setItem(key,JSON.stringify(draft)),{key:'mymio:studio-video:v1:'+HEART+':'+id,draft});
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByText('Compare retakes',{exact:true}).click();
  const panel=page.locator('.sve-take-compare');
  await panel.getByLabel('Edit occurrence').selectOption('two');
  await panel.getByRole('button',{name:'Compare wording with local AI'}).click();
  await expect(panel.getByRole('status')).toContainText('prefers take B');
  await expect(panel.getByRole('button',{name:'Apply take edit'})).toBeDisabled();
  await panel.getByRole('button',{name:'Remove A',exact:true}).click();
  await panel.getByRole('button',{name:'Apply take edit'}).click();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  const list=page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem');
  await expect(list).toHaveCount(3);
  await expect(list.first()).toContainText('Opening');
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(list).toHaveCount(2);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByText('Arrange by paragraph',{exact:true}).click();
  const order=page.getByRole('list',{name:'Passages in playback order'});
  await order.getByRole('button',{name:'Move passage 1 later'}).click();
  await page.getByRole('button',{name:'Apply paragraph order'}).click();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await expect(list).toHaveCount(4);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(list).toHaveCount(2);
});
