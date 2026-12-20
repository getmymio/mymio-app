"""Optional client for YouTube's server-streamed Live Chat API."""
from __future__ import annotations

import asyncio
from contextlib import aclosing

HOST = 'dns:///youtube.googleapis.com:443'
METHOD = '/youtube.api.v3.V3DataLiveChatMessageService/StreamList'
FIRST_FRAME_TIMEOUT = 8
MAX_STREAM_BYTES = 2 * 1024 * 1024


class StreamError(Exception):
    """Stable status for connection policy. Provider details stay private."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _message(item):
    snippet, author = item.snippet, item.author_details
    common = {'liveChatId': snippet.live_chat_id, 'publishedAt': snippet.published_at}
    if snippet.type == snippet.TEXT_MESSAGE_EVENT:
        return {
            'id': item.id,
            'snippet': {**common, 'type': 'textMessageEvent', 'authorChannelId': snippet.author_channel_id,
                        'displayMessage': snippet.display_message,
                        'textMessageDetails': {'messageText': snippet.text_message_details.message_text}},
            'authorDetails': {'channelId': author.channel_id, 'displayName': author.display_name,
                              'profileImageUrl': author.profile_image_url,
                              'isChatModerator': author.is_chat_moderator},
        }
    if snippet.type == snippet.TOMBSTONE:
        return {'id': item.id, 'snippet': {**common, 'type': 'tombstone'}}
    if snippet.type == snippet.POLL_EVENT and snippet.HasField('poll_details'):
        poll = snippet.poll_details
        metadata = {
            'questionText': poll.metadata.question_text,
            'status': poll.PollStatus.Name(poll.status),
            'options': [{'optionText': option.option_text, **({'tally': option.tally} if option.HasField('tally') else {})}
                        for option in poll.metadata.options[:4]],
        }
        return {'id': item.id, 'snippet': {**common, 'type': 'pollEvent', 'pollDetails': {'metadata': metadata}}}
    return None


def _document(response, chat_id):
    items = []
    offline_at = response.offline_at
    for item in response.items:
        if item.snippet.live_chat_id != chat_id:
            continue
        if item.snippet.type == item.snippet.CHAT_ENDED_EVENT:
            offline_at = offline_at or item.snippet.published_at or 'ended'
        if (message := _message(item)) is not None:
            items.append(message)
    document = {'nextPageToken': response.next_page_token, 'offlineAt': offline_at, 'items': items}
    if response.HasField('active_poll_item'):
        document['activePollItem'] = _message(response.active_poll_item)
    return document


async def _read_channel(grpc, schema, channel, token, chat_id, page_token, timeout):
    request = schema.LiveChatMessageListRequest(live_chat_id=chat_id, part=['id', 'snippet', 'authorDetails'])
    if page_token:
        request.page_token = page_token
    rpc = channel.unary_stream(METHOD, request_serializer=schema.LiveChatMessageListRequest.SerializeToString,
                               response_deserializer=schema.LiveChatMessageListResponse.FromString)
    call = rpc(request, metadata=(('authorization', 'Bearer ' + token),), timeout=timeout)
    try:
        response = await asyncio.wait_for(call.read(), min(FIRST_FRAME_TIMEOUT, timeout))
        while response is not grpc.aio.EOF:
            yield _document(response, chat_id)
            response = await call.read()
    except TimeoutError:
        raise StreamError('UNAVAILABLE') from None
    except grpc.aio.AioRpcError as error:
        raise StreamError(error.code().name) from None
    finally:
        call.cancel()


async def stream_list(token, chat_id, page_token, timeout):
    try:
        import grpc
        from google.protobuf.runtime_version import VersionError
    except (ImportError, OSError):
        raise StreamError('UNSUPPORTED') from None
    try:
        from . import youtube_stream_list_pb2 as schema
    except (ImportError, VersionError):
        raise StreamError('UNSUPPORTED') from None
    async with grpc.aio.secure_channel(HOST, grpc.ssl_channel_credentials(), options=(
        ('grpc.max_receive_message_length', MAX_STREAM_BYTES),
        ('grpc.enable_retries', 0),
    )) as channel:
        async with aclosing(_read_channel(grpc, schema, channel, token, chat_id, page_token, timeout)) as documents:
            async for document in documents:
                yield document
