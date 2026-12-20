"""Prepare a Studio preview and retain independent episode sources."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import math
import re
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from fastapi import HTTPException

from .episode_capture import MAX_BYTES, HEADROOM
from .revoice_media import ffmpeg
from .studio_video import BASE, directory, get_source, import_source
from .studio_video_media import audio_track_info
from .voice_import_files import atomic_json
from .voice_import_source import ffmpeg_tool, run_process


def manifest_signature(episode):
    rows = [(take['id'],take['position']) for take in episode['takes'].values() if take['complete'] and take['approved']]
    return hashlib.sha256(json.dumps(sorted(rows),separators=(',',':')).encode('utf-8')).hexdigest()


def local_input(path):
    return ['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,ogg,wav','-i',str(path)]


def probe_track(path):
    return run_process([ffmpeg_tool('ffmpeg'),'-hide_banner','-nostdin',*local_input(path)],
                       timeout=25,capture_stderr=True,accept_codes=(0,1))


def probe_duration(header):
    stamp = re.search(r'^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)',header,re.M)
    return int(stamp[1])*3600 + int(stamp[2])*60 + float(stamp[3]) if stamp else 0


def prepare_revoice_upload(capture,revoice,episode,take,track,ident):
    from .revoice_extension import public_upload, save_upload
    from .revoice_media import MAX_UPLOAD

    source = capture.finished_track_path(episode,take,track)
    size = source.stat().st_size
    if not 0<size<=MAX_UPLOAD:
        raise HTTPException(413,'Choose a finished track under 1 GB for Revoice.')
    parent = revoice.root/'uploads'
    parent.mkdir(parents=True,exist_ok=True)
    kind = track['kind']
    speakers = None if kind=='screen' else 1
    try:
        if shutil.disk_usage(parent).free<size+HEADROOM:
            raise HTTPException(507,'Free disk space before preparing this recording for Revoice.')
        header = probe_track(source)
        duration = probe_duration(header)
        picture = re.search(r'^\s*Stream #0:\d+.*?: Video:',header,re.M)
        if re.search(r'^\s*Stream #0:\d+.*?: Audio:',header,re.M):
            title = f"{episode['title']} · {take['name']} · {kind}"
            if not picture and (duration or take['duration'] or 0)>1800:
                raise HTTPException(422,'Revoice accepts audio-only recordings up to 30 minutes. Export a shorter section from Studio.')
            if duration:
                with source.open('rb') as stream:
                    return public_upload(save_upload(revoice,stream,(title+source.suffix)[:120],ident,
                                                     origin='episode_track',expected_speakers=speakers))
            if shutil.disk_usage(parent).free<size*2+HEADROOM:
                raise HTTPException(507,'Free disk space to prepare the browser recording for Revoice.')
            # A MediaRecorder stream may have no duration in its original container header.
            # Rewrite the container index while keeping the original audio and video packets.
            with TemporaryDirectory(dir=parent,prefix='episode-') as scratch:
                target = Path(scratch)/'capture.mkv'
                ffmpeg([*local_input(source),'-map','0:v:0?','-map','0:a:0','-c','copy','-map_metadata','-1',target],
                       timeout=max(300,min(3600,(take['duration'] or 3600)*.5+60)))
                with target.open('rb') as stream:
                    return public_upload(save_upload(revoice,stream,(title+target.suffix)[:120],ident,
                                                     origin='episode_track',expected_speakers=speakers))
        mic = next((item for item in take['tracks'] if item['kind']=='audio'),None)
        if kind=='audio' or not mic or not picture:
            raise HTTPException(422,'Revoice needs audio. Choose a microphone track or record the picture and microphone in the same take.')
        audio = capture.finished_track_path(episode,take,mic)
        combined = size + audio.stat().st_size
        if combined>MAX_UPLOAD:
            raise HTTPException(413,'Choose a picture and microphone totaling under 1 GB for Revoice.')
        if shutil.disk_usage(parent).free<combined*2+HEADROOM:
            raise HTTPException(507,'Free disk space to pair the picture and microphone before opening Revoice.')
        duration = duration or take['duration']
        if not duration or duration>14400:
            raise HTTPException(422,'The video duration could not be read. Preview the track or choose a different take.')
        difference_ms = round(mic['delay_ms']-track['delay_ms'])
        adjust = f'adelay={difference_ms}:all=1' if difference_ms>=0 else f'atrim=start={-difference_ms/1000},asetpts=PTS-STARTPTS'
        with TemporaryDirectory(dir=parent,prefix='episode-') as scratch:
            target = Path(scratch)/'paired.mkv'
            ffmpeg([*local_input(source),*local_input(audio),'-map','0:v:0','-map','1:a:0',
                    '-c:v','copy','-c:a','libopus','-b:a','160k','-af',f'{adjust},apad=whole_dur={duration:.3f}',
                    '-t',f'{duration:.3f}','-map_metadata','-1',target],timeout=max(300,min(3600,duration*.5+60)))
            name = f"{episode['title']} · {take['name']} · {kind} and microphone.mkv"
            with target.open('rb') as stream:
                return public_upload(save_upload(revoice,stream,name[:120],ident,origin='episode_track'))
    except (OSError,RuntimeError,ValueError,TimeoutError):
        raise HTTPException(422,'Revoice could not read this recording. Preview the track or choose a different take.') from None


def import_audio(store, path, title):
    # FFmpeg is included with the desktop runtime; parse the remuxed local
    # container without imposing the voice-import thirty-minute source cap.
    header = probe_track(path)
    duration = probe_duration(header)
    if not re.search(r'^\s*Stream #0:\d+.*?: Audio:',header,re.M) or not 0 < duration <= 14400:
        raise HTTPException(422, 'This take does not contain a readable audio track.')
    ident = uuid4().hex
    folder = directory(store,'sources',ident)
    folder.mkdir(parents=True)
    try:
        size = path.stat().st_size
        if size>MAX_BYTES or shutil.disk_usage(folder).free<size+HEADROOM:
            raise HTTPException(507,'Free disk space for the original audio track in Studio.')
        shutil.copyfile(path,folder/'source.media')
        source = {'id':ident,'name':title+'.webm','duration':duration,'has_audio':True,'has_video':False,
                  'width':0,'height':0,'frame_rate':'','audio_tracks':[audio_track_info(0,title,'')],'size_bytes':size,
                  'origin':'episode_track','created_at':datetime.now(timezone.utc).isoformat(),
                  'media_url':f'{BASE}/sources/{ident}/media'}
        atomic_json(folder/'source.json',source)
        return source
    except BaseException:
        shutil.rmtree(folder,ignore_errors=True)
        raise


def import_track(capture, episode,take,track,scratch,stop=None):
    original = capture.track_path(episode,take,track)
    if not original.is_file() or original.is_symlink():
        raise HTTPException(404,f"{take['name']}’s {track['kind']} recording was moved or removed.")
    receipt = original.with_suffix('.source.json')
    try:
        prior = json.loads(receipt.read_text('utf-8'))
        if prior['size_bytes']==original.stat().st_size:
            return get_source(capture.store,prior['id'])[1]
    except (HTTPException,OSError,ValueError,TypeError,KeyError):
        pass
    kind = track['kind']
    if original.stat().st_size > MAX_BYTES or shutil.disk_usage(scratch).free < 2*original.stat().st_size + HEADROOM:
        raise HTTPException(507,'Free disk space for the original episode media and its Studio copy.')
    extension = '.webm' if kind=='audio' or track['container']=='webm' else '.mp4' if track['container']=='mp4' else '.mkv'
    target = scratch / (track['id']+extension)
    maps = ['-map','0:a:0'] if kind=='audio' else ['-map','0:v:0','-map','0:a:0?']
    codec = ['-c:a','libopus','-b:a','160k'] if kind=='audio' and track['container'] not in ('webm','ogg') else ['-c','copy']
    try:
        movflags = ['-movflags','+faststart'] if extension=='.mp4' else []
        ffmpeg([*local_input(original),*maps,*codec,'-map_metadata','-1',*movflags,target],stop,
               timeout=max(300,min(3600,(take['duration'] or 3600)*.35+60)))
        title = f"{take['name']} · {kind.title()}"
        if kind=='audio':
            source = import_audio(capture.store,target,title)
        else:
            with target.open('rb') as stream:
                source = import_source(capture.store,stream,title+extension,origin='episode_track')
    except (OSError,ValueError,RuntimeError,TimeoutError):
        if stop is not None and stop.is_set():
            raise HTTPException(409,'Studio preparation stopped.') from None
        raise HTTPException(422,f"Studio could not read {take['name']}’s {kind} track. Ask for a new take or leave it outside the edit.") from None
    atomic_json(receipt,{'id':source['id'],'size_bytes':original.stat().st_size})
    target.unlink(missing_ok=True)
    return source


def position_takes(episode, groups):
    result = []
    # Keep the shared episode clock. Record-later submissions append by default and can be moved in review.
    cursor = max((max(0.,(take['position'] if take['position'] is not None else take['offset'] or 0))
                  + max(track['duration']+track['delay'] for track in tracks)
                  for take,tracks in groups if take['mode']=='live'),default=0.)
    for take, tracks in groups:
        if take['position'] is not None:
            base = take['position']
        elif take['offset'] is not None:
            base = take['offset']
        else:
            base = cursor
        for track in tracks:
            row = {'source_id':track['source_id'],'name':take['name'],'kind':track['kind'],
                   'participant_id':take['invite'],'offset_seconds':round(base+track['delay'],3),
                   'duration':track['duration'],'accuracy_seconds':take['accuracy_seconds'],'has_audio':track['has_audio'],
                   'take_id':take['id'],'request_type':take['mode']}
            if take['mode']=='pickup':
                query = episode['invites'][take['invite']]
                row['pickup_range'] = [query['start'],query['end']]
            result.append(row)
            cursor = max(cursor,row['offset_seconds']+row['duration'])
    return result


def assemble_episode(capture, episode,stop=None):
    selected = [row for row in episode['takes'].values() if row['complete'] and row['approved']]
    if not selected:
        raise HTTPException(409,'Approve one or more complete takes before opening Studio.')
    if sum(len(take['tracks']) for take in selected)>24:
        raise HTTPException(409,'Choose up to 24 tracks for one Studio episode.')
    selected.sort(key=lambda row:(row['mode']!='live',row['mode']=='later',row['time']))
    with TemporaryDirectory(prefix='episode-media-',dir=capture.home) as working:
        scratch = Path(working)
        groups = []
        for take in selected:
            tracks = []
            for track in take['tracks']:
                if stop is not None and stop.is_set():
                    raise HTTPException(409,'Studio preparation stopped.')
                source = import_track(capture,episode,take,track,scratch,stop)
                offset = track['delay_ms']/1000
                duration = source['duration']
                if not math.isfinite(duration) or duration<=0:
                    raise HTTPException(422,f"{take['name']}’s {track['kind']} track has no usable duration.")
                tracks.append({'source_id':source['id'],'kind':track['kind'],'delay':offset,
                               'duration':duration,'has_audio':source['has_audio']})
            groups.append((take,tracks))
        positioned = position_takes(episode,groups)
        end = round(max(row['offset_seconds']+row['duration'] for row in positioned),3)
        if not .01<=end<=14400:
            raise HTTPException(422,'Move tracks within a four-hour episode before preparing Studio.')
        output = scratch / 'episode-preview.mp4'
        estimate = round(end * 200_000)
        if shutil.disk_usage(scratch).free<2*estimate+HEADROOM:
            raise HTTPException(507,'Free disk space for the aligned preview and its Studio copy.')
        build_preview(capture.store,positioned,output,end,stop)
        if output.stat().st_size>MAX_BYTES:
            raise HTTPException(413,'This episode preview exceeds Studio’s 2 GB source limit. Prepare a shorter section.')
        with output.open('rb') as stream:
            source = import_source(capture.store,stream,episode['title'][:65]+' · Episode preview.mp4',origin='episode_preview')
        folder,_ = get_source(capture.store,source['id'])
        source.update(episode_id=episode['id'],episode_title=episode['title'],episode_duration=end,
                      episode_tracks=positioned)
        atomic_json(folder/'source.json',source)
        return source


def build_preview(store,tracks,output,duration,stop=None):
    # The preview provides an ordinary browser-playable program source. Studio
    # renders chosen layouts from the independent originals in episode_tracks.
    originals = [row for row in tracks if row['request_type']!='pickup'] or tracks
    video = next((row for row in originals if row['kind']=='camera'),None) or next(
        (row for row in originals if row['kind']=='screen'),None)
    explicit = {row['take_id'] for row in originals if row['kind']=='audio'}
    sound = [row for row in originals if row['has_audio'] and (
        row['kind']=='audio' or row['kind']=='screen' or row['take_id'] not in explicit)]
    args = ['-filter_threads','1','-filter_complex_threads','1']
    filters = []
    if video:
        folder,_ = get_source(store,video['source_id'])
        args += local_input(folder/'source.media')
        filters.append('[0:v:0]setpts=PTS-STARTPTS,scale=960:540:force_original_aspect_ratio=decrease,'+
                       'pad=960:540:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25,'+
                       f"tpad=start_duration={video['offset_seconds']}:stop_duration={duration},"+
                       'format=yuv420p[preview]')
    else:
        args += ['-f','lavfi','-i','color=c=#171a21:s=960x540:r=25']
        filters.append('[0:v:0]format=yuv420p[preview]')
    if sound:
        for index,row in enumerate(sound,1):
            folder,_ = get_source(store,row['source_id'])
            args += local_input(folder/'source.media')
            delay = round(row['offset_seconds']*1000)
            filters.append(f'[{index}:a:0]asetpts=PTS-STARTPTS,aresample=48000,adelay={delay}:all=1,apad[a{index}]')
        audio = ''.join(f'[a{index}]' for index in range(1,len(sound)+1))
        filters.append(audio+f'amix=inputs={len(sound)}:normalize=0:dropout_transition=0,alimiter=limit=0.95:latency=1[mix]')
    maps = ['-map','[preview]']
    if sound:
        maps += ['-map','[mix]','-c:a','aac','-b:a','128k']
    try:
        ffmpeg([*args,'-filter_complex',';'.join(filters),*maps,'-t',str(duration),'-c:v','libx264','-threads','2',
                '-preset','ultrafast','-crf','27','-movflags','+faststart',output],stop,timeout=max(180,min(5400,duration*2+120)))
    except (OSError,RuntimeError,TimeoutError):
        if stop is not None and stop.is_set():
            raise HTTPException(409,'Studio preparation stopped.') from None
        raise HTTPException(422,'Studio could not assemble the aligned preview. Try fewer approved tracks or free disk space.') from None
