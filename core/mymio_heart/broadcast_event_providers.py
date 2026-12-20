"""Explicit provider operations for scheduled shows. Credentials remain in memory."""

from __future__ import annotations

import json
import re
from urllib.parse import parse_qs, urlsplit

from fastapi import HTTPException

from .broadcast_outputs import watch_url


RESTREAM = 'https://api.restream.io/v2/user/'
RESTREAM_PLATFORMS = {5, 29, 49, 60, 61, 68, 72, 74, 78, 79, 80, 81, 82, 83}
UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', re.I)
VIDEO_ID = re.compile(r'[A-Za-z0-9_-]{11}')
TWITCH_SCHEDULE = 'channel:manage:schedule'


def is_uuid(value):
    return isinstance(value, str) and bool(UUID.fullmatch(value))


def availability(state):
    launchpad = getattr(state, 'launchpad', None)
    youtube = launchpad.youtube._current() if launchpad else None
    twitch = launchpad.twitch._current() if launchpad else None
    relay = getattr(state, 'broadcast_outputs', None)
    return {'youtube': bool(youtube and youtube.write), 'twitch': bool(twitch and TWITCH_SCHEDULE in twitch.scopes),
            'restream': bool(relay and relay.access_token())}


async def restream(method, path, token, body=None):
    try:
        import aiohttp
    except ImportError:
        raise HTTPException(503, 'Install streaming integrations in Mymio to schedule hosted videos.') from None
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as client:
            async with client.request(method, RESTREAM + path, headers={'Authorization': 'Bearer ' + token},
                                      json=body, allow_redirects=False) as response:
                if response.status in (401, 403):
                    raise HTTPException(response.status, 'Reconnect Restream with the permissions for this action. Hosted video needs storage.read and stream.write.')
                if response.status in (400, 404, 409, 429):
                    raise HTTPException(response.status, 'Restream declined the request. Check the file, event, destination and account plan in Restream.')
                if response.status not in (200, 201):
                    raise HTTPException(502, 'Restream could not confirm the result. Check the event in Restream before retrying.')
                parts = bytearray()  # Bound the response without trusting Content-Length.
                async for chunk in response.content.iter_chunked(32768):
                    parts.extend(chunk)
                    if len(parts) > 1_000_000:
                        raise HTTPException(502, 'Restream returned an unexpectedly large response.')
                return json.loads(parts)
    except (aiohttp.ClientError, TimeoutError, ValueError):
        raise HTTPException(502, 'Restream could not confirm the result. Check the event in Restream before retrying.') from None


def relay_token(state):
    relay = getattr(state, 'broadcast_outputs', None)
    token = relay.access_token() if relay else None
    if token is None:
        raise HTTPException(409, 'Connect Restream in Broadcast outputs before scheduling a hosted video.')
    return token


async def restream_options(state):
    token = relay_token(state)
    files = await restream('GET', 'storage/files', token)
    raw = await restream('GET', 'channels', token)
    channels = raw if isinstance(raw, list) else []
    videos = files.get('files', []) if isinstance(files, dict) else []
    return {'files': [{'id': item['id'], 'title': str(item.get('title') or 'Stored video')[:140]}
                      for item in videos if isinstance(item, dict) and item.get('status') == 'Ready' and is_uuid(item.get('id'))][:100],
            'channels': [{'id': item['id'], 'platform': item['platformId'],
                          'title': str(item.get('displayName') or item.get('name') or item.get('identifier') or item['id'])[:90]}
                         for item in channels if isinstance(item, dict) and type(item.get('platformId')) is int and
                         item['platformId'] in RESTREAM_PLATFORMS and type(item.get('id')) is int][:60]}


async def create_youtube(state, row, spec):
    control = state.launchpad.youtube
    session = control._current()
    if not session or not session.write:
        raise HTTPException(403, 'Connect YouTube with permission to manage live events.')
    if spec.existing_youtube:
        return await link_youtube(control, session, spec.existing_youtube)
    if len(row['title']) > 100:
        raise HTTPException(422, 'YouTube titles can contain up to 100 characters.')
    async with control._requests:
        if control._current() is not session:
            raise HTTPException(409, 'The connected YouTube channel changed. Check it in Streamer connections.')
        data = await control._api(session, 'POST', 'liveBroadcasts', {'part': 'snippet,status,contentDetails'}, {
            'snippet': {'title': row['title'], 'description': row['description'],
                        'scheduledStartTime': row['scheduled_at'], 'scheduledEndTime': row['ends_at']},
            'status': {'privacyStatus': spec.visibility, 'selfDeclaredMadeForKids': spec.made_for_kids},
            'contentDetails': {'enableAutoStart': False, 'enableAutoStop': False},
        })
    identifier = data.get('id')
    if not isinstance(identifier, str) or not VIDEO_ID.fullmatch(identifier) or (data.get('snippet') or {}).get('channelId') != session.owner:
        raise HTTPException(502, 'YouTube could not confirm the event. Check YouTube Studio before retrying.')
    return {'id': identifier, 'url': 'https://www.youtube.com/watch?v=' + identifier, 'status': 'scheduled'}


async def link_youtube(control, session, value):
    try:
        address = urlsplit(value)
        identifier = value if VIDEO_ID.fullmatch(value) else ''
        if address.scheme == 'https' and not address.username and not address.password:
            if address.hostname == 'youtu.be':
                identifier = address.path.strip('/')
            elif address.hostname in ('youtube.com', 'www.youtube.com', 'm.youtube.com'):
                if address.path == '/watch':
                    identifier = parse_qs(address.query).get('v', [''])[0]
                elif address.path.startswith('/live/'):
                    identifier = address.path.removeprefix('/live/').strip('/')
    except ValueError:
        identifier = ''
    if not VIDEO_ID.fullmatch(identifier):
        raise HTTPException(422, 'Paste a YouTube watch or live-event link, or its 11-character video ID.')
    async with control._requests:
        if control._current() is not session:
            raise HTTPException(409, 'The connected YouTube channel changed. Check it in Streamer connections.')
        response = await control._api(session, 'GET', 'liveBroadcasts', {'id':identifier,'part':'snippet,status'})
    current = next((item for item in response.get('items',[]) if item.get('id')==identifier
                    and (item.get('snippet') or {}).get('channelId')==session.owner), None)
    if not current or (current.get('status') or {}).get('lifeCycleStatus') not in ('created','ready','testing','live'):
        raise HTTPException(404, 'Choose an upcoming or active broadcast from the connected YouTube channel.')
    return {'id':identifier,'url':'https://www.youtube.com/watch?v='+identifier,'status':'linked',
            'title':str(current['snippet'].get('title') or 'YouTube event')[:100]}


async def create_twitch(state, row):
    from .launchpad_twitch import HELIX_HOST

    control = state.launchpad.twitch
    session = control._current()
    if not session or TWITCH_SCHEDULE not in session.scopes:
        raise HTTPException(403, 'Reconnect Twitch with the channel:manage:schedule permission.')
    async with control._requests:
        if control._current() is not session:
            raise HTTPException(409, 'The connected Twitch channel changed. Check it in Streamer connections.')
        status, data = await control._request('POST', HELIX_HOST, '/helix/schedule/segment',
            {'Authorization': 'Bearer ' + session.token, 'Client-Id': session.client_id},
            {'broadcaster_id': session.user_id}, {'start_time': row['scheduled_at'], 'timezone': row['timezone'],
                'duration': row['minutes'], 'title': row['title'], 'is_recurring': False},
        )
    if status in (400, 401, 403, 409, 429):
        raise HTTPException(status, 'Twitch declined the schedule. One-time events require Affiliate or Partner status and a duration of at least 30 minutes.')
    details = data.get('data', {}) if isinstance(data, dict) else {}
    segments = details.get('segments', []) if isinstance(details, dict) else []
    item = segments[0] if status == 200 and segments and isinstance(segments[0], dict) else {}
    identifier = item.get('id')
    if not isinstance(identifier, str) or not identifier or len(identifier) > 300:
        raise HTTPException(502, 'Twitch could not confirm the schedule. Check your channel before retrying.')
    return {'id': identifier, 'url': 'https://www.twitch.tv/' + session.login + '/schedule', 'status': 'scheduled'}


async def create_hosted(state, row, spec, acknowledge):
    token = relay_token(state)
    options = await restream_options(state)
    if spec.restream_file not in {file['id'] for file in options['files']}:
        raise HTTPException(422, 'Choose a ready Restream Storage video.')
    channels = {item['id']: item for item in options['channels']}
    if not set(spec.destinations) <= channels.keys():
        raise HTTPException(422, 'Choose supported destinations connected to this Restream account.')
    if len(row['title']) > 100 and any(channels[channel]['platform'] == 5 for channel in spec.destinations):
        raise HTTPException(422, 'Use a title of 100 characters or fewer for a YouTube destination.')
    if token != relay_token(state):
        raise HTTPException(409, 'The connected Restream account changed. Load the available videos and destinations again.')
    created = await restream('POST', 'events/new', token, {'streamType': 'file', 'fileId': spec.restream_file,
        'scheduledFor': row['scheduled_at'], 'title': row['title'], 'description': row['description']})
    identifier = created.get('id') if isinstance(created, dict) else None
    if not is_uuid(identifier):
        raise HTTPException(502, 'Restream could not confirm the event. Check Upload & Stream before trying again.')
    result = {'id': identifier, 'status': 'partial', 'url': 'https://app.restream.io/', 'destinations': []}
    await acknowledge(result)
    for channel in spec.destinations:
        body = {'channelId': channel, 'title': row['title'], 'description': row['description'],
                'privacyStatus': spec.visibility, 'createEventPost': spec.announce}
        try:
            linked = await restream('POST', f'events/{identifier}/destinations', token, body)
        except HTTPException:
            return result  # Keep the confirmed event and attachments even if a later channel fails.
        if not isinstance(linked, dict) or not is_uuid(linked.get('id')):
            return result
        result = {**result, 'destinations': [*result['destinations'], channel]}
        await acknowledge(result)
    try:
        verified = await restream('GET', f'events/{identifier}', token)
        links = [watch_url(item.get('externalUrl')) for item in verified.get('destinations', [])
                 if isinstance(item, dict) and item.get('channelId') in spec.destinations]
        result['url'] = next((link for link in links if link), result['url'])
    except (HTTPException, AttributeError):
        pass
    return {**result, 'status': 'scheduled'}
