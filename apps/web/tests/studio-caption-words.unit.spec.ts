import {expect,test} from '@playwright/test';
import {captionCorrection,captionInRange,mergeCaptions} from '../src/lib/studio-captions';
import {editCues,newVideoDraft,relevantCaptions,restoreVideoDraft,type VideoCue} from '../src/lib/studio-video';

function line(start:number,tokens:string[]):VideoCue{
  return {start,end:start+tokens.length,text:tokens.join('').trim(),
    words:tokens.map((text,i)=>({start:start+i,end:start+i+1,text}))};
}

test('word-aware cuts preserve edit order and remove discarded speech',()=>{
  const cue=line(10,[' One',' two',' three',' four.']);
  expect(editCues([{start:12.1,end:14},{start:10,end:11}],[cue]).map(c=>c.text)).toEqual(['three four.','One']);
  expect(captionInRange(cue,{start:10,end:10.1})).toBeNull();
  const corrected=captionCorrection(cue,'A manually corrected whole sentence.');
  const draft={...newVideoDraft('a'.repeat(32)),cuts:[{key:'a',title:'partial',start:10,end:11}],cues:[corrected]};
  expect(relevantCaptions(draft)).toEqual([{start:10,end:14,text:corrected.text,whole_line_only:true}]);
  expect(captionCorrection(corrected,null)).toEqual(cue);
});

test('reanalysis keeps corrected captions and retains both edges of overlapping passages',()=>{
  const previous=line(0,[' One',' two',' three',' four',' five',' six']);
  const fixed=captionCorrection(line(6,['hello',' there']),'Cześć!');
  const fresh=line(3,[' TRZY',' cztery',' pięć',' sześć',' siedem',' osiem',' dziewięć']);
  expect(mergeCaptions([previous,fixed],[fresh],{start:3,end:10}).map(c=>c.text))
    .toEqual(['One two three','TRZY cztery pięć','Cześć!','osiem dziewięć']);
  const middle=mergeCaptions([previous],[line(2,[' three!',' four!'])],{start:2,end:4});
  expect(middle.map(c=>c.text)).toEqual(['One two','three! four!','five six']);
});

test('legacy drafts keep unknown corrections until the editor explicitly releases them',()=>{
  const sourceId='a'.repeat(32), old={...newVideoDraft(sourceId),captionVersion:undefined,
    cues:[{start:5,end:6,text:'A saved correction'}]};
  const [cue]=restoreVideoDraft(sourceId,old).cues;
  const fresh=line(5,[' Changed']);
  expect(mergeCaptions([cue],[fresh],fresh)).toEqual([cue]);
  expect(mergeCaptions([captionCorrection(cue,null)],[fresh],fresh)).toEqual([fresh]);
  expect(mergeCaptions([cue],[line(5,[' A saved correction'])],fresh)[0].words).toHaveLength(1);
});
