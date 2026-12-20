"""Stable, local catalog of finished Studio edits used by publishing and review."""
from __future__ import annotations

import math
import re

from fastapi import HTTPException

from .studio_video import directory


IDENTIFIER = re.compile(r'[a-f0-9]{32}')
VIDEO_FILES = {'video':'edit.mp4','vertical':'vertical.mp4'}


def completed_export(store, identifier, variant='video'):
    if not IDENTIFIER.fullmatch(identifier) or variant not in VIDEO_FILES:
        raise HTTPException(404,'Choose a finished Studio export.')
    job = store.find('jobs',identifier)
    if not job or job.get('kind')!='studio_video_export' or job.get('status')!='complete':
        raise HTTPException(404,'This Studio export is unavailable.')
    folder = directory(store,'exports',identifier)
    file = folder / VIDEO_FILES[variant]
    if file.is_symlink() or not file.is_file() or not file.resolve().is_relative_to((store.root/'studio-video'/'exports').resolve()):
        raise HTTPException(404,'This Studio export file is missing. Render it again from the editor.')
    value = job.get('result') or {}
    duration = value.get('duration')
    if type(duration) not in (int,float) or not math.isfinite(duration) or duration<=0:
        raise HTTPException(409,'Studio could not confirm the length of this export.')
    return job,file,duration


def source_ranges(row):
    output = []
    values = (row.get('result') or {}).get('ranges')
    if not isinstance(values,list) or len(values)>500:
        return output
    cursor = 0.0
    for item in values:
        if not isinstance(item,dict):
            return []
        start,end = item.get('start'),item.get('end')
        if (type(start) not in (int,float) or type(end) not in (int,float) or not math.isfinite(start)
                or not math.isfinite(end) or not 0<=start<end<=14400):
            return []
        output.append({'start':start,'end':end,'offset':round(cursor,6)})
        cursor += end-start
    return output


def catalog(store):
    results = []
    for row in reversed(store.data.get('jobs',[])):
        identifier = row.get('id')
        if row.get('kind')!='studio_video_export' or row.get('status')!='complete' or not isinstance(identifier,str):
            continue
        try:
            saved,path,duration = completed_export(store,identifier)
        except HTTPException:
            continue
        spec = saved.get('result') or {}
        folder = path.parent
        results.append({'id':identifier,'source_id':saved.get('source_id'),'name':spec.get('source_name') or 'Studio edit',
                        'format':spec.get('format') or 'source','time':saved.get('created_at'),
                        'duration':duration,'ranges':source_ranges(saved),
                        'video_url':f'/api/studio/video/exports/{identifier}/video',
                        'vertical_url':f'/api/studio/video/exports/{identifier}/vertical' if (folder/'vertical.mp4').is_file() else None,
                        'has_captions':(folder/'captions.srt').is_file()})
        if len(results)>=80:
            break
    return results
