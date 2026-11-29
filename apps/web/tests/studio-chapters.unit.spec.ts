import {test,expect} from '@playwright/test';
import {chapterList,emptyChapters,locateChapter} from '../src/lib/studio-chapters';
import type {VideoCut} from '../src/lib/studio-video';

const make=(key:string,start:number,end:number):VideoCut=>({key,start,end,title:key});
test('chapters use exported time and attach manual starts to their source cut',()=>{
  const options=emptyChapters();
  const cuts=[make('Final',50,64),make('Intro',1,4),make('Review',18,62)];
  const anchor=locateChapter(cuts,32)!;
  expect(anchor).toEqual({cut:'Review',sourceTime:33});
  options.marks=[{...anchor,title:'Slow motion'}];
  expect(chapterList(cuts,options).text).toBe('00:00 Final\n00:17 Review\n00:32 Slow motion');
  const reordered=[cuts[2],cuts[1],cuts[0]];
  expect(chapterList(reordered,options).text).toBe('00:00 Review\n00:15 Slow motion\n00:47 Final');
  expect(chapterList([make('One',10,19),make('Two',20,30),make('Three',37,47)],options).ready).toBe(false);
});
test('chapter text is available at the three by ten second boundary and responds to renaming',()=>{
  const options=emptyChapters(), cuts=[make('One',3,13),make('Two',18,28),make('Three',6,16)];
  options.titles['cut:Two']='Second half';
  expect(chapterList(cuts,options).text).toBe('00:00 One\n00:10 Second half\n00:20 Three');
  options.hidden=['cut:Two'];expect(chapterList(cuts,options).ready).toBe(false);
});
