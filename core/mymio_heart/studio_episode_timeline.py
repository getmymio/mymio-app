"""Frame-rounded interchange for Studio cuts and independently aligned assets."""
from __future__ import annotations

from fractions import Fraction
from xml.etree import ElementTree as XML


def rate_for(meta):
    try:
        value = Fraction(str(meta.get('frame_rate') or 30))
    except (ValueError,ZeroDivisionError):
        value = Fraction(30)
    supported = tuple(Fraction(value) for value in (24,25,30,48,50,60)) + tuple(Fraction(value*1000,1001) for value in (24,30,60))
    return min(supported,key=lambda option:abs(option-value)) if value>0 else Fraction(30)


def text(element,name,value):
    XML.SubElement(element,name).text = str(value)


def document(root):
    XML.indent(root,space='  ')
    return b'<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE '+root.tag.encode()+b'>\n'+XML.tostring(root,encoding='utf-8')+b'\n'


def frames(ranges,rate):
    at = 0
    for item in ranges:
        start = round(item['start']*rate)
        end = max(start+1,round(item['end']*rate))
        yield start,end,at
        at += end-start


def overlap(source_start,source_end,asset,rate):
    first = round(asset['offset']*rate)
    last = first+round(asset['duration']*rate)
    left,right = max(first,source_start),min(last,source_end)
    return (left,right,left-first) if right>left else None


def final_cut(title,assets,ranges,markers):
    primary = assets[0]
    rate = rate_for(primary)

    def stamp(value):
        instant = Fraction(value,rate)
        return f'{instant.numerator}/{instant.denominator}s' if instant.denominator>1 else f'{instant.numerator}s'

    root = XML.Element('fcpxml',version='1.10')
    resources = XML.SubElement(root,'resources')
    for index,asset in enumerate(assets):
        if asset['video']:
            XML.SubElement(resources,'format',id=f'f{index+1}',frameDuration=stamp(1),
                           width=str(asset.get('width') or primary['width']),height=str(asset.get('height') or primary['height']))
        attributes = {'id':f'a{index+1}','name':asset['name'],'start':'0s','duration':stamp(round(asset['duration']*rate)),
                      'hasVideo':str(int(asset['video'])),'hasAudio':str(int(asset['audio']))}
        if asset['video']:
            attributes['format'] = f'f{index+1}'
        if asset['audio']:
            attributes.update(audioSources='1',audioChannels=str(asset.get('channels',2)),audioRate=str(asset.get('sample_rate',48000)))
        item = XML.SubElement(resources,'asset',**attributes)
        XML.SubElement(item,'media-rep',kind='original-media',src=asset['uri'])
    project = XML.SubElement(XML.SubElement(XML.SubElement(root,'library'),'event',name='Mymio Studio'),'project',name=title)
    cuts = list(frames(ranges,rate))
    total = sum(end-start for start,end,_ in cuts)
    sequence = XML.SubElement(project,'sequence',format='f1',duration=stamp(total),tcStart='0s',tcFormat='NDF')
    spine = XML.SubElement(sequence,'spine')
    for start,end,at in cuts:
        clip = XML.SubElement(spine,'asset-clip',ref='a1',name=primary['name'],offset=stamp(at),start=stamp(start),duration=stamp(end-start))
        for index,asset in enumerate(assets[1:],2):
            if aligned := overlap(start,end,asset,rate):
                left,right,media_start = aligned
                XML.SubElement(clip,'asset-clip',ref=f'a{index}',name=asset['name'],offset=stamp(left),start=stamp(media_start),
                               duration=stamp(right-left),lane=str(index-1 if asset['video'] else -(index-1)),enabled='0')
        for point in markers:
            mark = round(point['second']*rate)
            if at<=mark<at+end-start:
                XML.SubElement(clip,'marker',start=stamp(start+mark-at),duration=stamp(1),value=point['title'][:200])
    return document(root)


def premiere(title,assets,ranges,markers):
    primary = assets[0]
    rate = rate_for(primary)
    cuts = list(frames(ranges,rate))

    def rate_element(parent):
        item = XML.SubElement(parent,'rate')
        text(item,'timebase',round(rate))
        text(item,'ntsc','TRUE' if rate.denominator==1001 else 'FALSE')

    root = XML.Element('xmeml',version='5')
    sequence = XML.SubElement(root,'sequence',id='mymio-episode')
    text(sequence,'name',title)
    text(sequence,'duration',sum(end-start for start,end,_ in cuts))
    rate_element(sequence)
    media = XML.SubElement(sequence,'media')
    video = XML.SubElement(media,'video')
    audio = XML.SubElement(media,'audio')
    format_info = XML.SubElement(XML.SubElement(video,'format'),'samplecharacteristics')
    rate_element(format_info)
    text(format_info,'width',primary['width'])
    text(format_info,'height',primary['height'])
    written = set()
    for index,asset in enumerate(assets,1):
        for kind,parent in (('video',video),('audio',audio)):
            if not asset[kind]:
                continue
            track = XML.SubElement(parent,'track')
            text(track,'enabled','TRUE' if index==1 else 'FALSE')
            for serial,(start,end,at) in enumerate(cuts,1):
                if not (aligned := overlap(start,end,asset,rate)):
                    continue
                left,right,media_start = aligned
                name = f'{kind}-{index}-{serial}'
                clip = XML.SubElement(track,'clipitem',id=name)
                text(clip,'name',asset['name'])
                text(clip,'enabled','TRUE')
                text(clip,'duration',round(asset['duration']*rate))
                rate_element(clip)
                text(clip,'start',at+left-start)
                text(clip,'end',at+right-start)
                text(clip,'in',media_start)
                text(clip,'out',media_start+right-left)
                file = XML.SubElement(clip,'file',id=f'media-{index}')
                if index not in written:
                    written.add(index)
                    text(file,'name',asset['name'])
                    text(file,'pathurl',asset['uri'])
                    rate_element(file)
                    text(file,'duration',round(asset['duration']*rate))
                    streams = XML.SubElement(file,'media')
                    if asset['video']:
                        info = XML.SubElement(XML.SubElement(streams,'video'),'samplecharacteristics')
                        text(info,'width',asset['width'])
                        text(info,'height',asset['height'])
                    if asset['audio']:
                        info = XML.SubElement(streams,'audio')
                        text(info,'channelcount',asset.get('channels',2))
                        text(XML.SubElement(info,'samplecharacteristics'),'samplerate',asset.get('sample_rate',48000))
                source = XML.SubElement(clip,'sourcetrack')
                text(source,'mediatype',kind)
                text(source,'trackindex',1)
    for point in markers:
        entry = XML.SubElement(sequence,'marker')
        text(entry,'name',point['title'])
        text(entry,'in',round(point['second']*rate))
        text(entry,'out',-1)
    return document(root)
