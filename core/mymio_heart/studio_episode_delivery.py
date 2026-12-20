"""Package finished episodes and provide edit interchange without sending media off-device."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Literal
from zipfile import ZIP_STORED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field

from .audio_hardware import threads_for
from .launchpad_network import desktop
from .show_highlights import DATA_KEY as HIGHLIGHTS
from .stream_intelligence import Strict
from .studio_episode_exports import IDENTIFIER, catalog, completed_export, source_ranges
from .studio_episode_timeline import final_cut, premiere, rate_for
from .studio_video import controls, directory, get_source, reserve_submission, submission_fingerprint, submit
from .studio_video_media import LOCAL_INPUT, inspect_source, make_srt
from .voice_import_source import ffmpeg_tool, run_process


router = APIRouter(prefix='/api/studio/episodes',tags=['Studio episode publishing'])
KIND = 'studio_episode_package'
STAMP = re.compile(r'(\d+):(\d{2}):(\d{2})[,.](\d{3})')
FILE_CHUNK = 1024**2


class Package(Strict):
    export_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    title: str = Field(min_length=1,max_length=100)
    format: Literal['publish','editor'] = 'publish'
    clips: int = Field(default=1,ge=0,le=3)
    clip_seconds: int = Field(default=45,ge=20,le=90)
    transcript_notes: bool = True
    include_comments: bool = False
    note: str = Field(default='',max_length=1500)


def local(request,write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-production-tools')!='1':
        raise HTTPException(403,'Open episode publishing on the Mymio computer.')
    return request.app.state


def stamp(second):
    minute,value = divmod(int(second),60)
    hour,minute = divmod(minute,60)
    return f'{hour}:{minute:02d}:{value:02d}' if hour else f'{minute:02d}:{value:02d}'


def parse_stamp(match):
    hour,minute,second,ms = map(int,match.groups())
    return 3600*hour+60*minute+second+ms/1000


def captions(folder,duration):
    source = folder/'captions.srt'
    if not source.is_file() or source.is_symlink() or source.stat().st_size>4*1024*1024:
        return []
    blocks = re.split(r'\n\s*\n',source.read_text(encoding='utf-8-sig',errors='replace').strip())
    lines = []
    for block in blocks[:5000]:
        parts = block.splitlines()
        if len(parts)<3 or '-->' not in parts[1]:
            continue
        times = list(STAMP.finditer(parts[1]))
        if len(times)!=2:
            continue
        start,end = map(parse_stamp,times)
        text = ' '.join(' '.join(parts[2:]).split())[:500]
        if text and 0<=start<end<=duration+.2:
            lines.append({'start':start,'end':min(end,duration),'text':text})
    return sorted(lines,key=lambda row:(row['start'],row['end']))


def short(text,limit):
    if len(text)<=limit:
        return text
    return (text[:limit].rsplit(' ',1)[0] or text[:limit-1])+'…'


def notes_for(lines,duration):
    """Use only words from the approved caption track and time on the final edit."""
    if not lines:
        return [],[]
    chapters = [{'second':0,'title':short(lines[0]['text'],78)}]
    gap = max(45,duration/7)
    for previous,line in zip(lines,lines[1:]):
        if line['start']-chapters[-1]['second']>=gap and (line['start']-previous['end']>=.75 or line['start']-chapters[-1]['second']>=gap*1.4):
            chapters.append({'second':line['start'],'title':short(line['text'],78)})
    useful = sorted((row for row in lines if len(row['text'].split())>=4),
                    key=lambda row:(len(row['text'].split()),-row['start']),reverse=True)
    quotes=[]
    for row in useful:
        if any(abs(item['start']-row['start'])<12 for item in quotes):
            continue
        quotes.append(row)
        if len(quotes)==5:
            break
    return chapters,sorted(quotes,key=lambda row:row['start'])


def mapped_markers(store,job):
    ranges=source_ranges(job)
    if not ranges:
        return []
    raw=(store.data.get(HIGHLIGHTS) or {}).get('markers',[])
    found=[]
    for row in raw:
        at=row.get('recording_seconds')
        if row.get('source_id')!=job.get('source_id') or type(at) not in (float,int):
            continue
        for clip in ranges:
            if clip['start']<=at<clip['end']:
                found.append({'second':round(clip['offset']+at-clip['start'],3),'title':str(row.get('title') or 'Show highlight')[:160]})
                break
    return sorted(found,key=lambda item:item['second'])[:40]


def clip_windows(lines,duration,count,target,markers=()):
    if not count or duration<2:
        return []
    if not lines:
        if markers:
            row=markers[0]
            start=max(0,row['second']-5)
            return [{'start':start,'end':min(start+target,duration),'title':row['title']}]
        return [{'start':0.0,'end':min(target,duration),'title':'Opening preview'}]
    proposals=[]
    reserved_until = 0.0
    for index,row in enumerate(lines):
        if row['start']<reserved_until:
            continue
        limit = min(duration,row['start']+target)
        speech = []
        for following in lines[index:]:
            if following['end']>limit+.001:
                break
            speech.append(following)
        if speech and (speech[-1]['end']-row['start']>=min(9,duration*.45)):
            first,last = max(0,row['start']-.18),min(duration,speech[-1]['end']+.2)
            strength = sum(len(line['text'].split()) for line in speech) + (3 if row['text'].rstrip().endswith('?') else 0)
            strength += 28*min(2,sum(first<=point['second']<=last for point in markers))
            proposals.append((strength,first,last,short(row['text'],74)))
            reserved_until = speech[-1]['end']
    if not proposals:
        row = lines[0]
        return [{'start':max(0,row['start']-.15),'end':min(duration,max(row['end'],row['start']+1.5)),
                 'title':short(row['text'],74)}]
    return [{'start':first,'end':last,'title':label} for _,first,last,label in sorted(proposals,reverse=True)[:count]]


def portable_name(name,fallback):
    value = re.sub(r'[^A-Za-z0-9_.-]+','-',str(name)).strip('.-')[:96]
    return value or fallback


def prepared_assets(store,job,rendered,render_meta):
    ranges = source_ranges(job)
    try:
        source_folder,source_meta = get_source(store,job.get('source_id') or '')
    except HTTPException:
        ranges,source_meta = [],None
    if not ranges or not source_meta:
        primary = {**render_meta,'path':rendered,'name':'Finished edit','video':True,'audio':render_meta['has_audio'],'offset':0.0}
        return [primary],[{'start':0.0,'end':render_meta['duration'],'offset':0.0}],False
    primary = {**source_meta,'path':source_folder/'source.media','video':True,'audio':source_meta.get('has_audio',False),'offset':0.0}
    assets=[primary]
    source_root=(store.root/'studio-video'/'sources').resolve()
    if primary['path'].is_symlink() or not primary['path'].resolve().is_relative_to(source_root):
        raise ValueError('The original source moved outside the Studio recording library.')
    tracks=source_meta.get('episode_tracks') or []
    if isinstance(tracks,dict):
        tracks=tracks.get('tracks',[])
    if not isinstance(tracks,list):
        tracks=[]
    for take in tracks[:20]:
        if not isinstance(take,dict):
            continue
        source_id=take.get('source_id')
        if not isinstance(source_id,str) or not IDENTIFIER.fullmatch(source_id) or source_id==job.get('source_id'):
            continue
        try:
            folder,meta=get_source(store,source_id)
        except HTTPException:
            continue
        media=folder/'source.media'
        if media.is_symlink() or not media.resolve().is_relative_to(source_root):
            continue
        offset = take.get('offset',take.get('offset_seconds',0))
        offset = offset if type(offset) in (int,float) and -14400<=offset<=14400 else 0
        assets.append({**meta,'path':media,'name':meta['name'],'label':take.get('name') or meta['name'],
                       'video':bool(meta.get('width')) and take.get('kind')!='audio',
                       'audio':bool(meta.get('has_audio')),'offset':offset})
    return assets,ranges,True


def editor_media(store,asset,work,index,stop):
    source=asset['path']
    probe=ffmpeg_tool('ffprobe',required=False)
    streams=[]
    if probe:
        raw=run_process([probe,'-v','error',*LOCAL_INPUT,'-show_entries',
            'format=format_name:stream=codec_type,codec_name,pix_fmt,channels,sample_rate:stream_disposition=attached_pic',
            '-of','json',source],timeout=20,cancel=stop)
        parsed=json.loads(raw)
        streams=parsed.get('streams',[])
        container=set(parsed.get('format',{}).get('format_name','').split(','))
        videos=[row for row in streams if row['codec_type']=='video' and not row.get('disposition',{}).get('attached_pic')]
        sounds=[row for row in streams if row['codec_type']=='audio']
        if ('mp4' in container and asset['video'] and videos and videos[0]['codec_name']=='h264'
                and videos[0].get('pix_fmt')=='yuv420p' and all(row['codec_name']=='aac' for row in sounds)):
            if sounds:
                asset.update(channels=int(sounds[0].get('channels') or 2),sample_rate=int(sounds[0].get('sample_rate') or 48000))
            return source,'.mp4'
    if asset['video']:
        rate=max(1500,min(32000,round(asset['width']*asset['height']*float(rate_for(asset))*.16/1000)))
        sound_count=max(1,sum(row['codec_type']=='audio' for row in streams)) if asset['audio'] else 0
        estimate=asset['duration']*(125*rate+32_000*sound_count)*1.07
    else:
        estimate=asset['duration']*288_000
    if shutil.disk_usage(work).free<2*estimate+40*1024**2:
        raise OSError(28,'Free disk space for the editable media copies in this episode package.')
    extension='.mp4' if asset['video'] else '.wav'
    output=work/f'editor-media-{index}{extension}'
    ffmpeg=ffmpeg_tool('ffmpeg')
    if asset['video']:
        options=['-map','0:V:0','-map','0:a?','-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-c:v','libx264',
                 '-preset','veryfast','-crf','18','-pix_fmt','yuv420p','-threads',str(min(4,threads_for(store))),
                 '-maxrate',f'{rate}k','-bufsize',f'{2*rate}k',
                 '-c:a','aac','-b:a','256k','-ar','48000','-ac','2','-movflags','+faststart']
        asset.update(width=(asset['width']+1)//2*2,height=(asset['height']+1)//2*2)
    else:
        channels=1 if any(row.get('channels')==1 for row in streams if row['codec_type']=='audio') else 2
        options=['-map','0:a:0','-vn','-c:a','pcm_s24le','-ar','48000','-ac',str(channels)]
    run_process([ffmpeg,'-v','error','-nostdin','-y',*LOCAL_INPUT,'-i',source,*options,output],
                timeout=max(120,min(21600,asset['duration']*8+120)),cancel=stop)
    asset.update(channels=2 if asset['video'] else channels,sample_rate=48000)
    return output,extension


def write_file(archive,source,name,stop):
    with source.open('rb') as original,archive.open(name,'w',force_zip64=True) as stream:
        while chunk := original.read(FILE_CHUNK):
            if stop.is_set():
                from .voice_import_source import ImportCancelled
                raise ImportCancelled()
            stream.write(chunk)


def bundle(store,job,rendered,duration,comments,value,identifier,stop,report):
    report(3,'Reading the finished edit and its captions.')
    folder=directory(store,'episode-packages',identifier)
    folder.mkdir(parents=True,exist_ok=True)
    safe_title=value.title.strip()
    lines=captions(rendered.parent,duration) if value.transcript_notes or value.clips or value.format=='editor' else []
    chapters,quotes=notes_for(lines,duration)
    markers=mapped_markers(store,job)
    points=[*chapters,*markers,*[{'second':item['second'],'title':item['name']+' · '+item['text']} for item in comments]]
    meta=inspect_source(rendered)
    take_ranges=[]
    assets=[]
    original_edit=False
    if value.format=='editor':
        assets,take_ranges,original_edit=prepared_assets(store,job,rendered,meta)
    size=rendered.stat().st_size+sum(asset['path'].stat().st_size for asset in assets if asset['path']!=rendered)
    # Packaging does not duplicate the program in memory; allow room for the ZIP and temporary audio/clips.
    extra=160*1024**2+int(duration*220000) if value.format=='publish' else 40*1024**2
    if shutil.disk_usage(folder).free<size+extra:
        raise OSError(28,'There is too little space to keep this episode bundle.')
    manifest={'title':safe_title,'edition':value.export_id,'duration':duration,'chapters':chapters,'quotes':quotes,
              'highlights':markers,'artifacts':[],'warnings':[]}
    if not lines:
        manifest['warnings'].append('This edition has no exported captions. Add captions to get transcript-backed notes and more clip choices.')
    with TemporaryDirectory(dir=folder,prefix='.package-') as scratch:
        work=Path(scratch)
        zip_path=work/'episode.zip'
        with ZipFile(zip_path,'w',compression=ZIP_STORED,allowZip64=True) as archive:
            def add_file(source,name):
                write_file(archive,source,name,stop)
                manifest['artifacts'].append(name)

            add_file(rendered,'Episode.mp4')
            portrait=rendered.parent/'vertical.mp4'
            if portrait.is_file() and not portrait.is_symlink() and value.format=='publish':
                add_file(portrait,'Episode-vertical.mp4')
            subtitle=rendered.parent/'captions.srt'
            if subtitle.is_file() and not subtitle.is_symlink():
                add_file(subtitle,'Captions.srt')
            if value.transcript_notes:
                description=[safe_title,'',value.note.strip()] if value.note.strip() else [safe_title]
                if chapters:
                    description.extend(['','Chapters',*[f'{stamp(row["second"])}  {row["title"]}' for row in chapters]])
                if markers:
                    description.extend(['','Show highlights',*[f'{stamp(row["second"])}  {row["title"]}' for row in markers]])
                if quotes:
                    description.extend(['','Quotes from this edit',*[f'{stamp(row["start"])}  “{row["text"]}”' for row in quotes]])
                if len(description)==1:
                    description.extend(['','Add your summary and details before posting.'])
                archive.writestr('Show-notes.txt','\n'.join(description)+'\n')
                manifest['artifacts'].append('Show-notes.txt')
            if comments:
                archive.writestr('Review-comments.json',json.dumps(comments,ensure_ascii=False,indent=2))
                manifest['artifacts'].append('Review-comments.json')
            if value.format=='editor':
                for index,asset in enumerate(assets,1):
                    report(30+int((index-1)*56/len(assets)),f'Preparing editable media {index} of {len(assets)}.')
                    if asset['path']==rendered:
                        asset['uri']='file:///MymioEpisode/Episode.mp4'
                        continue
                    source,extension=editor_media(store,asset,work,index,stop)
                    name=portable_name(Path(asset['name']).stem,'source')
                    packaged=f'Media/{index:02d}-{name}{extension}'
                    asset['uri']='file:///MymioEpisode/'+packaged
                    if label:=asset.get('label'):
                        asset['name']=label
                    add_file(source,packaged)
                    if source!=asset['path']:
                        source.unlink()
                report(90,'Writing edit decisions and review markers.')
                archive.writestr('Episode.fcpxml',final_cut(safe_title,assets,take_ranges,points))
                archive.writestr('Episode-premiere.xml',premiere(safe_title,assets,take_ranges,points))
                manifest['artifacts'].extend(('Episode.fcpxml','Episode-premiere.xml'))
                manifest['editor_uses_originals']=original_edit
                manifest['assets']=[{key:asset.get(key) for key in ('name','uri','duration','offset','video','audio')} for asset in assets]
                archive.writestr('Open-in-your-editor.txt','Extract the ZIP. Import Episode.fcpxml in Final Cut Pro or Episode-premiere.xml in Premiere. '
                    'When asked to locate media, choose the matching files in Media or Episode.mp4. '
                    'The reference render retains the finished look and audio. The timeline includes editable copies of the available source tracks.\n')
            else:
                render_publish_media(archive,work,store,rendered,meta,duration,lines,value,manifest,add_file,stop,report)
            archive.writestr('Episode.json',json.dumps(manifest,ensure_ascii=False,indent=2))
        report(98,'Finalizing the download.')
        zip_path.replace(folder/'episode.zip')
    return {'title':safe_title,'duration':duration,'edition':value.export_id,'format':value.format,
            'archive':f'/api/studio/episodes/packs/{identifier}/download','artifacts':manifest['artifacts'],
            'warnings':manifest['warnings'],'chapters':chapters}


def render_publish_media(archive,work,store,rendered,meta,duration,lines,value,manifest,add_file,stop,report):
    ffmpeg=ffmpeg_tool('ffmpeg')
    threads=str(min(4,threads_for(store)))

    def run(args,output,timeout):
        run_process([ffmpeg,'-v','error','-nostdin','-y',*args,output],timeout=timeout,cancel=stop)
        add_file(output,output.name)

    if meta.get('has_audio'):
        report(28,'Preparing audio-only masters.')
        for name,codec in (('Episode.wav',['-c:a','pcm_s24le']),('Episode.mp3',['-c:a','libmp3lame','-b:a','192k'])):
            run([*LOCAL_INPUT,'-i',rendered,'-map','0:a:0','-vn',*codec],work/name,max(60,duration*.65+20))
    report(46,'Saving a thumbnail frame.')
    thumb=min(duration*.85,max(.0,(manifest['quotes'] or [{'start':duration*.25}])[0]['start']))
    run(['-ss',str(thumb),*LOCAL_INPUT,'-i',rendered,'-map','0:v:0','-frames:v','1','-vf','scale=1280:-2:force_original_aspect_ratio=decrease','-q:v','3'],work/'Thumbnail.jpg',60)
    moments=clip_windows(lines,duration,value.clips,value.clip_seconds,manifest['highlights'])
    manifest['clips']=moments
    for index,item in enumerate(moments,1):
        report(54+int((index-1)*28/max(1,len(moments))),f'Rendering portrait clip {index} of {len(moments)}.')
        window=item['end']-item['start']
        run(['-ss',str(item['start']),*LOCAL_INPUT,'-i',rendered,'-t',str(window),'-map','0:v:0','-map','0:a:0?',
             '-vf','scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1',
             '-c:v','libx264','-crf','22','-pix_fmt','yuv420p','-preset','veryfast','-threads',threads,
             '-c:a','aac','-movflags','+faststart'],work/f'Portrait-{index:02d}.mp4',max(80,window*6))
        captions_out=make_srt([SimpleNamespace(start=item['start'],end=item['end'])],
                              [SimpleNamespace(**line,words=[],whole_line_only=False) for line in lines])
        if captions_out:
            name=f'Portrait-{index:02d}.srt'
            archive.writestr(name,captions_out)
            manifest['artifacts'].append(name)
    if moments:
        report(91,'Creating a short trailer.')
        hook=moments[0]
        tail=min(hook['end'],hook['start']+20)
        endings=[line['end'] for line in lines if hook['start']+5<=line['end']<=tail]
        if endings:
            tail=endings[-1]
        run(['-ss',str(hook['start']),*LOCAL_INPUT,'-i',rendered,'-t',str(tail-hook['start']),'-map','0:v:0','-map','0:a:0?',
             '-vf','scale=1280:-2:force_original_aspect_ratio=decrease','-c:v','libx264','-preset','veryfast','-threads',threads,
             '-c:a','aac','-movflags','+faststart'],work/'Trailer.mp4',150)


@router.get('')
async def episode_library(request: Request):
    store=local(request).store
    return {'exports':catalog(store),'packages':[row for row in reversed(store.data.get('jobs',[])) if row.get('kind')==KIND][:40]}


@router.post('/notes/{identifier}')
async def draft_notes(identifier: str,request: Request):
    state=local(request,True)
    _,rendered,duration=completed_export(state.store,identifier)
    lines=captions(rendered.parent,duration)
    if not lines:
        raise HTTPException(409,'Export the edit with captions before drafting a description.')
    # Sample complete caption lines across the whole episode so a long intro cannot use the entire prompt.
    stride=max(1,len(lines)//24)
    transcript=' '.join(short(row['text'],150) for row in lines[::stride][:25])[:2600]
    from .studio_edit_brief import ChannelBrief, channel_copy
    return await channel_copy(ChannelBrief(transcript=transcript,notes='Prepare an accurate description for the final edited episode.'), request)


@router.post('/packs',status_code=202)
async def start_package(value: Package,request: Request,receipt=Depends(reserve_submission)):
    state=local(request,True)
    if not value.title.strip():
        raise HTTPException(422,'Give your episode a title.')
    signature=submission_fingerprint(receipt,value.export_id,KIND,value)
    if previous := receipt.replay(signature):
        return previous
    job,rendered,duration=completed_export(state.store,value.export_id)
    comments=[]
    if value.include_comments:
        comments=[{key:note[key] for key in ('name','text','second','resolved')}
                  for row in state.studio_episode_review.rows() if row['export_id']==value.export_id and row['variant']=='video'
                  for note in row['comments']][:240]
    def encode(identifier,stop,report):
        return bundle(state.store,job,rendered,duration,comments,value,identifier,stop,report)
    return submit(state,job.get('source_id') or value.export_id,KIND,encode,receipt,signature)


@router.post('/packs/{identifier}/cancel')
async def cancel_package(identifier: str,request: Request):
    state=local(request,True)
    row=state.store.find('jobs',identifier)
    if not row or row.get('kind')!=KIND:
        raise HTTPException(404,'This episode package is unavailable.')
    if entry := controls(state).get(identifier):
        entry[1].set()
    return row


@router.get('/packs/{identifier}/download')
async def download_package(identifier: str,request: Request):
    store=local(request).store
    row=store.find('jobs',identifier)
    if not row or row.get('kind')!=KIND or row.get('status')!='complete':
        raise HTTPException(404,'This episode package is still processing or unavailable.')
    path=directory(store,'episode-packages',identifier)/'episode.zip'
    if not path.is_file() or path.is_symlink():
        raise HTTPException(404,'The ZIP is missing. Build a new package from your saved edit.')
    return FileResponse(path,media_type='application/zip',filename=portable_name(row['result']['title'],'episode')+'.zip')
