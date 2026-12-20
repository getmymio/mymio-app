import type { Page, WebSocketRoute } from '@playwright/test';
import type {Profile as SavedProfile} from '../src/lib/api';
import {defaultAnalysis} from '../src/lib/donation-analysis';
import {defaultAppearance} from '../src/lib/streamer-defaults';
import {AUTO_GUIDES_KEY} from '../src/lib/tours/preferences';

export const HEART = 'http://127.0.0.1:8765';
type Profile=Pick<SavedProfile,'id'|'name'|'reference_id'|'checkpoint_id'|'speed'|'generation'>;
export const checkpoint = {
  id: 'omnivoice', name: 'OmniVoice', languages: ['English', 'Polish', 'German', 'French', 'Italian', 'Swedish', 'Spanish'],
  license: 'Apache-2.0', status: 'ready', source_url: 'https://huggingface.co/k2-fsa/OmniVoice', model: 'OmniVoice',
};
export const reference = {
  id: 'ref-test', name: 'My calm reference', transcript: 'A clear reference for this voice.',
  duration: 1, url: '/api/references/ref-test/audio',
};
export const appearance = {
  avatar: 'cat', visualizer: 'avatar', typography: 'kinetic', accent: '#ef957f',
  width: 720, align: 'center', font_size: 28, custom_assets: [],
};
export const liveSettings = { patterns: [], banned_words: [], filter_mode: 'scrub', special_char_mode: 'allow_all', special_characters: '', rules: [], default_profile_id: null };
export const bundledAddons = [
  {id: 'facecast-v1', name: 'Facecast V1', open_path: '/live/facecast/index.html', description: 'Track an avatar and add it to OBS.'},
  {id: 'facecast-v2', name: 'Facecast V2', open_path: '/live/facecast-v2/index.html', description: 'Build an illustrated avatar with reactions.'},
  {id: 'launchpad', name: 'Launchpad', open_path: '/live/launchpad/board/', description: 'Run shortcuts from a button board.'},
  {id: 'studio', name: 'Studio', open_path: '/studio/editor/', description: 'Edit clips and voiceovers.'},
].map(addon => ({
  ...addon,
  status: 'bundled',
  restart_required: false,
  open_available: true,
  message: null,
  version: null,
  repository: `https://github.com/getmymio/mymio-${addon.id}`,
  website: `https://getmymio.github.io/addons/#${addon.id}`,
}));

/** A real PCM container lets the browser exercise media loading without loading speech weights. */
export function silentWav(seconds = 1): Buffer {
  const rate = 24_000;
  const length = Math.round(seconds * rate) * 2;
  const wav = Buffer.alloc(44 + length);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + length, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(length, 40);
  return wav;
}

/** Keep unrelated workflow tests in a returning user's workspace. Onboarding tests
 * use the actual default by passing automaticGuides:true to mockHeart. */
export async function useManualScreenGuides(page: Page) {
  await page.addInitScript(key=>{
    if(localStorage.getItem(key)===null)localStorage.setItem(key,'off');
  },AUTO_GUIDES_KEY);
}

export async function offlineHeart(page: Page) {
  await useManualScreenGuides(page);
  await page.addInitScript(()=>localStorage.setItem('mymio:setup-wizard:v1','complete'));
  await page.addInitScript(()=>{try{if(localStorage.getItem('mymio-interface-mode')===null)localStorage.setItem('mymio-interface-mode','advanced');}catch{}});
  await page.route(`${HEART}/**`, route => route.abort('connectionrefused'));
  await page.routeWebSocket('ws://127.0.0.1:8765/**', socket => socket.close());
}

export type RecordedRequest = { path: string; body: Record<string, unknown> };

export async function mockHeart(page: Page, options: {interfaceMode?:'simple'|'advanced'|null;firstRun?:boolean;automaticGuides?:boolean} = {}) {
  if(!options.automaticGuides)await useManualScreenGuides(page);
  if(!options.firstRun)await page.addInitScript(()=>localStorage.setItem('mymio:setup-wizard:v1','complete'));
  if(options.interfaceMode!==null)await page.addInitScript(mode=>{try{if(localStorage.getItem('mymio-interface-mode')===null)localStorage.setItem('mymio-interface-mode',mode);}catch{}},options.interfaceMode??'advanced');
  const profiles: Profile[] = [];
  const requests: RecordedRequest[] = [];
  const sockets: WebSocketRoute[] = [];
  const references = [{ ...reference }];
  let referenceUploads = 0;
  const donations: Array<Record<string, unknown>> = [];
  const goals: Array<Record<string, unknown>> = [];
  let currentAppearance: Record<string, unknown> = { ...defaultAppearance, ...appearance };
  let currentSettings: Record<string, unknown> = { ...liveSettings };
  let processing = { requested_device: 'auto', cuda_enabled: false, effective_device: 'cpu', device: 'cpu', engine_available: true, training_available: false, cuda_available: false, mps_available: false, busy: false, message: null };
  const exportRequests=new Map<string,Record<string,unknown>>();
  await page.routeWebSocket('ws://127.0.0.1:8765/**', socket => { sockets.push(socket); });
  await page.routeWebSocket('ws://127.0.0.1:8765/api/observability/ws**',socket=>socket.send(JSON.stringify({type:'operations',data:{operations:[]}})));
  await page.route(`${HEART}/**`, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Mymio-Launchpad', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' };
    const json = (body: unknown, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    if (path.startsWith('/api/audio/') || path.endsWith('/audio')) {
      await route.fulfill({ headers, contentType: 'audio/wav', body: silentWav(path.includes('timeline-test') ? 4.25 : 1) }); return;
    }
    if (request.method() === 'GET') {
      if(path==='/api/streamer/widget'){
        const query=new URL(request.url()).searchParams;
        if(query.get('kind')==='goal')await json({goal:goals.find(g=>g.id===query.get('id'))??null});
        else if(query.get('kind')==='recent')await json({recent:null});
        else await json({currency:query.get('currency'),amount:0});
        return;
      }
      if(path==='/api/live/voice-readiness'){
        const fallback=currentSettings.default_profile_id;
        const rules=Array.isArray(currentSettings.rules)?currentSettings.rules:[];
        const ids=[...new Set([fallback,...rules.map(rule=>rule.profile_id)].filter(Boolean))];
        await json({default_profile_id:fallback??null,profile_ids:ids,issues:[]});return;
      }
      if(path.startsWith('/api/studio/export-requests/')){
        const request_id=path.split('/').at(-1)!;const job=exportRequests.get(request_id);await json({request_id,state:job?'accepted':'not_found',job:job??null});return;
      }
      const values: Record<string, unknown> = {
        '/api/settings/speech-backend':{requested:'pytorch',installed:false,available:false,supported_platform:true,hardware_available:false,state:'not_installed',message:'Optional Vulkan is not installed. PyTorch remains selected.',runtimes:{openvino:{prepared:false,available:false,selected_variant_id:null,variants:[],candidates:[],message:'No optimized CPU model is prepared in this browser fixture.'}}},
        '/api/speech-optimizations/openvino':{experimental:true,tools_ready:false,resources:{ready:false,issues:['The optional experiment is not prepared in this browser fixture.'],available_ram_bytes:0,required_ram_bytes:8589934592,free_disk_bytes:0,required_disk_bytes:10737418240},active:[],trials:[],calibration_prompts:{en:[],pl:[],sv:[],fr:[],it:[],es:[],de:[]},comparison_texts:{en:'',pl:'',sv:'',fr:'',it:'',es:'',de:''},source_url:'https://github.com/scottyeager/OmniVoice',packages:[],qualification:'No native experiment runs in browser fixtures.'},
        '/api/health': { status: 'ok', engine_available: true, device: 'cpu', training_available: false },
        '/api/fish-drama3/status': {available:false,installed:false,supported_platform:true,can_install:true,message:'Fish Audio Drama 3 is optional.',download_bytes:17_100_000_000,backend:null,installed_local_weights:false},
        '/api/extensions': {extensions: bundledAddons},
        '/api/observability/settings': {show_live_logs:false,record_history:true},
        '/api/processing-presets': {presets:[],active:null,current:{language:'auto',profile_id:null,routing:true,analysis:defaultAnalysis,filters:currentSettings,review:{mode:'off',model_id:null},expression:{enabled:false,model_selection:'auto',model_id:'qwen3-0.6b-q8',donation_language:'auto',max_segments:4,timeout_seconds:8},speech:{mode:'natural',quality:'profile',speed:null,generation:null},appearance:currentAppearance,mapped_appearance:true,display_seconds:8}},
        '/api/settings/processing': processing,
        '/api/live/playback/source': {enabled:false,source_token:null},
        '/api/settings/model-memory': {settings:{speech_mode:'auto',ai_mode:'auto',idle_minutes:5,ai_cpu_threads:0},speech:{loaded:false,busy:false,checkpoint_id:null},ai:{model_loaded:false,busy:false,model_id:null,worker_running:false},busy:false,cpu_count:8},
        '/api/speech-expression/settings': {enabled:true,model_selection:'auto',model_id:'qwen3-0.6b-q8',donation_language:'auto',max_segments:4,timeout_seconds:8},
        '/api/speech-expression/status': {enabled:true,available:false,model_id:null,model_name:null,message:'The delivery planner is not installed in this browser fixture; neutral delivery remains available.'},
        '/api/speech-expression/models': [],
        '/api/checkpoints': [checkpoint], '/api/references': references, '/api/profiles': profiles,
        '/api/catalog': { models: [{ ...checkpoint, repo: 'SWivid/F5-TTS', filename: 'F5TTS_v1_Base/model_1250000.safetensors', vocab_filename: 'F5TTS_v1_Base/vocab.txt', availability: 'ready', downloadable: true, size_bytes: 1340000000, revision: '1234567890123456789012345678901234567890', requirements: { architecture: 'F5TTS_v1_Base', vocabulary: 'F5TTS_v1_Base/vocab.txt', vocoder: 'Vocos 24 kHz', config: 'Built-in F5TTS_v1_Base.yaml' } }], languages: [{ id: 'en', name: 'English', model_count: 1, downloadable_count: 0, installed_count: 1, favorite: true }, { id: 'zh', name: 'Chinese', model_count: 1, downloadable_count: 0, installed_count: 1, favorite: false }], discovery: { status: 'ready', updated_at: '2026-11-04T12:00:00Z', repo_count: 1, variant_count: 1, coverage: 'Browser fixture catalog.', truncated: false, errors: [] }, refresh_job: null },
        '/api/jobs': [], '/api/donations': donations, '/api/live/appearance': currentAppearance, '/api/live/settings': currentSettings, '/api/live/sounds': [],
        '/api/live/queue': {settings:{paused:false,display_seconds:8,cooldown_seconds:2,review_mode:'llm',max_pending:100},items:[],active:null,counts:{reviewing:0,held:0,queued:0,delivering:0,rejected:0,delivered:0,failed:0},classifier:{available:false,message:'No review model is configured in this fixture.'}},
        '/api/training/datasets': [],
        '/api/streamer/goals': goals,
        '/api/streamer/dashboard': { period: 'retained_history', include_test: new URL(request.url()).searchParams.get('include_test') === 'true', donation_count: 0, totals: [], today_totals: [], today_timezone: 'UTC', today_date: new Date().toISOString().slice(0, 10), recent: donations.filter(item => !item.is_test || new URL(request.url()).searchParams.get('include_test') === 'true').slice().reverse(), goals },
        '/api/obs/status':{status:'disconnected',message:'Connect to OBS to use scene rules.',scene:null,scenes:[],host:'127.0.0.1',port:4455,settings:{enabled:false,disconnected_behavior:'continue',rules:[]},revision:0,policy:{paused:false,message:null}},
        '/api/streamer/intelligence/context':{settings:{enabled:false,game:'',topic:'',notes:'',include_recent:true,recent_limit:4},revision:0,recent_messages:[]},
        '/api/streamer/intelligence/viewers':{settings:{enabled:false,auto_remember:true},revision:0,viewers:[],limit:500,forgotten_count:0},
        '/api/integrations': ['streamelements', 'streamlabs'].map(provider => ({ provider, status: 'disconnected', message: 'Not connected. Enter your provider token to receive donations.', token_configured: false, credentials_persisted: false, dependencies_available: true, connected_at: null, last_event_at: null, accepted: 0, blocked: 0, duplicates: 0, dropped: 0, invalid: 0 })),
        '/api/donation-webhooks': {port:8772,listener:'stopped',message:'Webhook receiver is off.',providers:['kofi','buymeacoffee','fourthwall','streampay','tipped'].map(id=>({id,enabled:false,status:'disabled',test_mode:false,last_event_at:null,last_test_at:null,public_url:null}))},
      };
      await json(values[path] ?? { detail: `Unexpected test request: ${path}` }, path in values ? 200 : 404);
      return;
    }
    if (path === '/api/references') {
      requests.push({ path, body: { multipart: request.postData() } });
      referenceUploads++;
      const uploaded = { ...reference, id: referenceUploads === 1 ? 'ref-uploaded' : `ref-uploaded-${referenceUploads}`, name: 'Uploaded narrator' };
      references.push(uploaded); await json(uploaded); return;
    }
    if (path.startsWith('/api/streamer/goals/') && request.method() === 'DELETE') {
      const id = path.split('/').at(-1);
      const index = goals.findIndex(item => item.id === id);
      if (index >= 0) goals.splice(index, 1);
      requests.push({ path, body: { method: 'DELETE' } });
      await json({ id, deleted: true }); return;
    }
    if(path==='/api/studio/export'){
      const multipart=request.postDataBuffer()?.toString()??'',request_id=multipart.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1];
      if(!request_id){await json({detail:'A request reference is required by this fixture.'},422);return;}
      let job=exportRequests.get(request_id);if(!job){job={id:`export-${exportRequests.size+1}`,kind:'video_export',request_id,status:'complete',progress:100,message:'Your voiceover video is ready.',eta_seconds:null,result:{video_url:'/api/studio/exports/fixture'}};exportRequests.set(request_id,job);requests.push({path,body:{request_id,multipart}});}
      await json(job,202);return;
    }
    const body = request.postDataJSON() as Record<string, unknown>;
    requests.push({ path, body });
    if (path === '/api/settings/processing') {
      const device = body.requested_device;
      if (device !== 'auto' && device !== 'cpu') { await json({ detail: 'This processing device is unavailable in the browser fixture.' }, 422); return; }
      processing = { ...processing, requested_device: device, cuda_enabled: false, effective_device: 'cpu', device: 'cpu', training_available: false };
      await json(processing); return;
    }
    if (path === '/api/moderation/preview') { await json({ text: body.text, changed: false, blocked: false, message: null }); return; }
    if (path === '/api/streamer/goals') {
      const goal = { ...body, id: `goal-${goals.length + 1}`, current_amount: 0, active: body.active ?? true, include_test: body.include_test ?? false, created_at: new Date().toISOString() };
      goals.push(goal); await json(goal, 201); return;
    }
    if (path.startsWith('/api/streamer/goals/') && request.method() === 'PATCH') {
      const goal = goals.find(item => item.id === path.split('/').at(-1));
      if (!goal) { await json({ detail: 'Goal not found.' }, 404); return; }
      Object.assign(goal, body); await json(goal); return;
    }
    if (path === '/api/profiles') {
      const profile = { ...body, id: `voice-${profiles.length + 1}` } as Profile;
      profiles.push(profile); await json(profile); return;
    }
    if (path === '/api/synthesize') {
      await json({ id: 'speech-test', audio_url: '/api/audio/speech-test.wav', duration: 1, sample_rate: 24_000 }); return;
    }
    if (path === '/api/timeline') {
      const source = body.blocks as Array<{ id: string; text: string }>;
      const timings = source.map((block, index) => ({ ...block, start: index === 0 ? 0 : 1.75, end: index === 0 ? 1.75 : 4.25 }));
      await json({ id: 'timeline-test', audio_url: '/api/audio/timeline-test.wav', duration: 4.25, sample_rate: 24_000, blocks: timings, srt_url: '/api/audio/timeline-test.srt', vtt_url: '/api/audio/timeline-test.vtt' }); return;
    }
    if (path === '/api/live/settings') { currentSettings = body; await json(body); return; }
    if (path === '/api/live/appearance') { currentAppearance = body; await json(body); return; }
    if (path === '/api/donations') {
      const donation = { ...body, id: 'donation-test', created_at: '2026-11-03T12:00:00Z' };
      donations.push(donation);
      for (const socket of sockets) socket.send(JSON.stringify({ type: 'donation', donation }));
      await json(donation); return;
    }
    await json({ detail: `Unexpected test request: ${path}` }, 404);
  });
  return { requests, profiles, sockets, donations, goals };
}
