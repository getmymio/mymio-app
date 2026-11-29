import asyncio
from contextlib import nullcontext
from types import SimpleNamespace

from mymio_heart.speech_scheduler import SpeechScheduler, live_speech_request, speech_admission


def test_due_live_alert_can_overtake_saturated_private_slots_after_maintenance():
    async def exercise():
        engine_access = asyncio.Lock()
        state = SimpleNamespace(store=SimpleNamespace(data={}), synthesis_slots=asyncio.Semaphore(4),
                                speech_scheduler=SpeechScheduler(engine_access))
        order = []
        delivering = False
        await engine_access.acquire()

        async def render(name, scope):
            with scope:
                async with speech_admission(state):
                    order.append(name)

        previews = [asyncio.create_task(render(name, nullcontext())) for name in ('A', 'B', 'C', 'D')]
        await asyncio.sleep(0)
        assert state.synthesis_slots.locked()
        lookahead = asyncio.create_task(render('Live', live_speech_request(lambda: delivering)))
        await asyncio.sleep(0)
        assert state.speech_scheduler.members == 5
        assert not order
        delivering = True
        engine_access.release()
        await asyncio.gather(*previews, lookahead)
        assert order == ['Live', 'A', 'B', 'C', 'D']
        assert not engine_access.locked()
    asyncio.run(exercise())


def test_turn_priority_is_bounded_and_ahead_waits_behind_interactive_requests():
    async def exercise():
        engine_access = asyncio.Lock()
        scheduler = SpeechScheduler(engine_access)
        order = []
        await engine_access.acquire()

        async def render(name, scope):
            with scope:
                async with scheduler.rendering():
                    order.append(name)

        tasks = [asyncio.create_task(render('Preview', nullcontext())),
                 *[asyncio.create_task(render('Live'+str(index), live_speech_request(lambda: True)))
                   for index in range(4)],
                 asyncio.create_task(render('Ahead', live_speech_request(lambda: False))),
                 asyncio.create_task(render('Interactive', nullcontext()))]
        await asyncio.sleep(0)
        engine_access.release()
        await asyncio.gather(*tasks)
        assert order == ['Live0', 'Live1', 'Live2', 'Preview', 'Live3', 'Interactive', 'Ahead']
        assert not engine_access.locked()
    asyncio.run(exercise())


def test_cancelled_priority_owner_and_waiter_leave_following_turn_available():
    async def exercise():
        engine_access = asyncio.Lock()
        scheduler = SpeechScheduler(engine_access)
        order = []
        await engine_access.acquire()

        async def render(name, scope):
            with scope:
                async with scheduler.rendering():
                    order.append(name)

        first = asyncio.create_task(render('Withdrawn', nullcontext()))
        later = asyncio.create_task(render('Survives', nullcontext()))
        live = asyncio.create_task(render('Withdrawn Live', live_speech_request(lambda: True)))
        await asyncio.sleep(0)
        engine_access.release()
        await asyncio.sleep(0)
        # The reservation granted Live its turn, before that task resumed.
        assert scheduler.turn.locked() and not order
        live.cancel()
        first.cancel()
        async with asyncio.timeout(3):
            await asyncio.gather(first, live, return_exceptions=True)
            await later
        assert order == ['Survives'] and scheduler.members == 0
        assert not engine_access.locked()
    asyncio.run(exercise())
