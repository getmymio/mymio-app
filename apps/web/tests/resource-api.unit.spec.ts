import {test,expect} from '@playwright/test';
import {api} from '../src/lib/api';

let original:typeof fetch;
let request:RequestInit|undefined;
test.beforeEach(()=>{original=globalThis.fetch;globalThis.fetch=async(_url,init)=>{request=init;return new Response(JSON.stringify({ok:true}),{headers:{'Content-Type':'application/json'}});};});
test.afterEach(()=>{globalThis.fetch=original;});

test('read-only requests omit the redundant JSON Content-Type that triggers cross-origin preflight',async()=>{
  expect(await api('/api/health')).toEqual({ok:true});expect(new Headers(request?.headers).has('Content-Type')).toBe(false);
});
test('JSON mutations keep their body, method and content type',async()=>{
  await api('/api/settings',{method:'PUT',body:'{"enabled":true}'});
  expect(request?.method).toBe('PUT');expect(request?.body).toBe('{"enabled":true}');expect(new Headers(request?.headers).get('Content-Type')).toBe('application/json');
});
for(const kind of ['Headers','tuples'] as const)test(`${kind} headers retain explicit caller values`,async()=>{
  const values:[string,string][]=[['Accept','application/problem+json'],['X-Request-ID','resource-test']];
  await api('/api/health',{headers:kind==='Headers'?new Headers(values):values});
  expect(new Headers(request?.headers).get('X-Request-ID')).toBe('resource-test');expect(new Headers(request?.headers).get('Accept')).toBe('application/problem+json');
});
test('multipart uploads let the browser supply the correct boundary',async()=>{
  const body=new FormData();body.set('name','Mój głos');await api('/api/references',{method:'POST',body});
  expect(request?.body).toBe(body);expect(new Headers(request?.headers).has('Content-Type')).toBe(false);
});
