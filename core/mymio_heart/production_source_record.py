"""Manage optional Source Record filters and match their takes to an OBS recording."""
from __future__ import annotations

import asyncio
import os
import shutil
import time
from datetime import datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, model_validator

from .obs import OBSRequestRejected
from .observability import observe
from .production_readiness import obs_read, workstation
from .request_receipts import owned_thread
from .show_highlights import _timeline
from .storage import new_id
from .stream_intelligence import Strict, commit
from .studio_obs import identify_recording, import_obs_media
from .studio_video import get_source


router = APIRouter(prefix='/api/production/source-records', tags=['Clean source recordings'])
FILTER = 'source_record_filter'
MANAGED = 'mymio_source_recording_inputs'
SHOWS = 'mymio_source_recording_shows'
PROFILES = 'mymio_source_recording_profiles'
MANUAL = 'mymio_source_recording_manual_take'
VIDEO_INPUTS = {'dshow_input','av_capture_input','v4l2_input','screen_capture','display_capture','monitor_capture',
                'window_capture','game_capture','xshm_input','xcomposite_input','pipewire-screen-capture-source',
                'pipewire-window-capture-source','decklink-input','wasapi_process_output_capture_video'}


class ArmSources(Strict):
    sources: list[str] = Field(max_length=3)
    collection: str = Field(min_length=1,max_length=256)
    track: int = Field(default=0, ge=0, le=6)
    mode: Literal['program', 'manual'] = 'program'

    @model_validator(mode='after')
    def distinct_sources(self):
        if len(set(self.sources)) != len(self.sources):
            raise ValueError('Choose each scene or source once.')
        return self


class RecordingProfile(ArmSources):
    name: str = Field(min_length=1, max_length=64)


class Scope(Strict):
    collection: str = Field(min_length=1, max_length=256)


def input_key(row):
    return row.get('inputUuid') or row.get('inputName')


class SourceRecords:
    def __init__(self,state):
        self.state = state
        self.active = None
        self.lock = asyncio.Lock()
        self.program_links = {}

    @property
    def store(self):
        return self.state.store

    @property
    def root(self):
        return self.store.root / 'obs-source-recordings'

    def managed(self):
        return self.store.data.get(MANAGED,{})

    def shows(self):
        return self.store.data.get(SHOWS,[])

    async def configured(self,obs,socket):
        current, choices, scenes = await asyncio.gather(obs_read(obs,socket,'GetSceneCollectionList'),
                                                         obs_read(obs,socket,'GetInputList'), obs_read(obs,socket,'GetSceneList'))
        collection = current.get('currentSceneCollectionName')
        if not isinstance(collection,str) or not collection:
            raise HTTPException(409, 'OBS did not identify this scene collection.')
        inputs = {input_key(row):{'name':row['inputName'],'kind':'source'} for row in choices.get('inputs',[]) if isinstance(row.get('inputName'),str)
                  and row.get('unversionedInputKind',row.get('inputKind')) in VIDEO_INPUTS}
        inputs.update({f"scene:{row.get('sceneUuid') or row['sceneName']}":{'name':row['sceneName'],'kind':'scene'}
                       for row in scenes.get('scenes',[]) if isinstance(row.get('sceneName'),str) and row['sceneName']})
        return collection, inputs

    async def snapshot(self,discover=False):
        obs = self.state.obs
        metadata = {'available':None,'collection':None,'choices':[],'armed':[],'recording':bool(self.active),
                    'shows':self.shows()[-12:],'free_bytes':shutil.disk_usage(self.store.root).free,
                    'manual':self.manual_status(),'profiles':[],'track':0,'mode':'program'}
        if obs.status != 'connected' or getattr(obs,'host','127.0.0.1') not in ('localhost','127.0.0.1','::1'):
            return {**metadata,'message':'Connect OBS on this computer to arm separate video sources.'}
        if not discover:
            return metadata
        socket = obs._connected_socket()
        (collection,inputs),record = await asyncio.gather(self.configured(obs,socket),obs_read(obs,socket,'GetRecordStatus'))
        try:
            await obs_read(obs,socket,'GetSourceFilterDefaultSettings',{'filterKind':FILTER})
            available = True
        except OBSRequestRejected:
            available = False
        current = self.managed().get(collection,{})
        first = next(iter(current.values()), {})
        profiles = self.store.data.get(PROFILES,{}).get(collection,[])
        return {**metadata,'available':available,'collection':collection,'recording':record.get('outputActive') is True,
                'choices':[{'id':key,**row} for key,row in inputs.items()],'armed':list(current),
                'profiles':profiles,'track':first.get('track',0),'mode':first.get('mode','program'),
                'mixed':len({(row.get('mode','program'),row.get('track',0)) for row in current.values()})>1}

    def manual_status(self):
        running = self.store.data.get(MANUAL)
        return {key:running[key] for key in ('collection','start','end','phase','names') if key in running} if running else None

    async def change_profile(self, value, *, delete=False):
        obs = self.state.obs
        async with obs.commands:
            collection, inputs = await self.configured(obs,obs._connected_socket())
            if value.collection != collection:
                raise HTTPException(409, 'The OBS scene collection changed. Refresh it and try again.')
            name = value.name.strip()
            if not name or not delete and (not value.sources or not set(value.sources) <= inputs.keys()):
                raise HTTPException(422, 'Enter a profile name and select one or more available scenes or sources.')
            with self.store.lock:
                profiles = dict(self.store.data.get(PROFILES,{}))
                entries = [row for row in profiles.get(collection,[]) if row['name'].casefold() != name.casefold()]
                if not delete:
                    if len(entries) >= 20:
                        raise HTTPException(409, 'Remove a recording profile before saving another.')
                    entries.append({**value.model_dump(exclude={'collection'}),'name':name})
                profiles[collection] = entries
                commit(self.store,**{PROFILES:profiles})
                return entries

    async def arm(self,value):
        obs = self.state.obs
        if getattr(obs,'host','127.0.0.1') not in ('localhost','127.0.0.1','::1'):
            raise HTTPException(409, 'Separate files must be stored on the Mymio computer.')
        async with self.lock,obs.commands:
            socket = obs._connected_socket()
            collection, inputs = await self.configured(obs,socket)
            if collection != value.collection or any(key not in inputs for key in value.sources):
                raise HTTPException(409, 'The OBS sources changed. Refresh the list and try again.')
            if self.manual_status():
                raise HTTPException(409, 'Finish the separate recording before changing the capture selection.')
            record, stream = await asyncio.gather(obs_read(obs,socket,'GetRecordStatus'),obs_read(obs,socket,'GetStreamStatus'))
            if record.get('outputActive') is not False or stream.get('outputActive') is not False or stream.get('outputReconnecting') is True:
                raise HTTPException(409, 'Stop the stream and recording before changing separate video sources.')
            try:
                await obs_read(obs,socket,'GetSourceFilterDefaultSettings',{'filterKind':FILTER})
            except OBSRequestRejected:
                raise HTTPException(409, 'Install Source Record in OBS and restart OBS before arming sources.') from None
            if value.sources and shutil.disk_usage(self.store.root).free <= 0:
                raise HTTPException(507, 'The Mymio data drive is full. Free space to record separate sources.')
            prior = dict(self.managed().get(collection,{}))
            changed = dict(prior)

            def save():
                with self.store.lock:
                    commit(self.store,**{MANAGED:{**self.managed(),collection:changed.copy()}})

            for key in dict.fromkeys(value.sources):
                name = inputs[key]['name']
                filters = (await obs_read(obs,socket,'GetSourceFilterList',{'sourceName':name})).get('filters',[])
                entry = changed.get(key)
                existing = next((row for row in filters if entry and row.get('filterName')==entry['filter']),None)
                if existing and existing.get('filterKind') != FILTER:
                    raise HTTPException(409, 'A managed OBS filter changed. Resolve the conflicting filter in OBS before applying the profile.')
                entry = entry or {'folder':new_id(),'filter':'Mymio source take '+new_id()[:8],'name':name}
                directory = self.root / entry['folder']
                directory.mkdir(parents=True,exist_ok=True)
                mode = 3 if value.mode == 'program' else 0
                audio = {'different_audio':bool(value.track),'audio_track':value.track,'audio_source':''}
                if existing:
                    if existing.get('filterEnabled') is False:
                        raise HTTPException(409, f'Enable the Mymio recording filter on {name} in OBS before applying the profile.')
                    options = existing.get('filterSettings',{})
                    if options.get('record_mode') != mode or any(options.get(k) != v for k,v in audio.items()):
                        await obs_read(obs,socket,'SetSourceFilterSettings',{'sourceName':name,'filterName':entry['filter'],
                            'filterSettings':{'record_mode':mode, **audio}})
                    changed[key] = {**entry,'name':name,'mode':value.mode,'track':value.track}
                    save()
                    continue
                # Save the ownership marker before creating the OBS filter so an interrupted request can be recovered.
                changed[key] = entry
                save()
                await obs_read(obs,socket,'CreateSourceFilter',{'sourceName':name,'filterName':entry['filter'],
                    'filterKind':FILTER,'filterSettings':{'record_mode':mode,'path':str(directory.resolve()), **audio,
                    'filename_formatting':'Mymio-%CCYY-%MM-%DD-%hh-%mm-%ss','rec_format':'mkv',
                    'stream_mode':0,'replay_buffer':False}})
                changed[key] = {**entry,'name':name,'mode':value.mode,'track':value.track}
                save()
            for key,entry in prior.items():
                if key in value.sources:
                    continue
                if key in inputs:
                    name = inputs[key]['name']
                    filters = (await obs_read(obs,socket,'GetSourceFilterList',{'sourceName':name})).get('filters',[])
                    if any(row.get('filterName')==entry['filter'] and row.get('filterKind')==FILTER for row in filters):
                        await obs_read(obs,socket,'RemoveSourceFilter',{'sourceName':name,'filterName':entry['filter']})
                changed.pop(key,None)
                save()
        return await self.snapshot(discover=True)

    async def manual_take(self, value, *, stop=False):
        obs = self.state.obs
        if getattr(obs,'host','127.0.0.1') not in ('localhost','127.0.0.1','::1'):
            raise HTTPException(409, 'Independent recording requires OBS on this computer.')
        async with self.lock, obs.commands:
            socket = obs._connected_socket()
            collection, choices = await self.configured(obs,socket)
            take = self.store.data.get(MANUAL)
            if collection != value.collection or take and take['collection'] != collection:
                raise HTTPException(409, 'Return to the OBS scene collection used for this recording.')
            if stop and not take:
                raise HTTPException(409, 'There is no separate recording to finish.')
            if not stop and take:
                raise HTTPException(409, 'Finish the separate recording before starting another.')
            if not stop:
                entries = self.managed().get(collection,{})
                if not entries or any(entry.get('mode') != 'manual' for entry in entries.values()):
                    raise HTTPException(409, 'Apply an independent recording profile before starting.')
                mixer = getattr(self.state, 'obs_audio_mixer',None)
                if mixer and mixer.shield:
                    raise HTTPException(409, 'End Privacy Shield before starting a separate recording.')
                if not entries.keys() <= choices.keys():
                    raise HTTPException(409, 'An armed scene or source is missing. Refresh and apply the profile again.')
                take = {'id':new_id(),'collection':collection,'start':time.time(),'phase':'starting','entries':entries,
                        'names':[choices[key]['name'] for key in entries]}
            targets = []
            for key, entry in take['entries'].items():
                name = choices.get(key,{}).get('name',entry['name'])
                filters = (await obs_read(obs,socket,'GetSourceFilterList',{'sourceName':name})).get('filters',[])
                setting = next((row for row in filters if row.get('filterName') == entry['filter']
                                and row.get('filterKind') == FILTER),None)
                if stop and not setting:
                    continue
                if not setting or not stop and (setting.get('filterEnabled') is not True
                                                 or setting.get('filterSettings',{}).get('record_mode') != 0):
                    raise HTTPException(409, f'Check the Mymio recording filter on {name} in OBS.')
                targets.append((key,name,entry['filter']))
            with self.store.lock:
                commit(self.store,**{MANUAL:{**take,'phase':'stopping' if stop else 'starting'}})
            failed = []
            possibly_started = set()
            verb = 'record_stop' if stop else 'record_start'
            for key, name, filter_name in targets:
                try:
                    result = await obs_read(obs,socket,'CallVendorRequest',{'vendorName':'source-record',
                        'requestType':verb,'requestData':{'source':name,'filter':filter_name,**({} if stop else {'max_seconds':0})}})
                    detail = result.get('responseData')
                    if isinstance(detail,dict) and detail.get('success') is True:
                        possibly_started.add(key)
                    else:
                        failed.append(name)
                except OBSRequestRejected:
                    failed.append(name)
                except HTTPException:
                    failed.append(name)
                    possibly_started.add(key)
            with self.store.lock:
                if failed and stop:
                    commit(self.store,**{MANUAL:{**take,'phase':'unconfirmed'}})
                elif failed:
                    pending = {**take,'phase':'unconfirmed','entries':{key:entry for key,entry in take['entries'].items()
                               if key in possibly_started},'names':[name for key,name,_ in targets if key in possibly_started]}
                    commit(self.store,**{MANUAL:pending if possibly_started else None})
                elif stop:
                    row = {'id':take['id'],'start':take['start'],'end':time.time(),'program':None,
                           'takes':list(take['entries'].values()),'imports':{},'independent':True}
                    commit(self.store,**{MANUAL:None,SHOWS:[*self.shows(),row][-30:]})
                else:
                    commit(self.store,**{MANUAL:{**take,'phase':'requested'}})
            if failed:
                recovery = (' Check OBS and finish the separate recording.' if stop or possibly_started else
                            ' Check the Source Record filters and plug-in version in OBS.')
                raise HTTPException(409, 'Source Record did not confirm the command for '+', '.join(failed)+'.'+recovery)
        return await self.snapshot(discover=True)

    def observe(self,socket,event,elapsed_key):
        phase = event.get('outputState')
        if phase == 'OBS_WEBSOCKET_OUTPUT_STARTED' and self.managed():
            task = self.start(self.current_takes(socket),'mymio-source-record-collection')
            self.active = (socket,time.time(),task,elapsed_key)
        elif phase == 'OBS_WEBSOCKET_OUTPUT_STOPPED' and self.active and self.active[0] is socket:
            _, started, selection, key = self.active
            self.active = None
            self.start(self.save_show(started,time.time(),selection,key),'mymio-source-record-finished')

    def start(self,work,name):
        task = asyncio.create_task(work,name=name)
        self.state.tasks.add(task)

        def finished(result):
            self.state.tasks.discard(result)
            if not result.cancelled() and result.exception():
                observe(self.store,category='studio',level='warning',event='source_record_sync_failed',
                        message='Mymio could not save the separate recording session. The original files remain in OBS.')
        task.add_done_callback(finished)
        return task

    async def current_takes(self,socket):
        try:
            value = await obs_read(self.state.obs,socket,'GetSceneCollectionList')
            return [entry for entry in self.managed().get(value.get('currentSceneCollectionName'),{}).values()
                    if entry.get('mode','program') == 'program']
        except HTTPException:
            return []

    async def save_show(self,started,ended,selection,key):
        taking = await selection
        if taking:
            row = {'id':key or new_id(),'start':started,'end':ended,'program':self.program_links.pop(key,None),
                   'takes':taking,'imports':{}}
            with self.store.lock:
                commit(self.store,**{SHOWS:[*self.shows(),row][-30:]})

    def bind_program(self,key,source):
        if not key:
            return
        if any(row['id']==key for row in self.shows()):
            with self.store.lock:
                commit(self.store,**{SHOWS:[{**row,'program':source['id']} if row['id']==key else row for row in self.shows()]})
        else:
            self.program_links = dict(list({**self.program_links,key:source['id']}.items())[-10:])

    def show(self,identifier):
        result = next((row for row in self.shows() if row['id']==identifier),None)
        if not result:
            raise HTTPException(404, 'This recording session is no longer available.')
        return result

    def alignment(self, identifier):
        show = self.show(identifier)
        markers = []
        for item in _timeline(self.store)['markers']:
            try:
                created = datetime.fromisoformat(item['created_at'])
                stamp = created.timestamp() if created.tzinfo else None
            except (ValueError, KeyError, TypeError, OverflowError, OSError):
                continue
            if stamp is None or not show['start'] <= stamp <= show['end'] or item.get('full_replay'):
                continue
            seconds = item.get('recording_seconds')
            matching = item.get('recording_key') == show['id'] or bool(show['program'] and item.get('source_id') == show['program'])
            exact = matching and type(seconds) in (int, float)
            markers.append({'id':item['id'],'title':item['title'],
                            'seconds':seconds if exact else round(stamp - show['start'], 3),'estimated':not exact})
        return {'program_source_id':show['program'],'offsets_are_estimates':True,
                'takes':list(show['imports'].values()),'markers':sorted(markers,key=lambda item:item['seconds'])}

    def files(self,show,entry):
        root = self.root.resolve()
        path = self.root / entry['folder']
        if not path.is_dir() or path.is_symlink() or path.resolve().parent!=root:
            return []
        files = []
        for item in path.glob('Mymio-*.mkv'):
            if item.is_symlink() or not item.is_file():
                continue
            stat = item.stat()
            if show['start'] <= stat.st_mtime <= show['end']+15 and stat.st_size>0:
                files.append(item)
        return sorted(files)

    async def import_takes(self,identifier):
        async with self.lock:
            show = self.show(identifier)
            if time.time()-show['end']<3:
                raise HTTPException(409, 'OBS is finishing the separate files. Wait a moment and retry.')
            results = dict(show['imports'])
            warnings = []
            for entry in show['takes']:
                files = await asyncio.to_thread(self.files,show,entry)
                if not files:
                    warnings.append(entry['name']+' did not save a matching take. Check Source Record and encoder capacity in OBS.')
                for path in files:
                    key = entry['folder']+'/'+path.name
                    if key in results:
                        try:
                            get_source(self.store,results[key]['id'])
                            continue
                        except HTTPException:
                            pass
                    try:
                        receipt = await asyncio.to_thread(identify_recording,str(path.parent),str(path))
                        media = await owned_thread(import_obs_media,self.store,str(path.parent),str(path),recording_identity=receipt)
                    except HTTPException as error:
                        warnings.append(entry['name']+' · '+str(error.detail))
                        continue
                    stat = path.stat()
                    created = getattr(stat,'st_birthtime',None)
                    if created is None and os.name=='nt':
                        created = stat.st_ctime
                    offset = round(max(0,created-show['start']),2) if created and show['start']-3 <= created <= show['end'] else None
                    results[key] = {'id':media['id'],'name':entry['name'],'file':path.name,
                                    'duration':media.get('duration'),'offset_seconds_estimated':offset}
                    with self.store.lock:
                        commit(self.store,**{SHOWS:[{**row,'imports':results.copy()} if row['id']==identifier else row for row in self.shows()]})
            return {**self.show(identifier),'warnings':warnings}


@router.get('')
async def sources(request: Request, discover: bool = False):
    return await workstation(request).source_records.snapshot(discover)


@router.put('')
async def arm(value: ArmSources, request: Request):
    return await workstation(request,True).source_records.arm(value)


@router.put('/profiles')
async def save_profile(value: RecordingProfile, request: Request):
    return await workstation(request,True).source_records.change_profile(value)


@router.delete('/profiles')
async def remove_profile(value: RecordingProfile, request: Request):
    return await workstation(request,True).source_records.change_profile(value, delete=True)


@router.post('/independent/start')
async def start_independent(value: Scope, request: Request):
    return await workstation(request,True).source_records.manual_take(value)


@router.post('/independent/stop')
async def finish_independent(value: Scope, request: Request):
    return await workstation(request,True).source_records.manual_take(value, stop=True)


@router.post('/{identifier}/import')
async def import_takes(identifier: str,request: Request):
    return await workstation(request,True).source_records.import_takes(identifier)


@router.get('/{identifier}/alignment')
async def alignment(identifier: str,request: Request):
    return workstation(request).source_records.alignment(identifier)
