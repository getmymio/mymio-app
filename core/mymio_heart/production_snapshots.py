"""Review and restore selected scene visibility and mix settings on the desktop."""
from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from .production_readiness import obs_read, workstation
from .storage import new_id
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/production/snapshots', tags=['Show snapshots'])
KEY = 'production_show_snapshots'


class Create(Strict):
    name: str = Field(min_length=1,max_length=80)


class Restore(Strict):
    compare_token: str = Field(pattern=r'^[a-f0-9]{64}$')


def saved(state):
    return state.store.data.get(KEY,[])


def get(state,identifier):
    row = next((value for value in saved(state) if value['id']==identifier),None)
    if not row:
        raise HTTPException(404,'This show snapshot is no longer available.')
    return row


def digest(data):
    return hashlib.sha256(json.dumps(data,sort_keys=True,ensure_ascii=False).encode()).hexdigest()


async def capture(obs,socket,scene=None):
    program, collection, profile = await asyncio.gather(obs_read(obs,socket,'GetCurrentProgramScene'),
        obs_read(obs,socket,'GetSceneCollectionList'),obs_read(obs,socket,'GetProfileList'))
    scope = [collection.get('currentSceneCollectionName'),profile.get('currentProfileName')]
    scene = scene or program.get('currentProgramSceneName')
    if not scene or not all(isinstance(part,str) and part for part in scope):
        raise HTTPException(409, 'OBS could not identify the active scene, collection and profile.')
    response,inputs = await asyncio.gather(obs_read(obs,socket,'GetSceneItemList',{'sceneName':scene}),obs_read(obs,socket,'GetInputList'))
    visibility = [{'id':item['sceneItemId'],'name':item['sourceName'],'uuid':item.get('sourceUuid'),
                   'enabled':item['sceneItemEnabled']} for item in response.get('sceneItems',[])
                  if type(item.get('sceneItemId')) is int and type(item.get('sceneItemEnabled')) is bool][:60]
    names = sorted((row for row in inputs.get('inputs',[]) if row.get('inputName')),key=lambda row:row['inputName'])[:35]

    async def input_mix(row):
        query = {'inputName':row['inputName']}
        volume, muted = await asyncio.gather(obs_read(obs,socket,'GetInputVolume',query),
            obs_read(obs,socket,'GetInputMute',query),return_exceptions=True)
        if not isinstance(volume,dict) or not isinstance(muted,dict):
            return None
        mul, mute = volume.get('inputVolumeMul'),muted.get('inputMuted')
        if type(mul) in (int,float) and 0<=mul<=20 and type(mute) is bool:
            return {'name':row['inputName'],'uuid':row.get('inputUuid'),'volume':round(mul,6),'muted':mute}
        return None

    # Limit in-flight OBS requests for collections with lots of inputs.
    rows = []
    for start in range(0,len(names),6):
        rows.extend(item for item in await asyncio.gather(*(input_mix(row) for row in names[start:start+6])) if item)
    return {'scope':scope,'scene':scene,'items':sorted(visibility,key=lambda row:row['id']),'audio':rows}


def differences(snapshot,current):
    if snapshot['scope']!=current['scope']:
        raise HTTPException(409, 'Switch OBS to the snapshot’s original collection and profile.')
    result = []
    for kind,key in (('items','id'),('audio','name')):
        available = {row[key]:row for row in current[kind]}
        for row in snapshot[kind]:
            now = available.get(row[key])
            if not now or now['name']!=row['name'] or row.get('uuid')!=now.get('uuid'):
                result.append({'kind':kind,'name':row['name'],'state':'missing','before':None,'after':None})
            elif now != row:
                result.append({'kind':kind,'name':row['name'],'state':'change','before':now,'after':row})
    return result


@router.get('')
async def list_snapshots(request: Request):
    return [{key:row[key] for key in ('id','name','time','scene','scope')} for row in saved(workstation(request))]


@router.post('')
async def save_snapshot(value: Create,request: Request):
    state = workstation(request,True)
    obs = state.obs
    name = value.name.strip()
    if not name:
        raise HTTPException(422,'Give this snapshot a name.')
    async with obs.commands:
        socket = obs._connected_socket()
        data = await capture(obs,socket)
        row = {**data,'id':new_id(),'name':name,'time':datetime.now(timezone.utc).isoformat()}
        with state.store.lock:
            if len(saved(state))>=20:
                raise HTTPException(409,'Remove a saved snapshot to make room for another.')
            commit(state.store,**{KEY:[*saved(state),row]})
    return {key:row[key] for key in ('id','name','time','scene','scope')}


@router.get('/{identifier}/compare')
async def compare(identifier: str,request: Request):
    state = workstation(request)
    row = get(state,identifier)
    obs = state.obs
    socket = obs._connected_socket()
    live, recorded, current = await asyncio.gather(obs_read(obs,socket,'GetStreamStatus'),obs_read(obs,socket,'GetRecordStatus'),
                                                   capture(obs,socket,row['scene']))
    privacy = getattr(state,'obs_audio_mixer',None)
    return {'changes':differences(row,current),'compare_token':digest(current),
            'can_restore':live.get('outputActive') is False and recorded.get('outputActive') is False
                          and not (privacy and privacy.privacy_active)}


@router.post('/{identifier}/restore')
async def restore(identifier: str,value: Restore,request: Request):
    state = workstation(request,True)
    row = get(state,identifier)
    obs = state.obs
    async with obs.commands:
        privacy = getattr(state,'obs_audio_mixer',None)
        if privacy and privacy.privacy_active:
            raise HTTPException(409,'End Privacy Shield before restoring a snapshot.')
        socket = obs._connected_socket()
        live,record = await asyncio.gather(obs_read(obs,socket,'GetStreamStatus'),obs_read(obs,socket,'GetRecordStatus'))
        if live.get('outputActive') is not False or record.get('outputActive') is not False:
            raise HTTPException(409,'Stop streaming and recording before restoring a snapshot.')
        current = await capture(obs,socket,row['scene'])
        if digest(current)!=value.compare_token:
            raise HTTPException(409,'OBS changed after the comparison. Review it again before restoring.')
        changes = differences(row,current)
        results = []
        for change in changes:
            status = change['state']
            if status=='change':
                before,after = change['before'],change['after']
                try:
                    if change['kind']=='items':
                        await obs_read(obs,socket,'SetSceneItemEnabled',{'sceneName':row['scene'],'sceneItemId':after['id'],
                                                                    'sceneItemEnabled':after['enabled']})
                    else:
                        query = {'inputUuid':after['uuid']} if after['uuid'] else {'inputName':after['name']}
                        if before['volume']!=after['volume']:
                            await obs_read(obs,socket,'SetInputVolume',{**query,'inputVolumeMul':after['volume']})
                        if before['muted']!=after['muted']:
                            await obs_read(obs,socket,'SetInputMute',{**query,'inputMuted':after['muted']})
                    status = 'restored'
                except HTTPException:
                    status = 'check OBS'
            results.append({'name':change['name'],'state':status})
    return {'results':results}


@router.delete('/{identifier}')
async def delete_snapshot(identifier: str,request: Request):
    state = workstation(request,True)
    with state.store.lock:
        get(state,identifier)
        commit(state.store,**{KEY:[row for row in saved(state) if row['id']!=identifier]})
    return {'removed':True}
