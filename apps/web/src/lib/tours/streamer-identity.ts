import type {TourContext} from './types';

// Only navigate between destinations explicitly chosen by the operator. Live
// provider status, incoming tips and form edits must never open a screen guide.
const sections:Record<string,Record<string,string>>={
  overlay:{
    '#overlay-design-step':'overlay-design', '#overlay-preview-step':'overlay-preview',
    '#overlay-style-step':'overlay-appearance', '#overlay-publish-step':'obs-source', '#overlay-browser-source-url':'obs-source',
  },
  analysis:{
    '#donation-repair-options':'analysis-language','#donation-reading-options':'analysis-reading',
    '#donation-emote-options':'emotes','#donation-analysis-preview':'analysis-preview','#recent-donation-analysis':'analysis-recent',
  },
  moderation:{
    '#streamer-message-rules':'moderation-words','#streamer-character-rules':'symbols','#streamer-rule-preview':'moderation-preview',
  },
};
export const streamerNavigationSelectors='.overlay-workflow-nav,.da-jump-links,.streamer-rule-steps,[aria-label="Reply background"],[data-guide-navigation]';

export function streamerVisit({view,root,url,advanced}:TourContext):string|null{
  if(!['live','streamer','connections'].includes(view))return null;
  const tab=root.querySelector('#streamer-sections [role="tab"][aria-selected="true"]')?.id.replace('streamer-tab-','');
  if(!tab)return null;
  if(tab==='tools'||tab==='facecast')return 'streamer-'+tab;
  if(tab==='chat'&&url.searchParams.get('setup')==='repair')return 'streamer-text-repair-setup';
  if(tab==='dashboard')return dashboardGuideChoice(root);
  if(tab==='queue'){
    const id=streamerQueueGuide(root,url.hash);
    return id==='streamer-queue'?null:id;
  }
  return streamerSectionId(tab,url.hash,advanced,root);
}

export function dashboardGuideChoice(root:ParentNode):string|null {
  const choice=root.querySelector('[data-guide-navigation="streamer-dashboard"]')?.getAttribute('data-guide-choice');
  return choice&&['goal','obs-test','dashboard-recent-supporter','dashboard-contribution-total'].includes(choice)?'streamer-'+choice:null;
}

export function streamerQueueGuide(root:ParentNode,hash:string):string {
  const view=root.querySelector<HTMLSelectElement>('select[aria-label="Queue view"]')?.value;
  if(view==='audio'||(!view&&hash==='#voice-errors'))return 'streamer-voice-errors';
  if(view==='all'||(!view&&hash==='#recent-playback'))return 'streamer-queue-activity';
  return view==='pending'?'streamer-queue-pending':'streamer-queue';
}

export function streamerGuideId({view,root,url,advanced}:TourContext):string|null {
  if(!['live','streamer','connections'].includes(view))return null;
  const selected=root.querySelector('#streamer-sections [role="tab"][aria-selected="true"]')?.id.replace('streamer-tab-','');
  const tab=selected||url.searchParams.get('tab')||(view==='connections'?'connections':'dashboard');
  const destination=streamerSectionId(tab,url.hash,advanced,root);
  if(destination)return destination;
  switch(tab){
    case 'overlay':return 'streamer-overlay';
    case 'facecast':return 'streamer-facecast';
    case 'tools':return 'streamer-tools';
    case 'voices':return advanced?'streamer-amount-rules':'streamer-voice-rules';
    case 'chat':return url.searchParams.get('setup')==='repair'?'streamer-text-repair-setup':'streamer-persona';
    case 'analysis':return 'streamer-analysis';
    case 'moderation':return 'streamer-moderation';
    case 'queue':return streamerQueueGuide(root,url.hash);
    case 'connections':{
      const active=root.querySelector('.connection-provider-navigation [aria-current="true"]');
      const status=active?.querySelector('small')?.textContent??'';
      const provider=active?.getAttribute('href')||url.hash;
      if(['connecting','connected','reconnecting'].includes(status)){
        if(provider==='#connect-streamlabs')return 'streamer-labs-status';
        if(provider==='#connect-streamelements')return 'streamer-elements-status';
        return 'streamer-provider-status';
      }
      return provider==='#connect-streamlabs'?'streamer-connect-labs':'streamer-connect-elements';
    }
    default:{
      const choice=dashboardGuideChoice(root);
      if(choice)return choice;
      if(url.searchParams.get('setup')==='test')return 'streamer-obs-test';
      if(root.querySelector('.sd-delivery-summary.needs-review'))return 'streamer-dashboard-held';
      if(root.querySelector('.sd-delivery-summary a[href*="/sandbox/"]'))return 'streamer-first-alert';
      return 'streamer-dashboard';
    }
  }
}

export function streamerSectionId(tab:string,hash:string,advanced:boolean,root?:ParentNode){
  if(!advanced&&['#donation-emote-options','#recent-donation-analysis','#streamer-character-rules'].includes(hash))return null;
  if(tab==='overlay'&&(!hash||hash==='#overlay-preview-step')){
    const content=root?.querySelector<HTMLSelectElement>('[data-guide-navigation="canvas-preview"]')?.value;
    if(content==='reply'||content==='donation')return 'streamer-canvas-'+content;
  }
  const key=sections[tab]?.[hash];
  return key?'streamer-'+key:null;
}

const dialogs:Record<string,string>={
  'streamer-setup':'checklist','streamer-presets':'presets','obs-scene-rules':'scene-rules','obs-connection':'obs-connection',
  'chat-private-test':'persona-test','chat-actions-tools':'actions','chat-action-editor':'action-editor','chat-model':'reply-model','chat-donation-mode':'donation-mode',
  'queue-configuration':'queue-settings',
};

export function streamerDialogGuideId(id:string,root:ParentNode):string|null{
  if(id==='stream-intelligence'){
    if(root.querySelector('#background-tab-knowledge[aria-selected="true"]'))return null;
    return root.querySelector('#background-tab-viewers[aria-selected="true"]')?'streamer-viewer-memory':'streamer-stream-context';
  }
  if(id==='overlay-design-library'){
    if(root.querySelector('.template-workbench.is-customizing'))return 'streamer-template-remix';
    if(root.querySelector('.template-workbench'))return 'streamer-template-preview';
    const category=root.querySelector('.template-categories [aria-pressed=true]')?.id.replace('template-category-','').toLowerCase();
    return category&&['lower-thirds','character-cards','spotlights','captions','broadcast'].includes(category)?'streamer-shelf-'+category:'streamer-template-library';
  }
  if(id==='overlay-design-tools'){
    if(root.querySelector('.overlay-audio-editor'))return 'streamer-overlay-sound';
    return root.querySelector('.overlay-block-kind [aria-label="Preview AI reply"][aria-pressed=true]')?'streamer-layout-reply':'streamer-layout-blocks';
  }
  if(id==='chat-persona'){
    const page=root.querySelector('[data-persona-guide-page]')?.getAttribute('data-persona-guide-page');
    return 'streamer-persona-page-'+(page&&/^[1-5]$/.test(page)?page:'1');
  }
  if(root.querySelector('.head-editor-content')?.closest('dialog')===root)return 'streamer-head-editor';
  if(root.querySelector('.overlay-avatar-browser')?.closest('dialog')===root){
    const category=root.querySelector('.overlay-avatar-filters [aria-pressed=true]')?.textContent?.toLowerCase();
    return category&&['people','fantasy','companions'].includes(category)?'streamer-gallery-'+category:'streamer-avatar-gallery';
  }
  if(id.startsWith('processing-preset-')){
    const mode=id.slice('processing-preset-'.length);
    if(['create','edit','rename','delete'].includes(mode))return 'streamer-preset-'+mode;
  }
  return dialogs[id]?'streamer-'+dialogs[id]:null;
}
