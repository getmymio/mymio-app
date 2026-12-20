export const interactionPath='/api/production/interactions';
export const interactionHeaders={'X-Mymio-Production-Tools':'1'};

export type Bounds={x:number;y:number;width:number;height:number};
export type LayerKind='text'|'image'|'card'|'counter'|'timer'|'zone'|'shape'|'model'|'camera'|'leaderboard';
export type Layer=Bounds&{id:string;kind:LayerKind;label:string;visible:boolean;color?:string;text?:string;src?:string;portrait?:Bounds;shared?:boolean;scenes?:string[];
  follow?:'left_hand'|'right_hand'|'head';tracking?:'v1'|'v2'};
export type TriggerKind='manual'|'donation'|'chat'|'reward'|'speech_end'|'impact'|'animation_end'|'timer_end'|'milestone';
export type Trigger={kind:TriggerKind;platform?:'any'|'twitch'|'kick'|'youtube';command?:string;reward_id?:string;target?:string;currency?:string;minimum?:number;
  role?:'everyone'|'moderator'};
export type Keyframe={at:number;x?:number;y?:number;scale?:number;opacity?:number;rotation?:number};
export type Step=
  | {type:'wait';seconds:number}
  | {type:'spawn';prop:'snowball'|'coin'|'heart'|'balloon'|'confetti'|'egg'|'crate';target?:string;count?:number;power?:number;gravity?:number;bounce?:number;ttl?:number;interactive?:boolean}
  | {type:'animate';target:string;keyframes:Keyframe[]}
  | {type:'visibility';target:string;visible:boolean}
  | {type:'message';target?:string;text:string;seconds?:number}
  | {type:'score';value:number}
  | {type:'counter';target:string;value:number;threshold?:number}
  | {type:'timer';seconds:number;max_seconds?:number}
  | {type:'game';game:'coin'|'dice'|'wheel';choices?:string[]}
  | {type:'launchpad';target:string}
  | {type:'facecast';target:string}
  | {type:'highlight';text?:string}
  | {type:'branch';field:'amount'|'score'|'counter'|'result';operator:'gte'|'lte'|'eq';value:number|string;target?:string;then:Step[];otherwise?:Step[]};

export type Recipe={id:string;name:string;enabled:boolean;trigger:Trigger;cooldown_seconds:number;policy:'queue'|'drop'|'replace';steps:Step[]};
export type InteractionSettings={revision:number;enabled:boolean;layers:Layer[];recipes:Recipe[]};
export type Trace={step:string|number;status:string;message:string};
export type Run={id:string;recipe_id:string;recipe_name:string;trigger:string;status:string;created_at:string|number;message?:string;trace:Trace[]};
export type Score={actor:string;score:number};
export type Button={id:string;name:string;board:string};
export type InteractionSnapshot={
  settings:InteractionSettings;paused:boolean;pending:number;history:Run[];scoreboard:Score[];counters:Record<string,number>;
  timer_end_ms:number|null;overlay_url:string;portrait_url:string;preview_url:string;
  buttons:Button[];obs_scene:string|null;obs_scenes:string[];message?:string|null;
};
export type Sample={kind:TriggerKind;actor:string;amount?:number;currency?:string;platform?:'twitch'|'kick'|'youtube';text?:string;reward_id?:string;
  target?:string;role?:'viewer'|'moderator'|'broadcaster'};
export type Rehearsal={trace:Trace[];actions:unknown[];scoreboard:Score[];counters:Record<string,number>;timer_end_ms:number|null;preview_url:string};

export const triggerNames:Record<TriggerKind,string>={
  manual:'Manual or Launchpad',donation:'Approved donation',chat:'Chat command',reward:'Channel reward',
  speech_end:'Speech finished',impact:'Prop hits a target',animation_end:'Animation finished',timer_end:'Timer reaches zero',milestone:'Counter reaches target',
};

export const layerNames:Record<LayerKind,string>={
  text:'Text',image:'Image',card:'Viewer card',counter:'Counter',timer:'Countdown',zone:'Hit target',shape:'Shape',model:'3D prop',camera:'Live camera',leaderboard:'Leaderboard',
};

export const stepNames:Record<Step['type'],string>={
  spawn:'Spawn props',message:'Show a message',animate:'Animate a layer',visibility:'Show or hide layer',
  score:'Add to viewer score',counter:'Change a counter',timer:'Change the countdown',game:'Start a quick game',
  highlight:'Request a highlight',launchpad:'Run a Launchpad button',facecast:'Trigger a Facecast effect',wait:'Wait',branch:'If / else',
};

export const props:Record<Extract<Step,{type:'spawn'}>['prop'],string>={
  snowball:'Snowball',coin:'Coin',heart:'Heart',balloon:'Balloon',confetti:'Confetti',egg:'Egg',crate:'Breakable crate',
};

export const interactionTemplates=[
  {id:'snowballs',name:'Snowball challenge',description:'Launch props, count hits, and celebrate a team goal.',symbol:'snow'},
  {id:'jar',name:'Support jar',description:'Drop coins into a shared counter after approved donations.',symbol:'coin'},
  {id:'countdown',name:'Extend the stream',description:'Add time when viewers donate and celebrate when time runs out.',symbol:'timer'},
  {id:'roulette',name:'Chat decides',description:'Spin a choice wheel and show a viewer card.',symbol:'wheel'},
  {id:'highlight',name:'Save that moment',description:'Let chat request a highlight for the producer.',symbol:'clip'},
  {id:'camera',name:'On-air spotlight',description:'Animate a viewer card beside your camera and a 3D prop.',symbol:'camera'},
] as const;
export type TemplateId=typeof interactionTemplates[number]['id'];

export const newInteractionId=()=>crypto.randomUUID().replaceAll('-','');
export function createLayer(kind:LayerKind):Layer {
  return {id:newInteractionId(),kind,label:layerNames[kind],x:.25,y:.19,width:.32,height:.2,visible:true,
    color:'#f0b396',...(kind==='text'||kind==='card'?{text:kind==='card'?'{actor}':'Now live'}:{}),shared:true};
}
export function createRecipe(part:Partial<Recipe>={}):Recipe {
  return {id:newInteractionId(),name:'New interaction',enabled:true,trigger:{kind:'manual'},cooldown_seconds:10,policy:'queue',steps:[],...part};
}

export function createStep(type:Step['type'],layers:Layer[],buttons:Button[]):Step {
  const target=layers[0]?.id??'';
  switch(type){
    case 'wait':return {type,seconds:1};
    case 'spawn':return {type,prop:'snowball',target:layers.find(layer=>layer.kind==='zone')?.id,count:3,power:1,bounce:.6,ttl:4,interactive:true};
    case 'animate':return {type,target,keyframes:[{at:0,scale:.85,opacity:.25},{at:1,scale:1,opacity:1}]};
    case 'visibility':return {type,target,visible:true};
    case 'message':return {type,text:'{actor} joined the action!',seconds:3};
    case 'score':return {type,value:1};
    case 'counter':return {type,target:layers.find(layer=>layer.kind==='counter')?.id??target,value:1};
    case 'timer':return {type,seconds:30,max_seconds:3600};
    case 'game':return {type,game:'coin'};
    case 'launchpad':return {type,target:buttons[0]?.id??''};
    case 'facecast':return {type,target:''};
    case 'highlight':return {type,text:'Viewer highlight request'};
    case 'branch':return {type,field:'amount',operator:'gte',value:10,then:[{type:'message',text:'Thanks, {actor}!',seconds:3}],otherwise:[]};
  }
}

const at=(kind:LayerKind,label:string,bounds:Bounds,props:Partial<Layer>={}):Layer=>({...createLayer(kind),...bounds,...props,label});
const area=(x:number,y:number,width:number,height:number):Bounds=>({x,y,width,height});

export function buildInteractionTemplate(id:TemplateId):Pick<InteractionSettings,'layers'|'recipes'> {
  switch(id){
    case 'snowballs':{
      const zone=at('zone','Snowball target',area(.69,.32,.19,.34),{color:'#8ec7f0',portrait:area(.50,.43,.35,.24)});
      const hits=at('counter','Team hits',area(.73,.07,.20,.12),{portrait:area(.60,.08,.32,.12)});
      const leaderboard=at('leaderboard','Top throwers',area(.18,.20,.26,.27),{portrait:area(.25,.19,.40,.27)});
      return {layers:[zone,hits,leaderboard],recipes:[
        createRecipe({name:'Throw snowballs',trigger:{kind:'manual'},steps:[{type:'spawn',prop:'snowball',target:zone.id,count:3,power:1,bounce:.65,ttl:4,interactive:true}]}),
        createRecipe({name:'Record a hit',trigger:{kind:'impact',target:zone.id},cooldown_seconds:0,steps:[{type:'score',value:1},{type:'counter',target:hits.id,value:1,threshold:10}]}),
        createRecipe({name:'Celebrate ten hits',trigger:{kind:'milestone',target:hits.id},cooldown_seconds:1,steps:[{type:'spawn',prop:'confetti',count:16,bounce:.3,ttl:4},{type:'message',text:'Team goal reached!',seconds:4}]}),
      ]};
    }
    case 'jar':{
      const goal=at('counter','Support jar',area(.70,.62,.24,.24),{color:'#f7c35e',src:'builtin:jar',portrait:area(.52,.67,.39,.16)});
      return {layers:[goal],recipes:[createRecipe({name:'Drop a support coin',trigger:{kind:'donation',minimum:1},cooldown_seconds:2,
        steps:[{type:'spawn',target:goal.id,prop:'coin',count:5,bounce:.5,ttl:4},{type:'counter',target:goal.id,value:1}]})]};
    }
    case 'countdown':{
      const timer=at('timer','Time left',area(.70,.08,.25,.18),{portrait:area(.50,.09,.41,.15)});
      return {layers:[timer],recipes:[
        createRecipe({name:'Start the countdown',steps:[{type:'timer',seconds:300,max_seconds:7200}]}),
        createRecipe({name:'Add donation time',trigger:{kind:'donation',minimum:1},cooldown_seconds:2,steps:[{type:'timer',seconds:30,max_seconds:7200}]}),
        createRecipe({name:'Time ran out',trigger:{kind:'timer_end'},steps:[{type:'message',text:'Time is up. Thanks for staying!',seconds:5}]}),
      ]};
    }
    case 'roulette':{
      const card=at('card','Viewer card',area(.58,.68,.32,.19),{text:'{actor}',portrait:area(.13,.71,.74,.17)});
      return {layers:[card],recipes:[createRecipe({name:'Spin the wheel',trigger:{kind:'chat',command:'!spin'},policy:'drop',steps:[
        {type:'message',target:card.id,text:'{actor} spins the wheel',seconds:5},
        {type:'game',game:'wheel',choices:['Next game','Quick break','One more round']},
      ]})]};
    }
    case 'highlight':return {layers:[],recipes:[createRecipe({name:'Ask for a highlight',trigger:{kind:'chat',command:'!clip'},cooldown_seconds:25,
      steps:[{type:'highlight',text:'Viewer highlight request'},{type:'message',text:'Highlight request noted',seconds:3}]})]};
    case 'camera':{
      const camera=at('camera','Camera window',area(.58,.14,.38,.44),{portrait:area(.19,.18,.62,.37),visible:false});
      const card=at('card','Guest or viewer card',area(.56,.65,.39,.20),{text:'{actor}',portrait:area(.15,.68,.70,.19)});
      const model=at('model','Rotating spotlight',area(.30,.37,.32,.48),{color:'#9bceee',src:'builtin:card',portrait:area(.31,.25,.40,.35)});
      return {layers:[camera,card,model],recipes:[createRecipe({name:'Show the viewer spotlight',steps:[
        {type:'visibility',target:camera.id,visible:true},
        {type:'message',target:card.id,text:'{actor}',seconds:5},
        {type:'animate',target:model.id,keyframes:[{at:0,rotation:0,scale:.8},{at:2,rotation:180,scale:1.15},{at:4,rotation:360,scale:1}]},
        {type:'wait',seconds:5},
        {type:'visibility',target:camera.id,visible:false},
      ]})]};
    }
  }
}

export const newSample=(trigger:Trigger):Sample=>({
  kind:trigger.kind,actor:'Guest viewer',...(trigger.kind==='donation'?{currency:trigger.currency??'USD',amount:Math.max(10,trigger.minimum??0)}:{}),
  ...(trigger.kind==='chat'?{text:'!'+(trigger.command??'spin').replace(/^!+/,'')}:{}),
  ...(trigger.platform&&trigger.platform!=='any'?{platform:trigger.platform}:{}),
  ...(trigger.kind==='reward'&&trigger.reward_id?{reward_id:trigger.reward_id}:{}),
  ...(trigger.target?{target:trigger.target}:{}),
  ...(trigger.role==='moderator'?{role:'moderator'}:{}),
});
