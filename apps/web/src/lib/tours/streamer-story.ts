import type {Tour,TourStep} from './types';

export type StreamerTone = 'active'|'good'|'wait'|'stop';
export type StreamerItem = readonly [label:string, value:string, tone?:StreamerTone];
export type StreamerPanel = {
  id:string;
  title:string;
  kind:'list'|'form'|'card'|'overlay'|'portrait'|'wave'|'meter'|'text'|'screen';
  items:readonly StreamerItem[];
  art?:string;
  templates?:readonly string[];
  level?:number;
  variant?:string;
};
export type StreamerBeat = {seconds:number; caption:string; panels:readonly StreamerPanel[]};
export type StreamerScene = {
  id:string;
  title:string;
  visual:'board'|'route'|'canvas'|'timeline'|'compare';
  beats:readonly [StreamerBeat, ...StreamerBeat[]];
  advanced?:boolean;
};
export type StreamerStory = {title:string; scenes:readonly [StreamerScene, ...StreamerScene[]]};

export function panel(id:string,title:string,kind:StreamerPanel['kind'],items:readonly StreamerItem[],options:Pick<StreamerPanel,'art'|'templates'|'level'|'variant'>={}):StreamerPanel {
  return {id,title,kind,items,...options};
}

export function beat(seconds:number,caption:string,...panels:StreamerPanel[]):StreamerBeat {
  return {seconds,caption,panels};
}

export function scene(id:string,title:string,visual:StreamerScene['visual'],...beats:StreamerScene['beats']):StreamerScene {
  return {id,title,visual,beats};
}

export function advancedScene(id:string,title:string,visual:StreamerScene['visual'],...beats:StreamerScene['beats']):StreamerScene {
  return {...scene(id,title,visual,...beats),advanced:true};
}

export function story(title:string,...scenes:StreamerStory['scenes']):StreamerStory {
  return {title,scenes};
}

export function storyTour(id:string,definition:StreamerStory,advanced:boolean):Tour|null {
  const steps:TourStep[]=definition.scenes.filter(chapter=>advanced||!chapter.advanced).map(chapter=>({
    title:chapter.title,instruction:chapter.beats[0].caption,
    visual:'design',from:chapter.beats[0].panels[0]?.title??definition.title,
    to:chapter.beats.at(-1)?.panels.at(-1)?.title??definition.title,storyboard:chapter,
  }));
  const [first,...rest]=steps;
  return first?{id,title:definition.title,steps:[first,...rest]}:null;
}
