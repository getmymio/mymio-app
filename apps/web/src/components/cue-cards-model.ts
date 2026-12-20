import {api} from '@/lib/api';
import type {QuickPollSettings} from './launchpad-types';

export type Cue = {id?: string; title: string; notes: string; script?: string; seconds: number | null; scene: string | null};
export type ShowSource = {scene:string; source:string};
export type ShowSetup = {
  intro: ShowSource | null; outro: ShowSource | null; name_graphic: ShowSource | null;
  intro_next_scene?: string | null; outro_next_scene?: string | null;
  board_id: string | null; polls: QuickPollSettings[]; checklist: string[]; switch_scenes: boolean;
};
export const emptyShowSetup:ShowSetup = {intro:null,outro:null,name_graphic:null,board_id:null,polls:[],checklist:[],switch_scenes:false};
export type CuePlan = {id?: string; title: string; cues: Cue[]; setup?: ShowSetup};
export type ChatQuestion = {id: string; user: string; text: string; platform: string | null; created_at: string};
export type PinnedQuestion = ChatQuestion & {answered: boolean; origin_id?: string | null};
export type CueRun = {
  plan_id: string; cue_id: string; started_at: string; scene_switching: boolean;
  scene_result: {status: 'switched' | 'failed' | 'pending'; message: string} | null;
};
export type CueSnapshot = {
  revision: number; plans: CuePlan[]; run: CueRun | null; questions: PinnedQuestion[];
  obs: {connected: boolean; scenes: string[]}; moderator_pins: boolean; server_time: string; saved_plan_id?: string; show_message?: string;
};
export type RunAction = 'start' | 'next' | 'previous' | 'restart' | 'end' | 'retry_scene' | 'reset_timer' | 'set_scene_switching';
export type ShowAction = 'intro' | 'outro' | 'show_graphic' | 'hide_graphic' | 'poll';

export const endpoint = '/api/cue-cards';
const commandHeaders = {'X-Mymio-Cue-Cards': '1'};

export function cueCommand(path: string, payload: Record<string, unknown>, signal: AbortSignal) {
  return api<CueSnapshot>(endpoint + path, {method:'POST', headers:commandHeaders, body:JSON.stringify(payload), signal});
}

export function deleteCuePlan(id: string, revision: number, signal: AbortSignal) {
  return api<CueSnapshot>(`${endpoint}/plans/${encodeURIComponent(id)}?revision=${revision}`, {method:'DELETE', headers:commandHeaders, signal});
}

export const emptyCue = (): Cue => ({title:'', notes:'', seconds:null, scene:null});

function starter(title: string, cues: [string, string, number?][]): CuePlan {
  return {title, cues:cues.map(([title,notes,seconds])=>({title,notes,seconds:seconds??null,scene:null}))};
}

export const cueTemplates = [
  {title:'Blank plan', description:'Start with your own segments.', build:()=>({title:'',cues:[emptyCue()]})},
  {title:'Gameplay', description:'Welcome, play, take a break, and wrap up.', build:()=>starter('Gameplay',[
    ['Welcome','Say hello, introduce the game, and tell viewers what you aim to do today.',180],
    ['First session','Share your goal for this segment. Check pinned chat questions between rounds.'],
    ['Break','Tell chat when you will be back.',300],
    ['Second session','Recap the last round and explain what is next.'],
    ['Wrap-up','Share your favourite moment, thank viewers, and mention your next stream.',180],
  ])},
  {title:'Interview', description:'Introduce a guest, guide the discussion, then take questions.', build:()=>starter('Interview',[
    ['Welcome and introduce the guest','Say who the guest is and what viewers will hear about.',180],
    ['Main conversation','Start with how the guest got involved. Follow up on one concrete story.',1200],
    ['Audience questions','Read selected questions from the pinned list. Let the guest finish each answer.',600],
    ['Close','Thank the guest and tell viewers where they can find their work.',120],
  ])},
  {title:'Community night', description:'Set expectations, run rounds, and thank everyone.', build:()=>starter('Community night',[
    ['Welcome and rules','Explain how to join and how player rotation works.',180],
    ['Round one','Call the first players and tell others when you will rotate.'],
    ['Changeover','Thank the last group and call the next players.',120],
    ['Round two','Remind newcomers how the session works.'],
    ['Wrap-up','Share a highlight, thank participants, and announce the next event.',180],
  ])},
];

export function timeText(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const tail = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2,'0')}:${tail}` : `${minutes}:${tail}`;
}
