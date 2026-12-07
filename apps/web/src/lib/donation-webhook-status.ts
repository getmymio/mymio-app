import {streamControlApi} from './stream-control-api';

export type WebhookProvider='kofi'|'buymeacoffee'|'fourthwall'|'streampay'|'tipped';
export type WebhookConnection={
  id:WebhookProvider;
  enabled:boolean;
  status:'disabled'|'waiting'|'ready';
  test_mode:boolean;
  last_event_at:string|null;
  last_test_at:string|null;
  public_url:string|null;
};
export type WebhookStatus={
  port:number;
  listener:'stopped'|'listening'|'error';
  message:string;
  providers:WebhookConnection[];
};

export const donationWebhookHeaders={'X-Mymio-Launchpad':'1'};
export const donationWebhookPath='/api/donation-webhooks';
export const readDonationWebhooks=(signal?:AbortSignal)=>streamControlApi<WebhookStatus>(
  donationWebhookPath,{headers:donationWebhookHeaders,signal}
);

export function readyDonationWebhooks(status:WebhookStatus|null){
  if(status?.listener!=='listening')return 0;
  return status.providers.filter(row=>row.enabled&&!row.test_mode&&(row.status==='ready'||row.last_test_at)).length;
}
