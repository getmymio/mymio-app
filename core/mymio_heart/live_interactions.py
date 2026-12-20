"""Safe, local scene effects and rehearsable interactions for Mymio Live."""
from __future__ import annotations

import asyncio
import logging
import math
import re
from collections import OrderedDict, deque
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import json
import random
import secrets
from time import monotonic, time
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, File, HTTPException, Path as PathParameter, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from .interaction_models import (
    Animate, Branch, Completion, Control, Counter, Facecast, Format, Game, Highlight, Identifier, Impact, Launchpad,
    Layer, Message, Placement, Recipe, Rehearsal, Sample, Score, Settings, Spawn, Timer, Visibility, Wait, flatten,
)
from .production_readiness import workstation
from .storage import new_id
from .youtube_chat import profile_image


BASE = '/api/production/interactions'
OBS_ORIGIN = 'http://127.0.0.1:8765'
ASSETS = Path(__file__).with_name('interaction_assets')
router = APIRouter(prefix=BASE, tags=['Live interactions'])
logger = logging.getLogger(__name__)
NO_CACHE = {'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'}
MAX_PENDING = 24
MAX_HISTORY = 80
MAX_RECEIPTS = 512
MAX_PLAYED = 72
TTL_PREVIEW = 180
MAX_IMAGE = 8 * 1024 * 1024
MAX_ASSET_FILES = 72
AnnotatedMedia = Annotated[str,PathParameter(pattern=r'^[a-f0-9]{32}\.(?:png|jpg|webp|gif)$')]
SUPPORTED_FILES = {'PNG':('png','image/png'), 'JPEG':('jpg','image/jpeg'), 'WEBP':('webp','image/webp'), 'GIF':('gif','image/gif')}
KINDS = frozenset(('manual','donation','chat','reward','speech_end','impact','animation_end','timer_end','milestone'))
COMMAND = re.compile(r'^(![a-zA-Z0-9_-]{1,24})(?:\s|$)')
TOKENS = re.compile(r'\{(actor|amount|currency|platform|text|result|score)\}')
CHAIN = ContextVar('live_interaction_chain', default=())


class _Stopped(Exception):
    pass


def _stamp():
    return datetime.now(timezone.utc).isoformat()


def _milliseconds():
    return round(time()*1000)


def _plain(value, limit):
    return ''.join(char for char in str(value or '')[:limit] if char.isprintable()).strip()


@dataclass(frozen=True)
class Event:
    kind: str
    key: str
    actor: str = ''
    amount: float = 0
    currency: str = ''
    platform: str = ''
    text: str = ''
    reward_id: str = ''
    target: str = ''
    role: str = 'viewer'
    chain: tuple[str, ...] = ()
    picture: str = ''


@dataclass
class Job:
    rule: Recipe
    event: Event
    row: dict
    queued_at: float = field(default_factory=monotonic)
    stop: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass
class SceneState:
    counters: dict = field(default_factory=dict)
    scores: dict = field(default_factory=dict)
    timer: int | None = None

    def leaderboard(self):
        return sorted(({'actor':row['actor'],'score':row['score']} for row in self.scores.values() if row['score'] > 0),
                      key=lambda row:(-row['score'],row['actor'].casefold()))[:20]


@dataclass
class Run:
    event: Event
    scene: SceneState
    preview: bool = False
    prng: random.Random = field(default_factory=lambda:random.Random(secrets.randbits(64)))
    trace: list = field(default_factory=list)
    actions: list = field(default_factory=list)
    offset_ms: int = 0
    result: str = ''

    @property
    def actor_key(self):
        return self.event.actor.casefold() or 'host'

    def current_score(self):
        return self.scene.scores.get(self.actor_key, {}).get('score', 0)

    def text(self, template):
        data = {'actor':self.event.actor or 'Host', 'amount':f'{self.event.amount:g}', 'currency':self.event.currency,
                'platform':self.event.platform, 'text':self.event.text, 'result':self.result, 'score':str(self.current_score())}
        return TOKENS.sub(lambda item:data[item.group(1)], template)[:260]


def _matches(trigger, event):
    if trigger.kind != event.kind or (trigger.platform != 'any' and trigger.platform != event.platform):
        return False
    if trigger.role == 'moderator' and event.role not in ('moderator','broadcaster'):
        return False
    if trigger.kind == 'chat':
        match = COMMAND.match(event.text)
        return bool(match and trigger.command.casefold() == match[1].casefold())
    if trigger.kind == 'reward':
        return event.reward_id == trigger.reward_id
    if trigger.kind in ('donation','speech_end'):
        return event.amount >= trigger.minimum and (not trigger.currency or trigger.currency == event.currency)
    return not trigger.target or trigger.target == event.target


class LiveInteractions:
    def __init__(self, state):
        self.state = state
        self.path = state.store.root / 'live-interactions.json'
        self.media = state.store.root / 'interaction-media'
        self.settings = Settings()
        self.scene = SceneState()
        self.history = []
        self.effects = OrderedDict()
        self.pending = deque()
        self.receipts = OrderedDict()
        self.previews = OrderedDict()
        self.impact_receipts = set()
        self.completed = set()
        self.cooldowns = {}
        self.visibility = {}
        self.wake = asyncio.Event()
        self.paused = False
        self.paused_timer = None
        self.generation = new_id()
        self.feedback_token = secrets.token_urlsafe(20)
        self.active = None
        self.worker = None
        self.listener = None
        self.message = None
        self.load_error = None
        self.persist_at = None
        self._load()

    def _load(self):
        if not self.path.is_file():
            return
        try:
            saved = json.loads(self.path.read_text(encoding='utf-8'))
            settings = Settings.model_validate(saved['settings'])
            runtime = saved.get('runtime', {})
            self.scene = SceneState(runtime.get('counters', {}), runtime.get('scores', {}), runtime.get('timer'))
            self.paused = runtime.get('paused') is True
            remaining = runtime.get('paused_timer')
            self.paused_timer = remaining if self.paused and type(remaining) is int and remaining>0 else None
            if (not isinstance(self.scene.counters, dict) or not isinstance(self.scene.scores, dict)
                    or any(type(n) is not int for n in self.scene.counters.values())
                    or any(not isinstance(row, dict) or type(row.get('score')) is not int or not isinstance(row.get('actor'), str) for row in self.scene.scores.values())
                    or self.scene.timer is not None and type(self.scene.timer) is not int):
                raise ValueError('Invalid saved challenge state')
            self.history = [row for row in saved.get('history', [])[:MAX_HISTORY] if isinstance(row,dict) and isinstance(row.get('id'),str)]
            for row in self.history:
                if row.get('status') in ('queued','running'):
                    row.update(status='stopped', message='Mymio restarted before the interaction finished.')
            self.receipts = OrderedDict((tuple(key), None) for key in saved.get('receipts', [])[-MAX_RECEIPTS:]
                                        if isinstance(key,list) and len(key)==2 and all(isinstance(part,str) for part in key))
            self.settings = settings
        except (OSError, UnicodeError, ValueError, KeyError, TypeError, AttributeError):
            self.scene, self.history, self.receipts = SceneState(), [], OrderedDict()
            self.paused, self.paused_timer = False, None
            self.load_error = 'Saved interactions could not be read. Check live-interactions.json in the Mymio data folder.'
            logger.warning('Unable to read saved interactions.')

    def _write(self, settings=None):
        if self.load_error:
            raise HTTPException(409, self.load_error)
        settings = settings if settings is not None else self.settings
        data = {'settings':settings.model_dump(mode='json'),
                'runtime':{'counters':self.scene.counters,'scores':self.scene.scores,'timer':self.scene.timer,
                           'paused':self.paused,'paused_timer':self.paused_timer},
                'history':self.history,'receipts':list(self.receipts)}
        temporary = self.path.with_suffix('.tmp')
        try:
            temporary.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':')), encoding='utf-8')
            temporary.replace(self.path)
        except OSError:
            raise HTTPException(503, 'Mymio could not save your interactions. Check the data folder and try again.') from None

    def _schedule_save(self):
        if self.persist_at is None:
            self.persist_at = asyncio.get_running_loop().call_later(.45, self._flush)

    def _flush(self):
        if self.persist_at is not None:
            self.persist_at.cancel()
            self.persist_at = None
        if self.load_error:
            return
        try:
            self._write()
        except HTTPException as error:
            self.message = error.detail

    def start(self):
        if not self.worker:
            self.worker = asyncio.create_task(self._run(), name='mymio-live-interactions')

    async def close(self):
        if self.active or self.pending:
            self._stop_all()
        tasks = [task for task in (self.worker,self.listener) if task and not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self.worker = self.listener = None
        if self.persist_at is not None:
            self._flush()

    def _obs(self):
        return getattr(self.state,'obs',None)

    def _buttons(self):
        launchpad = getattr(self.state,'launchpad',None)
        if not launchpad:
            return []
        return [{'id':tile['id'],'name':tile['label'],'board':board['name']} for board in launchpad._boards() for tile in board['tiles']
                if tile.get('behavior') not in ('momentary','prompt')]

    def launchpad_options(self):
        return [{'id':recipe.id,'name':recipe.name} for recipe in self.settings.recipes if recipe.enabled]

    def snapshot(self):
        obs = self._obs()
        return {'settings':self.settings.model_dump(mode='json'), 'paused':self.paused,
                'pending':len(self.pending)+bool(self.active), 'history':self.history,
                'scoreboard':self.scene.leaderboard(), 'counters':self.scene.counters, 'timer_end_ms':self.scene.timer,
                'overlay_url':OBS_ORIGIN+BASE+'/output/', 'portrait_url':OBS_ORIGIN+BASE+'/output/?format=portrait', 'preview_url':BASE+'/preview/',
                'buttons':self._buttons(), 'obs_scene':getattr(obs,'scene',None),
                'obs_scenes':list(getattr(obs,'scenes',())) if getattr(obs,'status',None)=='connected' else [],
                'message':self.load_error or self.message}

    def _eligible(self, kind, platform=''):
        if self.paused or not self.settings.enabled or self.load_error:
            return ()
        return (recipe for recipe in self.settings.recipes if recipe.enabled and recipe.trigger.kind == kind
                and (not platform or recipe.trigger.platform in ('any',platform)))

    def wants(self, kind, platform=''):
        return any(self._eligible(kind, platform))

    def reward_ids(self, platform):
        return {recipe.trigger.reward_id for recipe in self._eligible('reward',platform) if recipe.trigger.reward_id}

    def _listener_signature(self):
        return (self.reward_ids('twitch'), self.reward_ids('kick'),
                *(self.wants('chat',platform) for platform in ('twitch','kick','youtube')))

    def _refresh_listeners(self, before):
        bot = getattr(self.state, 'chatbot_live', None)
        if not bot or before == self._listener_signature():
            return
        if self.listener and not self.listener.done():
            self.listener.cancel()

        async def refresh():
            try:
                await bot.refresh_listeners()
            except Exception:
                self.message = 'Your changes were saved. Reconnect your chat provider to refresh its events.'
                logger.exception('Interaction provider listeners could not update.')

        self.listener = asyncio.create_task(refresh(), name='mymio-interaction-listeners')

    def save(self, settings):
        if settings.revision != self.settings.revision:
            raise HTTPException(409, 'Interactions changed in a different window. Refresh and try again.')
        settings = settings.model_copy(update={'revision':settings.revision+1})
        before = self._listener_signature()
        self._write(settings)
        if self.persist_at is not None:
            self.persist_at.cancel()
            self.persist_at = None
        self.settings = settings
        self.message = None
        if not settings.enabled:
            self._stop_all()
            self._clear_output()
        else:
            self._invalidate_changed_jobs()
            self.visibility = {key:value for key,value in self.visibility.items() if any(layer.id == key for layer in settings.layers)}
        self._refresh_listeners(before)
        self.wake.set()
        return self.snapshot()

    def _rule(self, identifier):
        return next((recipe for recipe in self.settings.recipes if recipe.id==identifier),None)

    def _invalidate_changed_jobs(self):
        if self.active and self._rule(self.active.rule.id) != self.active.rule:
            self.active.stop.set()
        for job in tuple(self.pending):
            if self._rule(job.rule.id) != job.rule:
                self._remove(job, 'This interaction changed while it was waiting.')

    def _remove(self, job, message):
        self.pending.remove(job)
        job.row.update(status='stopped',message=message,finished_at=_stamp())
        self._schedule_save()

    def _stop_all(self):
        for job in tuple(self.pending):
            self._remove(job,'The interaction queue was cleared.')
        if self.active:
            self.active.stop.set()

    def _clear_output(self):
        self.effects.clear()
        self.completed.clear()
        self.impact_receipts.clear()
        self.visibility.clear()
        self.generation = new_id()
        self.feedback_token = secrets.token_urlsafe(20)

    def control(self, action):
        if self.load_error:
            raise HTTPException(409, self.load_error)
        before = self._listener_signature()
        if action in ('clear','pause_clear'):
            self._stop_all()
            self._clear_output()
        if action == 'pause_clear':
            if not self.paused and self.scene.timer:
                self.paused_timer = max(0,self.scene.timer-_milliseconds())
                self.scene.timer = None
            self.paused = True
            self._schedule_save()
        elif action == 'resume':
            if not self.settings.enabled:
                raise HTTPException(409, 'Publish your live interactions before resuming.')
            self.paused = False
            if self.paused_timer:
                self.scene.timer = _milliseconds()+self.paused_timer
                self.paused_timer = None
            self._schedule_save()
        elif action == 'reset_challenge':
            self._stop_all()
            self._clear_output()
            self.scene = SceneState()
            self.paused_timer = None
            self._schedule_save()
        self._refresh_listeners(before)
        self.wake.set()
        return self.snapshot()

    def offer(self, kind, *, key, actor='', amount=0, currency='', platform='', text='', reward_id='', target='', role='viewer', chain=None, picture=''):
        """Trusted local caller only. Never accept raw public events at the renderer endpoint."""
        if kind not in KINDS or not key or not self.wants(kind, platform):
            return 0
        ancestors = CHAIN.get() if chain is None else chain
        if len(ancestors) >= 4:
            return 0
        amount = amount if type(amount) in (int,float) and math.isfinite(amount) and 0 <= amount <= 1_000_000 else 0
        event = Event(kind, sha256(f'{kind}:{platform}:{key}'.encode('utf-8','replace')).hexdigest(),_plain(actor,80),
                      amount,_plain(currency,3).upper(),_plain(platform,20),_plain(text,500),_plain(reward_id,120),_plain(target,72),role,ancestors,
                      picture=profile_image(picture) if platform == 'youtube' else '')
        accepted = 0
        for recipe in self._eligible(kind,platform):
            if recipe.id not in ancestors and _matches(recipe.trigger,event) and self._enqueue(recipe,event):
                accepted += 1
        return accepted

    def run_recipe(self, identifier):
        if not self.settings.enabled or self.paused or self.load_error:
            raise HTTPException(409, self.load_error or 'Publish and resume live interactions before running this action.')
        recipe = self._rule(identifier)
        if not recipe or not recipe.enabled:
            raise HTTPException(404,'That interaction is unavailable. Check your saved interactions.')
        chain = CHAIN.get()
        if identifier in chain or len(chain) >= 4:
            raise HTTPException(409,'This interaction already ran in the current chain.')
        job = self._enqueue(recipe, Event('manual','manual-'+new_id(),'Host',chain=chain))
        if not job:
            raise HTTPException(409,'This interaction could not join the queue. Check the active actions and try again.')
        return job.row['id']

    def _enqueue(self, recipe, event):
        key = (recipe.id,event.key)
        current = self.active if self.active and self.active.rule.id==recipe.id else None
        waiting = [job for job in self.pending if job.rule.id==recipe.id]
        if key in self.receipts or not recipe.steps:
            return None
        if event.kind != 'manual' and monotonic()-self.cooldowns.get(recipe.id, float('-inf')) < recipe.cooldown_seconds:
            return None
        if recipe.policy == 'drop' and (current or waiting):
            return None
        if recipe.policy == 'replace':
            for item in waiting:
                self._remove(item, 'A newer event replaced this interaction.')
            if current:
                current.stop.set()
        if len(self.pending) >= MAX_PENDING:
            return None
        recent = {'id':new_id(),'recipe_id':recipe.id, 'recipe_name':recipe.name,'status':'queued','trigger':event.kind,
                  'created_at':_stamp(),'message':'Waiting to run.','trace':[]}
        job = Job(recipe,event,recent)
        self.pending.append(job)
        self.history.insert(0,recent)
        self.history = self.history[:MAX_HISTORY]
        self.receipts[key] = None
        while len(self.receipts)>MAX_RECEIPTS:
            self.receipts.popitem(last=False)
        if event.kind != 'manual':
            self.cooldowns[recipe.id] = monotonic()
        self._schedule_save()
        self.wake.set()
        return job

    async def _run(self):
        while True:
            self._timer_due()
            self._prune_effects()
            if self.pending:
                job = self.active = self.pending.popleft()
                try:
                    await self._execute(job)
                finally:
                    self.active = None
            else:
                self.wake.clear()
                try:
                    async with asyncio.timeout(.5):
                        await self.wake.wait()
                except TimeoutError:
                    continue

    def _timer_due(self):
        due = self.scene.timer
        if due is None or due > _milliseconds():
            return
        self.scene.timer = None
        self._schedule_save()
        self.offer('timer_end', key=str(due),target='timer')

    def _job_current(self, job):
        if job.stop.is_set() or not self.settings.enabled or self.paused or self._rule(job.rule.id)!=job.rule:
            raise _Stopped

    async def _execute(self, job):
        token = CHAIN.set((*job.event.chain,job.rule.id))
        job.row.update(status='running', message='Running interaction.')
        context = Run(job.event,self.scene,trace=job.row['trace'])
        try:
            if monotonic()-job.queued_at > 90:
                raise HTTPException(409,'This interaction waited too long and was skipped.')
            async with asyncio.timeout(75):
                await self._steps(job.rule.steps, context, job)
            self._job_current(job)
            job.row.update(status='completed',message='Interaction finished.')
        except _Stopped:
            job.row.update(status='stopped',message='This interaction was stopped before its remaining actions.')
        except asyncio.CancelledError:
            job.row.update(status='stopped',message='Mymio closed before this interaction finished.')
            raise
        except (TimeoutError, HTTPException) as error:
            job.row.update(status='failed',message=_plain(error.detail,240) if isinstance(error, HTTPException) else 'This interaction timed out. Check the actions already completed before retrying.')
        except Exception:
            job.row.update(status='failed',message='An action could not finish. Check its settings and try again.')
            logger.exception('A live interaction failed.')
        finally:
            CHAIN.reset(token)
            job.row['finished_at'] = _stamp()
            self._schedule_save()

    def _add_score(self, run, value):
        if run.actor_key not in run.scene.scores and len(run.scene.scores) >= 500:
            victim = min(run.scene.scores, key=lambda key:run.scene.scores[key]['score'])
            if value <= run.scene.scores[victim]['score']:
                return
            run.scene.scores.pop(victim)
        run.scene.scores[run.actor_key] = {'actor':run.event.actor or 'Host', 'score':max(0,min(1_000_000,run.current_score()+value))}

    def _render(self, step, run, **additions):
        effect = step.model_dump(mode='json',exclude_none=True)
        starts = _milliseconds()+run.offset_ms
        duration = 10
        if isinstance(step, Spawn):
            duration = step.ttl
        elif isinstance(step, Animate):
            duration = step.keyframes[-1].at+1.5
        elif isinstance(step, Message):
            duration = step.seconds
            additions['text'] = run.text(step.text)
            if run.event.picture and any(layer.kind == 'card' and layer.id == step.target for layer in self.settings.layers):
                additions['picture'] = run.event.picture
        elif isinstance(step, Game):
            duration = 6
        effect.update(id=new_id(),actor=run.event.actor,starts_at=starts,starts_in_ms=run.offset_ms,
                      expires_at=starts+round(duration*1000),**additions)
        if run.preview:
            run.actions.append(effect)
        else:
            self._prune_effects()
            if len(self.effects)>=MAX_PLAYED:
                raise HTTPException(409,'The overlay has too many active effects. Let them finish or clear the canvas.')
            self.effects[effect['id']] = (effect,run.event,CHAIN.get())
            if isinstance(step, Visibility):
                self.visibility[step.target] = step.visible

    def _branch(self, step, run):
        value = {'amount':run.event.amount, 'score':run.current_score(), 'counter':run.scene.counters.get(step.target,0),
                 'result':run.result}[step.field]
        if step.operator=='eq':
            matches = value == step.value
        elif step.operator=='gte':
            matches = value >= step.value
        else:
            matches = value <= step.value
        return matches

    async def _steps(self, steps, run, job=None):
        for step in steps:
            if job:
                self._job_current(job)
                self._timer_due()
            entry = {'step':step.type,'status':'running','message':'Running this action.'}
            run.trace.append(entry)
            try:
                if isinstance(step, Branch):
                    matched = self._branch(step,run)
                    entry['message'] = 'Condition matched.' if matched else 'Condition did not match. Using the other branch.'
                    await self._steps(step.then if matched else step.otherwise,run,job)
                else:
                    entry['message'] = await self._apply(step,run,job)
                entry['status'] = 'completed'
            except _Stopped:
                entry.update(status='stopped',message='Stopped before finishing this action.')
                raise
            except HTTPException as error:
                entry.update(status='failed',message=_plain(error.detail,200))
                raise
            except asyncio.CancelledError:
                entry.update(status='stopped',message='This action was interrupted before it finished.')
                raise
            except Exception:
                entry.update(status='failed',message='This action could not finish. Check the settings for this step.')
                raise

    async def _apply(self, step, run, job):
        if isinstance(step, Wait):
            if run.preview:
                run.offset_ms += round(step.seconds*1000)
            elif step.seconds:
                try:
                    async with asyncio.timeout(step.seconds):
                        await job.stop.wait()
                        raise _Stopped
                except TimeoutError:
                    pass
            return f'Wait {step.seconds:g} seconds.'
        if isinstance(step, Score):
            self._add_score(run,step.value)
            return f'Viewer score is now {run.current_score()}.'
        if isinstance(step, Counter):
            old = run.scene.counters.get(step.target, 0)
            if step.target not in run.scene.counters and len(run.scene.counters)>=64:
                raise HTTPException(409,'This show already has 64 counters.')
            value = run.scene.counters[step.target] = max(-1_000_000,min(1_000_000,old+step.value))
            if not run.preview and step.threshold is not None and old < step.threshold <= value:
                self.offer('milestone',key=job.row['id']+'-'+step.target, actor=run.event.actor,target=step.target)
            return f'Counter is now {value}.'
        if isinstance(step, Timer):
            now = _milliseconds()+run.offset_ms
            left = max(0,(run.scene.timer or now)-now)
            updated = min(step.max_seconds*1000,max(0,left+step.seconds*1000))
            run.scene.timer = now+updated if updated or left else None
            return f'{math.ceil(updated/1000)} seconds on the challenge timer.'
        if isinstance(step, Game):
            choices = {'coin':['Heads','Tails'],'dice':[str(i) for i in range(1,7)],'wheel':step.choices or ['Blue','Red','Green']}[step.game]
            run.result = run.prng.choice(choices)
            self._render(step,run,result=run.result, choices=choices)
            return f'Result: {run.result}.'
        if isinstance(step, (Spawn, Animate, Visibility, Message)):
            self._render(step,run)
            return {'spawn':'Spawn objects on the canvas.','animate':'Play the layer animation.',
                    'visibility':'Update layer visibility.','message':'Show the message.'}[step.type]
        if run.preview:
            return {'highlight':'Would add a private highlight request.','highlight_request':'Would add a private highlight request.',
                    'launchpad':'Would run the linked Launchpad button.','facecast':'Would trigger the selected Facecast effect.'}[step.type]
        if isinstance(step, Highlight):
            highlights = getattr(self.state,'viewer_highlights',None)
            if not highlights:
                raise HTTPException(409,'Viewer highlights is unavailable.')
            await highlights.request(viewer=run.event.actor or 'Host',text=run.text(step.text) or run.event.text,event_id=run.event.key)
            return 'Sent to private highlight review.'
        if isinstance(step, Facecast):
            callback = getattr(self.state,'interaction_facecast',None)
            if not callback:
                raise HTTPException(409,'Connect Facecast to run this effect.')
            await callback(run.event.actor or 'Host',step.target,job.row['id'])
            return 'Facecast effect triggered.'
        if isinstance(step, Launchpad):
            launchpad = getattr(self.state,'launchpad',None)
            if not launchpad or not any(button['id']==step.target for button in self._buttons()):
                raise HTTPException(409,'The selected Launchpad button is unavailable. Choose a button that runs with one press.')
            def check_current(_):
                self._job_current(job)
            await launchpad._run_tile(step.target,wait=True,check_current=check_current)
            return 'Launchpad action finished.'
        raise HTTPException(422,'That interaction action is unavailable.')

    def _prune_effects(self):
        now = _milliseconds()
        expired = {identifier for identifier,(effect,_,_) in self.effects.items() if effect['expires_at']<=now}
        if expired:
            for identifier in expired:
                self.effects.pop(identifier,None)
            self.impact_receipts = {pair for pair in self.impact_receipts if pair[0] not in expired}
            self.completed.difference_update(expired)

    async def rehearse(self, body):
        sample = body.sample.model_dump(exclude_none=True)
        event = Event(key='rehearsal',**sample)
        trial = Run(event,SceneState(),preview=True,prng=random.Random(body.seed))
        matched = event.kind=='manual' or _matches(body.recipe.trigger,event)
        if matched:
            trial.trace.append({'step':'trigger','status':'completed','message':'The preview event matched this interaction.'})
            await self._steps(body.recipe.steps,trial)
        else:
            trial.trace.append({'step':'trigger','status':'skipped','message':'The sample did not match the trigger settings. Check the platform, command, reward or amount.'})
        token = new_id()
        layers = body.layers if body.layers is not None else self.settings.layers
        result = {'matched':matched,'trace':trial.trace,'actions':trial.actions,'scoreboard':trial.scene.leaderboard(),
                  'counters':trial.scene.counters,'timer_end_ms':trial.scene.timer,'preview_url':f'{BASE}/preview/?token={token}'}
        self.previews[token] = (monotonic()+TTL_PREVIEW,trial.actions,layers,trial.scene,body.sample.model_dump(mode='json'))
        while len(self.previews)>14:
            self.previews.popitem(last=False)
        return result

    def _layers(self,layers,visibility,preview=False):
        scene_name = getattr(self._obs(),'scene',None)
        result = []
        for layer in layers:
            if not (preview or layer.shared or not layer.scenes or scene_name in layer.scenes):
                continue
            row = layer.model_dump(mode='json',exclude_none=True)
            row['visible'] = visibility.get(layer.id,layer.visible)
            result.append(row)
        return result

    def surface(self, *, private=False, token=None):
        base = {'revision':self.settings.revision,'actions':[],'scoreboard':[],'counters':{},'timer_end_ms':None,'sample':None}
        if private:
            if token is None:
                return {**base,'paused':False,'generation':f'preview-{self.settings.revision}',
                        'layers':self._layers(self.settings.layers,{},preview=True)}
            preview = self.previews.get(token)
            if not preview or monotonic()>=preview[0]:
                self.previews.pop(token,None)
                raise HTTPException(404,'This private rehearsal expired. Run it again from Streamer.')
            _,actions,layers,scene,sample = preview
            # Renderer uses this origin once, so first loading the preview never skips short effects.
            origin = _milliseconds()
            return {**base,'paused':False,'generation':token,'layers':self._layers(layers,{},preview=True),
                    'actions':[dict(effect,starts_at=origin+effect['starts_in_ms'],
                                    expires_at=origin+effect['starts_in_ms']+effect['expires_at']-effect['starts_at']) for effect in actions],
                    'scoreboard':scene.leaderboard(),'counters':scene.counters,'timer_end_ms':scene.timer,'sample':sample}
        self._prune_effects()
        paused = self.paused or not self.settings.enabled or bool(self.load_error)
        return {**base,'generation':self.generation,'paused':paused,'feedback_token':self.feedback_token,
                'layers':[] if paused else self._layers(self.settings.layers,self.visibility),
                'actions':[] if paused else [effect for effect,_,_ in self.effects.values()],
                'scoreboard':self.scene.leaderboard(),'counters':self.scene.counters,'timer_end_ms':self.scene.timer}

    def impact(self, body):
        self._prune_effects()
        row = self.effects.get(body.effect_id)
        if self.paused or not self.settings.enabled or not row:
            return False
        effect,event,chain = row
        target = next((layer for layer in self._layers(self.settings.layers,self.visibility) if layer['id']==body.target_id),None)
        receipt = (body.effect_id,body.object_id)
        if (effect['type']!='spawn' or not effect.get('interactive') or body.object_id>=effect['count']
                or not target or target['kind']!='zone' or not target['visible'] or receipt in self.impact_receipts
                or effect.get('target') and effect['target']!=body.target_id):
            return False
        self.impact_receipts.add(receipt)
        self.offer('impact',key=f'{body.effect_id}:{body.object_id}',actor=event.actor,platform=event.platform,target=body.target_id,chain=chain,picture=event.picture)
        return True

    def complete(self, body):
        self._prune_effects()
        row = self.effects.get(body.effect_id)
        if self.paused or not self.settings.enabled or not row or body.effect_id in self.completed:
            return False
        effect,event,chain = row
        if (effect['type']!='animate' or body.target_id!=effect['target']
                or _milliseconds() < effect['starts_at']+effect['keyframes'][-1]['at']*1000-180):
            return False
        self.completed.add(body.effect_id)
        self.offer('animation_end',key=body.effect_id,actor=event.actor,platform=event.platform,target=effect['target'],chain=chain,picture=event.picture)
        return True

    async def attach(self, body):
        obs = self._obs()
        if not obs or obs.status!='connected':
            raise HTTPException(409,'Connect OBS before adding a Browser Source.')
        size = (720,1280) if body.format=='portrait' else (1280,720)
        name = 'Mymio Live Interactions'+(' Portrait' if body.format=='portrait' else '')
        path = BASE+'/output/'
        url = OBS_ORIGIN+path+('?format=portrait' if body.format=='portrait' else '')
        async with obs.commands:
            socket = obs._connected_socket()
            scene_list = await obs._request(socket,'GetSceneList',{},'OBS could not read its scenes.')
            if not any(row.get('sceneName')==body.scene for row in scene_list.get('scenes',[]) if isinstance(row,dict)):
                raise HTTPException(409,'This scene is no longer available in OBS.')
            if getattr(getattr(self.state,'obs_audio_mixer',None),'privacy_active',False):
                raise HTTPException(409,'Turn off Privacy Shield before changing OBS sources.')
            inputs = await obs._request(socket,'GetInputList',{},'OBS could not inspect its existing sources.')
            if any(input.get('inputName')==name for input in inputs.get('inputs',[]) if isinstance(input,dict)):
                prior = await obs._request(socket,'GetInputSettings',{'inputName':name},'OBS could not check the existing source.')
                expected = urlsplit(url)
                try:
                    actual = urlsplit((prior.get('inputSettings') or {}).get('url',''))
                    managed = (prior.get('inputKind')=='browser_source' and actual.scheme=='http'
                               and actual.hostname in ('127.0.0.1','localhost','::1') and actual.port==expected.port
                               and (actual.path,actual.query)==(expected.path,expected.query))
                except (TypeError,ValueError):
                    managed = False
                if not managed:
                    raise HTTPException(409,'Another OBS source already uses this name. Copy the Browser Source URL and add it with a different name.')
                items = await obs._request(socket,'GetSceneItemList',{'sceneName':body.scene},'OBS could not inspect that scene.')
                if not any(row.get('sourceName')==name for row in items.get('sceneItems',[]) if isinstance(row,dict)):
                    await obs._request(socket,'CreateSceneItem',{'sceneName':body.scene,'sourceName':name,'sceneItemEnabled':False},
                                       'OBS did not confirm the new source placement.')
            else:
                await obs._request(socket,'CreateInput',{'sceneName':body.scene,'inputName':name,'inputKind':'browser_source',
                                   'sceneItemEnabled':False,'inputSettings':{'url':url,'width':size[0],'height':size[1],'shutdown':True}},
                                   'OBS did not confirm the Browser Source.')
        return {'scene':body.scene,'url':url,'message':'OBS source is ready. Check the source in OBS before showing it.'}


def _local(request, write=False):
    state = workstation(request,write)
    origin = request.headers.get('origin')
    if origin is not None and origin not in state.allowed_origins and origin != f'{request.url.scheme}://{request.url.netloc}':
        raise HTTPException(403,'Open this tool from Mymio Live on the local computer.')
    return state.live_interactions


def _result(value):
    return JSONResponse(value,headers=NO_CACHE)


@router.get('')
async def status(request:Request):
    return _result(_local(request).snapshot())


@router.put('')
async def save(settings:Settings,request:Request):
    return _result(_local(request,True).save(settings))


@router.post('/rehearse')
async def rehearse(body:Rehearsal,request:Request):
    return _result(await _local(request,True).rehearse(body))


@router.post('/recipes/{identifier}/run',status_code=202)
async def invoke(identifier:Identifier,request:Request):
    run = _local(request,True).run_recipe(identifier)
    return JSONResponse({'run_id':run,'message':'Interaction queued.'},status_code=202,headers=NO_CACHE)


@router.post('/control')
async def control(body:Control,request:Request):
    return _result(_local(request,True).control(body.action))


@router.post('/obs')
async def place(body:Placement,request:Request):
    return _result(await _local(request,True).attach(body))


def _check_image(contents):
    from PIL import Image, UnidentifiedImageError
    try:
        with Image.open(BytesIO(contents)) as image:
            if (image.format not in SUPPORTED_FILES or max(image.size)>4096 or image.width*image.height>12_000_000
                    or getattr(image,'n_frames',1)>160):
                raise ValueError
            result = SUPPORTED_FILES[image.format]
            image.verify()
            return result
    except (Image.DecompressionBombError,UnidentifiedImageError,ValueError,OSError):
        raise HTTPException(422,'Choose a PNG, JPEG, WebP or GIF up to 4096 pixels per side and 160 animation frames.') from None


@router.post('/media',status_code=201)
async def upload(request:Request,file:UploadFile=File(...)):
    tools = _local(request,True)
    try:
        contents = await file.read(MAX_IMAGE+1)
    finally:
        await file.close()
    if not contents or len(contents)>MAX_IMAGE:
        raise HTTPException(413,'Choose an image smaller than 8 MB.')
    extension,_ = await asyncio.to_thread(_check_image,contents)
    media = tools.media
    if media.is_symlink() or media.resolve() != media:
        raise HTTPException(409,'The interaction image folder is linked elsewhere. Check the data folder.')
    name = f'{new_id()}.{extension}'
    try:
        media.mkdir(exist_ok=True)
        if len(list(media.iterdir())) >= MAX_ASSET_FILES:
            raise HTTPException(409,'This workspace has reached its 72-image capacity.')
        (media/name).write_bytes(contents)
    except OSError:
        raise HTTPException(503,'Mymio could not save the image. Check the data folder.') from None
    return JSONResponse({'src':f'{BASE}/media/{name}','name':_plain(file.filename,120)},status_code=201,headers=NO_CACHE)


@router.get('/media/{name}',include_in_schema=False)
async def media(name:AnnotatedMedia,request:Request):
    directory = _local(request).media
    path = directory/name
    if path.resolve()!=path or not path.is_file():
        raise HTTPException(404,'This image is unavailable.')
    mime = next(mime for suffix,mime in SUPPORTED_FILES.values() if name.endswith('.'+suffix))
    return FileResponse(path,media_type=mime,headers={**NO_CACHE,'Content-Security-Policy':"default-src 'none'; sandbox"})


@router.get('/{surface}/',include_in_schema=False)
async def browser(surface:Literal['output','preview'],request:Request):
    _local(request)
    path = ASSETS/'interaction.html'
    if not path.is_file():
        raise HTTPException(503,'The interaction canvas files are unavailable.')
    scheme = 'wss' if request.url.scheme=='https' else 'ws'
    ancestors = "'none'" if surface=='output' else "'self' http://127.0.0.1:3002 http://localhost:3002"
    policy = (f"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' {scheme}://{request.url.netloc}; "
              f"img-src 'self' data: blob: https://yt3.ggpht.com https://yt3.googleusercontent.com; media-src 'self' blob:; frame-src 'self'; frame-ancestors {ancestors}; object-src 'none'; base-uri 'none'")
    return FileResponse(path,headers={**NO_CACHE,'Content-Security-Policy':policy})


@router.get('/assets/{name}',include_in_schema=False)
async def asset(name:Literal['interaction.css','interaction.js','interaction-graphics.js'],request:Request):
    _local(request)
    path = ASSETS/name
    if not path.is_file():
        raise HTTPException(404,'This interaction canvas asset is unavailable.')
    return FileResponse(path,media_type='application/javascript' if name.endswith('.js') else 'text/css',headers=NO_CACHE)


@router.get('/output/state',include_in_schema=False)
async def output_state(request:Request,format:Format='landscape'):
    return _result(_local(request).surface())


@router.get('/preview/state',include_in_schema=False)
async def preview_state(request:Request,format:Format='landscape',token:Identifier | None=None):
    return _result(_local(request).surface(private=True,token=token))


def _feedback(request):
    tools = _local(request)
    token = request.headers.get('x-mymio-interaction-token','')
    if (request.headers.get('x-mymio-interactions')!='1' or not token.isascii() or not secrets.compare_digest(token,tools.feedback_token)):
        raise HTTPException(403,'Feedback is reserved for the current local OBS interaction canvas.')
    return tools


@router.post('/output/impact',include_in_schema=False)
async def impact(body:Impact,request:Request):
    return _result({'accepted':_feedback(request).impact(body)})


@router.post('/output/complete',include_in_schema=False)
async def complete(body:Completion,request:Request):
    return _result({'accepted':_feedback(request).complete(body)})
