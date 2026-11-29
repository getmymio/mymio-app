import type {TourStep,TourVisual} from '@/lib/tours/types';
import {toolStories} from '@/lib/tours/tool-destinations';
import type {ScreenDemo} from './screen-demo-types';

const illustrations:Record<TourVisual,ScreenDemo['kind']>={
  capture:'wave',wave:'wave',edit:'form',route:'form',queue:'list',design:'overlay',
  connect:'form',inspect:'list',timeline:'timeline',storage:'list',play:'wave',settings:'form',
};

export function toolsScreenDemo(id:string,step:TourStep):ScreenDemo|null{
  const story=Object.hasOwn(toolStories,id)?toolStories[id]:null;
  const frame=story?.frames.find(([,title])=>title===step.title);
  if(!story||!frame)return null;
  const [visual,, ,action,label,value,result]=frame;
  return {surface:story.surface,tabs:story.tabs,activeTab:story.active,kind:illustrations[visual],
    fields:[{label,value}],action,example:result,result:step.title,
    frames:[label,action,result]};
}
