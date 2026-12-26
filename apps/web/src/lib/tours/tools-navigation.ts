import type {TourContext} from './types';

const dialogs:Record<string,string>={
  'catalog-language-picker':'models-browse-languages',
  'catalog-model-link':'models-add-link',
  'catalog-tools':'models-catalog-tools',
  'catalog-model-details':'models-weight-details',
  'studio-clip-farm':'studio-clip-farm',
  'studio-project-settings':'studio-project-settings',
  'studio-speaking-styles':'studio-speaking-styles',
};

export const toolsNavigationSelectors='.training-entry-routes,.training-recordings-flow[data-guide-navigation],.training-aligned-route,.catalog-filters,.studio-workflow';

export function toolsDialogGuideId(id:string,_root:ParentNode):string|null{
  return Object.hasOwn(dialogs,id)?dialogs[id]:null;
}

/** Additional named destinations inside already mounted workspace tabs. Ordinary
 * model/language choices, editing a transcript and log updates never change these IDs. */
export function toolsVisit(ctx:TourContext):string|null{
  const {root,advanced,view,url}=ctx;
  if(view==='studio'){
    const room=root.querySelector('.studio-room-tabs')?.getAttribute('data-room');
    if(room&&room!=='voiceover')return null;
    const selection=root.querySelector('.studio-task-tabs [aria-selected="true"]')?.id;
    const hash=url.hash.slice(1);
    if(selection==='studio-task-edit'){
      if(hash==='studio-script-editor')return 'studio-script-editor';
      if(hash==='studio-project-voice')return 'studio-choose-project-voice';
      if(hash==='studio-simple-generate'&&!advanced)return 'studio-generate-voiceover';
      if(hash==='studio-quick-test'&&advanced)return 'studio-quick-test';
      if(hash==='studio-compile'&&advanced)return 'studio-compile-timeline';
    }
    if(selection==='studio-task-output'&&hash==='studio-video-preview'&&(advanced||root.querySelector('#studio-video-preview video')))return 'studio-picture-preview';
    return null;
  }
  if(!advanced||(view!=='models'&&view!=='training'))return null;
  const tab=root.querySelector('.voice-model-tabs [aria-selected="true"]')?.id;
  if(tab==='voice-model-tab-models'&&url.hash!=='#word-timing'){
    const filter=root.querySelector('.catalog-filters')?.getAttribute('data-guide-destination');
    if(filter&&['all','usable','installed','downloadable','review','unavailable'].includes(filter))return 'models-availability-'+filter;
  }
  if(tab==='voice-model-tab-training'){
    const dataset=root.querySelector('#voice-model-panel-training .training-recordings-flow');
    if(dataset?.getAttribute('data-guide-destination')==='import'&&dataset.querySelector('.training-aligned-route[open]'))return 'training-aligned-import';
    if(dataset?.querySelector('[data-guide-entry="upload"][aria-pressed="true"]'))return 'training-upload';
    if(dataset?.getAttribute('data-guide-destination')==='entry'&&dataset.querySelector('[data-guide-entry="record"][aria-pressed="true"]'))return 'training-record';
  }
  return null;
}
