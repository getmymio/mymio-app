import type {View} from '@/components/workspace';
import type {TourContext} from './types';
import {activeAddVoiceSource,creationDialogGuideId,creationNavigationId,creationNavigationSelectors} from './creation-navigation';
import {streamerDialogGuideId,streamerVisit,streamerNavigationSelectors} from './streamer-identity';
import {toolsDialogGuideId,toolsVisit,toolsNavigationSelectors} from './tools-navigation';

const navigation:Record<View,string>={
  voices:'#voice-library-sections',
  sandbox:'.sandbox-task-tabs',
  'cue-cards':'#cue-cards-workspace',
  'chat-lens':'#chat-lens-workspace',
  launchpad:'[data-launchpad-section], [data-launchpad-queue-view]',
  streamer:'#streamer-sections, .connection-provider-navigation',
  connections:'#streamer-sections, .connection-provider-navigation',
  live:'#streamer-sections, .connection-provider-navigation',
  studio:'.studio-room-tabs, .studio-task-tabs, .script-panel .panel-tabs',
  settings:'#settings-sections, [aria-label="Performance controls"]',
  models:'.voice-model-tabs, [aria-label="Fine-tuning steps"]',
  training:'.voice-model-tabs, [aria-label="Fine-tuning steps"]',
  observability:'.observability-page > .tool-page-heading',
  addons:'.addons-workspace',
};

function activeTab(root:ParentNode,nav:string,prefix:string){
  const tab=root.querySelector(nav+' [role="tab"][aria-selected="true"]');
  return tab?.id.startsWith(prefix)?tab.id.slice(prefix.length):null;
}
function activeLink(root:ParentNode,nav:string){
  return root.querySelector(nav+' a[aria-current]')?.getAttribute('href');
}

/** Only navigation choices become keys. Draft contents, selected voices, alerts,
 * provider status and completed jobs can change the illustration, not the visit. */
export function dialogGuideId(ctx:TourContext):string|null{
  const {dialogId:id,root,view}=ctx;
  if(!id)return null;
  if(view==='streamer'||view==='live'||view==='connections'){
    const streamer=streamerDialogGuideId(id,root);
    if(streamer)return streamer;
  }
  return creationDialogGuideId(id,root)??toolsDialogGuideId(id,root)??streamerDialogGuideId(id,root);
}

export function screenIdentity(ctx:TourContext):string|null{
  if(ctx.dialogId)return dialogGuideId(ctx);
  const mounted=workspaceIdentity(ctx);
  if(!mounted)return null;
  if(ctx.menuEntry)return 'menu-'+ctx.menuEntry;
  return creationNavigationId(ctx)??streamerVisit(ctx)??toolsVisit(ctx)??mounted;
}

function workspaceIdentity({view,url,root,advanced}:TourContext):string|null{
  switch(view){
    case 'voices': {
      const tab=activeTab(root,'#voice-library-sections','voice-library-tab-');
      if(tab==='create'&&activeAddVoiceSource(root)==='media')return root.querySelector('#create-voices-from-video')?'voices:import':null;
      return tab&&['voices','create','recordings','review'].includes(tab)?'voices:'+tab:null;
    }
    case 'sandbox': {
      if(url.searchParams.get('trial')==='review')return root.querySelector('#review-audition-heading')?'sandbox:comparison':null;
      if(root.querySelector('#greenroom-rehearsal-panel'))return 'greenroom-rehearsal';
      if(!root.querySelector('#sandbox-task-panel'))return null; // Wait for the saved draft or new test form.
      if(root.querySelector('#sandbox-section-personas[aria-selected="true"]'))return 'sandbox:persona';
      const kind=root.querySelector<HTMLSelectElement>('#sandbox-test-kind')?.value;
      return kind==='donation'||kind==='tts'?'sandbox:'+kind:null;
    }
    case 'launchpad': {
      const section=root.querySelector<HTMLElement>('[data-launchpad-section]')?.dataset.launchpadSection;
      if(section==='queue'){
        const filter=root.querySelector<HTMLElement>('[data-launchpad-queue-view]')?.dataset.launchpadQueueView;
        return 'launchpad-queue-'+(filter??'waiting');
      }
      return section?'launchpad-'+section:null;
    }
    case 'live':
    case 'connections':
    case 'streamer': {
      if(!root.querySelector('#streamer-sections[aria-busy="false"]'))return null;
      const tab=activeTab(root,'#streamer-sections','streamer-tab-');
      if(tab==='connections'){
        const provider=activeLink(root,'.connection-provider-navigation');
        if(!provider)return null;
        // A provider can be auto-selected when connection status changes. Only
        // a direct link or an explicit provider choice writes the hash.
        if(url.hash==='#connect-streamlabs'&&provider==='#connect-streamlabs')return 'streamer:connections:streamlabs';
        if(url.hash==='#connect-streamelements'&&provider==='#connect-streamelements')return 'streamer:connections:streamelements';
        return 'streamer:connections';
      }
      if(tab==='voices'&&advanced)return 'streamer:voices:advanced';
      return tab&&['dashboard','overlay','facecast','voices','analysis','moderation','queue','chat'].includes(tab)?'streamer:'+tab:null;
    }
    case 'studio': {
      const room=root.querySelector('.studio-room-tabs')?.getAttribute('data-room');
      if(room==='video'||room==='sources')return 'studio:'+room;
      const tab=activeTab(root,'.studio-task-tabs','studio-task-');
      if(tab==='output')return advanced?'studio:output:advanced':'studio:output';
      if(tab!=='edit')return null;
      if(!advanced)return 'studio:edit';
      return root.querySelector('.script-panel [data-advanced][aria-pressed="true"]')?'studio:blocks':'studio:edit:advanced';
    }
    case 'settings': {
      const section=activeLink(root,'#settings-sections');
      if(section==='#processing'){
        const panel=activeLink(root,'[aria-label="Performance controls"]');
        return panel&&['#processing','#model-memory','#speech-backend','#runtime-experiments'].includes(panel)
          ?'settings:performance:'+panel.slice(1):null;
      }
      return section&&['#workspace-status','#appearance','#local-data','#observability-settings','#voice-expression'].includes(section)
        ?'settings:'+section.slice(1):null;
    }
    case 'models':
    case 'training': {
      const tab=activeTab(root,'.voice-model-tabs','voice-model-tab-');
      if(tab==='models')return advanced&&url.hash==='#word-timing'?'models:word-timing':'models:speech';
      if(tab!=='training')return null;
      if(!advanced)return 'models:training';
      const steps=Array.from(root.querySelectorAll('[aria-label="Fine-tuning steps"] button'));
      const current=steps.findIndex(button=>button.getAttribute('aria-current')==='step');
      const stage=['recordings','setup','sessions','evaluate'][current];
      return stage?'training:'+stage:null;
    }
    case 'observability': return root.querySelector('.observability-page')?'observability':null;
    case 'cue-cards': return root.querySelector('#cue-cards-workspace h1')?'menu-cue-cards':null;
    case 'chat-lens': return root.querySelector('#chat-lens-workspace h1')?'menu-chat-lens':null;
    case 'addons': return root.querySelector('.addons-workspace')?'menu-addons':null;
  }
}

/** Discover a lazy-loaded workspace, then observe only the navigation's ARIA
 * state. Audio meters, queue updates and log rows need no guide callbacks. */
export const guideNavigationControl='[role="tab"],nav a,nav button,[data-guide-navigation],[data-guide-availability],[aria-controls][aria-pressed],.panel-tabs button,.interface-mode-switch button,[aria-label="Fine-tuning steps"] button,[data-launchpad-queue-view] .lp-segments button,#sandbox-test-kind';
const navigationAttributes=['aria-current','aria-selected','aria-pressed','aria-busy','open','hidden','data-guide-navigation','data-guide-destination','data-guide-choice','data-persona-guide-page','data-launchpad-section','data-launchpad-queue-view'];

export function watchTourScreen(root:HTMLElement,context:()=>TourContext,onChange:()=>void){
  let frame:number|null=null;
  let previous:string|null|undefined;
  const schedule=()=>{if(frame===null)frame=requestAnimationFrame(check);};
  const observer=new MutationObserver(schedule);
  function check(){
    frame=null;
    const ctx=context();
    const key=screenIdentity(ctx);
    observer.disconnect();
    if(key===null||ctx.dialogId){
      observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:navigationAttributes});
    }else{
      // Rehearsal and speech tests mount separate panels under this workspace.
      if(ctx.view==='sandbox')observer.observe(root,{childList:true});
      const selectors=[navigation[ctx.view],creationNavigationSelectors,streamerNavigationSelectors,toolsNavigationSelectors,'#sandbox-overlay-panel'];
      for(const nav of root.querySelectorAll(selectors.join(','))){
        observer.observe(nav,{subtree:true,attributes:true,attributeFilter:navigationAttributes});
      }
    }
    if(key!==previous){previous=key;onChange();}
  }
  // Links can change a local panel without a history event. A click schedules
  // a single post-render read, including when its new tab strip is lazy-mounted.
  function handleChange(event:Event){
    if(event.target instanceof Element&&event.target.closest('button,summary,a,select,[role="tab"]'))schedule();
  }
  root.addEventListener('click',handleChange,true);
  root.addEventListener('change',handleChange,true);
  window.addEventListener('popstate',schedule);
  window.addEventListener('hashchange',schedule);
  schedule();
  return()=>{
    observer.disconnect();
    if(frame!==null)cancelAnimationFrame(frame);
    root.removeEventListener('click',handleChange,true);
    root.removeEventListener('change',handleChange,true);
    window.removeEventListener('popstate',schedule);
    window.removeEventListener('hashchange',schedule);
  };
}
