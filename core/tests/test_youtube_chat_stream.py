"""Contract test of the real gRPC client against an isolated loopback peer."""
import asyncio
from contextlib import aclosing

import pytest

from mymio_heart import youtube_chat_stream as stream


def test_stream_list_keeps_existing_rest_event_contract_and_cancels_the_rpc():
    grpc = pytest.importorskip('grpc')
    from mymio_heart import youtube_stream_list_pb2 as schema

    async def scenario():
        started, cancelled = asyncio.Event(), asyncio.Event()

        async def receive(request, context):
            assert context.invocation_metadata()[-1] == ('authorization', 'Bearer isolated-token')
            assert request.live_chat_id == 'chat-1'
            assert request.page_token == 'resume-1'
            assert list(request.part) == ['id', 'snippet', 'authorDetails']
            message = schema.LiveChatMessage(id='message-1', snippet={
                'type': schema.LiveChatMessageSnippet.TEXT_MESSAGE_EVENT, 'live_chat_id': 'chat-1',
                'author_channel_id': 'UC' + 'a' * 22, 'published_at': '2026-11-27T10:00:00Z',
                'text_message_details': {'message_text': 'Zażółć gęślą jaźń'},
            }, author_details={'channel_id': 'UC' + 'a' * 22, 'display_name': 'Żółw', 'is_chat_moderator': True})
            deleted = schema.LiveChatMessage(id='deleted-1', snippet={
                'type': schema.LiveChatMessageSnippet.TOMBSTONE, 'live_chat_id': 'chat-1',
                'published_at': '2026-11-27T10:00:01Z',
            })
            poll = schema.LiveChatMessage(id='poll-1', snippet={
                'type': schema.LiveChatMessageSnippet.POLL_EVENT, 'live_chat_id': 'chat-1',
                'poll_details': {'status': schema.LiveChatPollDetails.ACTIVE, 'metadata': {
                    'question_text': 'Next game?', 'options': [{'option_text': 'A', 'tally': 0}, {'option_text': 'B'}],
                }},
            })
            finished = schema.LiveChatMessage(id='end-1', snippet={
                'type': schema.LiveChatMessageSnippet.CHAT_ENDED_EVENT, 'live_chat_id': 'chat-1',
                'published_at': '2026-11-27T10:00:02Z',
            })
            try:
                yield schema.LiveChatMessageListResponse(
                    items=[message, deleted], active_poll_item=poll, next_page_token='resume-2',
                )
                yield schema.LiveChatMessageListResponse(items=[finished], next_page_token='resume-3')
                started.set()
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        server = grpc.aio.server()
        server.add_generic_rpc_handlers([grpc.method_handlers_generic_handler(
            'youtube.api.v3.V3DataLiveChatMessageService', {'StreamList': grpc.unary_stream_rpc_method_handler(
                receive, request_deserializer=schema.LiveChatMessageListRequest.FromString,
                response_serializer=schema.LiveChatMessageListResponse.SerializeToString,
            )},
        )])
        port = server.add_insecure_port('127.0.0.1:0')
        await server.start()
        try:
            async with grpc.aio.insecure_channel(f'127.0.0.1:{port}') as channel:
                async with aclosing(stream._read_channel(grpc, schema, channel, 'isolated-token',
                                                          'chat-1', 'resume-1', 5)) as documents:
                    first = await anext(documents)
                    assert first['nextPageToken'] == 'resume-2'
                    assert [item['id'] for item in first['items']] == ['message-1', 'deleted-1']
                    assert first['items'][0]['snippet']['textMessageDetails']['messageText'] == 'Zażółć gęślą jaźń'
                    assert first['items'][0]['authorDetails']['isChatModerator'] is True
                    assert first['items'][1]['snippet']['type'] == 'tombstone'
                    metadata = first['activePollItem']['snippet']['pollDetails']['metadata']
                    assert metadata == {'status': 'ACTIVE', 'questionText': 'Next game?',
                                        'options': [{'optionText': 'A', 'tally': 0}, {'optionText': 'B'}]}
                    assert (await anext(documents))['offlineAt'] == '2026-11-27T10:00:02Z'
                    await asyncio.wait_for(started.wait(), 1)
                await asyncio.wait_for(cancelled.wait(), 1)
        finally:
            await server.stop(0)

    asyncio.run(scenario())
