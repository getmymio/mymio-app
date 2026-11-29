import type {TourContext} from './types';

export const creationNavigationSelectors='#add-voice-sources,.voice-import-tabs,.audio-review-source-choice,.audio-review-categories,.sandbox-option-tabs,.voice-package-modes';

/** Read the visible editor. A saved import can keep running after the user leaves this tab. */
export function activeAddVoiceSource(root:ParentNode){
  if(!root.querySelector('#voice-library-tab-create[aria-selected="true"]'))return null;
  return root.querySelector('#add-voice-sources [role="tab"][aria-selected="true"]')?.id.slice('voice-source-tab-'.length)??null;
}

const optionIds=['voice','reading','filters','persona','review','donor'];
const issues=['timing','words','artifacts','tone','expression','loudness','background','reactions','identity'];
const dialogGuides:Record<string,string>={
  'sandbox-persona-picker':'sandbox-character-browser',
  'sandbox-presets-dialog':'sandbox-processing-presets',
  'sandbox-examples-dialog':'sandbox-message-examples',
  'sandbox-overlay-options-dialog':'sandbox-overlay-appearance',
  'sandbox-inspection-dialog':'sandbox-analysis-receipt',
  'voice-generation-settings':'voices-generation-defaults',
  'processing-preset-create':'processing-preset-create',
  'processing-preset-edit':'processing-preset-edit',
  'processing-preset-rename':'processing-preset-rename',
};

export function creationDialogGuideId(id:string,root:ParentNode):string|null {
  if(id.startsWith('voice-listening-review-'))return 'voices-import-listening-check';
  if(id==='private-chant-arrangement'){
    const mode=root.querySelector<HTMLSelectElement>('select[data-guide-navigation="chant-arrangement"]')?.value;
    return mode&&['repeat','double','unison','response'].includes(mode)?'sandbox-chant-'+mode:null;
  }
  if(id==='sandbox-options-dialog'){
    const section=root.querySelector('.sandbox-option-tabs [aria-selected="true"]')?.id.replace('sandbox-option-','');
    return section&&optionIds.includes(section)?'sandbox-options-'+section:null;
  }
  if(id==='voice-packages')return root.querySelector('.voice-package-modes [data-guide-navigation="import"][aria-pressed="true"]')?'voices-package-import':'voices-package-export';
  return Object.hasOwn(dialogGuides,id)?dialogGuides[id]:null;
}

export function creationNavigationId({view,root,url}:TourContext):string|null {
  if(view==='sandbox')return root.querySelector('#sandbox-overlay-panel:not([hidden])')?'sandbox-overlay':null;
  if(view!=='voices')return null;
  const selectedSource=activeAddVoiceSource(root);
  if(selectedSource==='media'){
    const source=root.querySelector<HTMLElement>('#create-voices-from-video')?.dataset;
    if(source?.importKind==='upload')return 'voices-media-upload';
    return source?.guideChoice==='youtube'?'voices-media-youtube':null;
  }
  const tab=root.querySelector('#voice-library-sections [aria-selected="true"]')?.id;
  if(tab==='voice-library-tab-create'){
    if(url.hash==='#create-voice-profile')return 'voices-profile';
    if(selectedSource==='upload'||url.hash==='#voice-upload-source')return 'voices-upload-wav';
    if(url.hash==='#voice-record-source'||(selectedSource==='record'&&url.searchParams.get('source')==='record'))return 'voices-record-microphone';
    if(root.querySelector('#voice-library-tab-create')?.textContent?.startsWith('Edit voice'))return 'voices-edit';
  }
  if(tab==='voice-library-tab-review'){
    const category=root.querySelector<HTMLElement>('.audio-review-categories [data-guide-choice][aria-pressed="true"]')?.dataset.guideNavigation;
    if(category&&issues.includes(category))return 'voices-review-'+category;
    if(root.querySelector('.audio-review-source-choice [data-guide-navigation="preview"][aria-pressed="true"]'))return 'voices-review-preview';
    if(root.querySelector('.audio-review-source-choice [data-guide-choice="upload"][aria-pressed="true"]'))return 'voices-review-upload';
  }
  return null;
}
