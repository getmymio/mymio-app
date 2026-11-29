import type { Page } from '@playwright/test';
import type { CatalogModel, ModelCatalog } from '../src/lib/model-catalog';
import type { Job } from '../src/lib/api';
import { HEART, mockHeart } from './heart-fixture';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
export function catalogWeight(id: string, name: string, language: string, code: string, patch: Partial<CatalogModel> = {}): CatalogModel {
  return { id, name, languages: [language], language_codes: [code], license: 'MIT', model: 'OmniVoice', status: 'available', source_url: `https://huggingface.co/community/${code}-voice`, repo: `community/${code}-voice`, filename: `${id}.safetensors`, vocab_filename: 'tokenizer.json', revision: '7a5c29f44ef12a6d0ff4e862ab004028db55adcf', size_bytes: 1_200_000_000, availability: 'downloadable', downloadable: true, reason: 'Verified compatible weights, vocabulary and configuration.', requirements: { architecture: 'OmniVoice', vocabulary: 'tokenizer.json', vocoder: 'audio_tokenizer/', config: 'config.json' }, ...patch };
}
export async function mockModelCatalog(page: Page) {
  await mockHeart(page);
  const models = [
    catalogWeight('omnivoice', 'OmniVoice', 'English', 'en', { repo: 'SWivid/F5-TTS', status: 'ready', availability: 'ready', downloadable: false, filename: 'model_1250000.safetensors' }),
    catalogWeight('english-fp16', 'English FP16 weights', 'English', 'en', { repo: 'SWivid/F5-TTS', filename: 'model_fp16.safetensors', size_bytes: 600_000_000 }),
    catalogWeight('french-base', 'French base weights', 'French', 'fr', { filename: 'french_base.safetensors', license: 'CC-BY-4.0' }),
    catalogWeight('french-legacy', 'French legacy weights', 'French', 'fr', { availability: 'unverified', downloadable: false, verifiable:true, filename: 'legacy/model.pt', model: 'Unknown', reason: 'Matching vocabulary and architecture have not been verified.', requirements: { architecture: 'Unknown', vocabulary: null, vocoder: 'Unknown', config: 'Unknown' }, size_bytes: null, license: 'Not specified' }),
    catalogWeight('polish-base', 'Polish base weights', 'Polish', 'pl'),
    catalogWeight('german-review', 'German community candidate', 'German', 'de', { availability: 'unverified', downloadable: false, verifiable:true, reason: 'The model card does not identify a matching tokenizer.', license_notes: 'Review the model card before commercial use.' }),
    catalogWeight('italian-base', 'Italian base weights', 'Italian', 'it'),
    catalogWeight('swedish-missing', 'Swedish removed weights', 'Swedish', 'sv', { availability: 'unavailable', downloadable: false, reason: 'The indexed weight file is no longer available.' }),
    catalogWeight('spanish-gated', 'Spanish gated weights', 'Spanish', 'es', { availability: 'gated', downloadable: false, reason: 'The repository requires access approval.' }),
    catalogWeight('japanese-unsupported', 'Japanese different architecture', 'Japanese', 'ja', { availability: 'unsupported', downloadable: false, model: 'OtherTTS', reason: 'This architecture is not supported by the OmniVoice runtime.' }),
    catalogWeight('arabic-candidate', 'Arabic candidate weights', 'Arabic', 'ar', { availability: 'unverified', downloadable: false, verifiable:true, reason: 'The source does not provide a matching configuration.' }),
  ];
  const favorites = new Set(['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']);
  const languages = [...new Set(models.flatMap(model => model.language_codes ?? []))].map(id => {
    const members = models.filter(model => model.language_codes?.includes(id));
    return { id, name: members[0].languages[0], model_count: members.length, downloadable_count: members.filter(model => model.downloadable).length, installed_count: members.filter(model => model.status === 'ready').length, favorite: favorites.has(id) };
  });
  const catalog: ModelCatalog = { models, languages, discovery: { status: 'ready', updated_at: '2026-11-04T12:00:00Z', repo_count: 9, variant_count: models.length, coverage: 'Public Hugging Face OmniVoice package discovery. This is not every public speech model.', truncated: false, errors: [] }, refresh_job: null };
  const jobs: Job[] = [], downloads: string[] = [], refreshes: number[] = [],verifications:string[][]=[];
  const control = { refreshError: '', catalogError: '',verificationError:'', healthOffline: false };
  await page.route(`${HEART}/api/health`, async route => { if (control.healthOffline) await route.abort('connectionrefused'); else await route.fallback(); });
  await page.route(`${HEART}/api/checkpoints`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(catalog.models.filter(model => model.status === 'ready' || model.downloadable)) }));
  await page.route(`${HEART}/api/jobs`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(jobs) }));
  await page.route(`${HEART}/api/catalog`, async route => {
    await route.fulfill({ status: control.catalogError ? 503 : 200, headers, contentType: 'application/json', body: JSON.stringify(control.catalogError ? { detail: control.catalogError } : catalog) });
  });
  await page.route(`${HEART}/api/catalog/refresh`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    refreshes.push(refreshes.length + 1);
    if (control.refreshError) { await route.fulfill({ status: 503, headers, contentType: 'application/json', body: JSON.stringify({ detail: control.refreshError }) }); return; }
    catalog.refresh_job = { id: `catalog-${refreshes.length}`, kind: 'catalog:refresh', status: 'running', progress: null, eta_seconds: null, message: 'Checking the next public index page.', result: null };
    await route.fulfill({ status: 202, headers, contentType: 'application/json', body: JSON.stringify(catalog.refresh_job) });
  });
  await page.route(`${HEART}/api/catalog/verify`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataJSON();verifications.push(body.checkpoint_ids);
    if(control.verificationError){await route.fulfill({status:503,headers,contentType:'application/json',body:JSON.stringify({detail:control.verificationError})});return;}
    catalog.verification_job={id:`verify-${verifications.length}`,kind:'catalog:verify',status:'running',progress:0,eta_seconds:null,message:'Checking source configuration and required files. No weights will be downloaded.',result:null};
    jobs.push(catalog.verification_job);
    await route.fulfill({status:202,headers,contentType:'application/json',body:JSON.stringify(catalog.verification_job)});
  });
  await page.route(`${HEART}/api/checkpoints/*/download`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]); downloads.push(id);
    const job: Job = { id: `download-${downloads.length}`, kind: `download:${id}`, status: 'queued', progress: 0, eta_seconds: null, message: 'The verified model files are queued.', result: null };
    jobs.push(job);
    await route.fulfill({ status: 202, headers, contentType: 'application/json', body: JSON.stringify(job) });
  });
  return { catalog, jobs, downloads, refreshes,verifications, control };
}
