"""Queue-owned donation preparation; financial admission never waits for AI."""
from copy import deepcopy

from .moderation import filtered_text
from .schemas import ModerationSettings


def matching_voice_rule(settings, options, *, amount, text, tier=None):
    if not options['routing']:
        return None
    return next((rule for rule in sorted(settings.rules, key=lambda value: value.min_amount, reverse=True)
                 if amount >= rule.min_amount and (not rule.command or text is not None and text.startswith(rule.command))
                 and (not rule.tier or tier == rule.tier)), None)


def routed_profile_id(settings, options, requested_profile_id, rule):
    return requested_profile_id or options['profile_id'] or (rule.profile_id if rule else None) or settings.default_profile_id


def reply_speech_language(item):
    if item.get('kind') != 'reply':
        return None
    from .language_codes import speech_language_id

    if item.get('source') == 'assistant':
        # The queued plan comes from the generated reply. Review may use a
        # different language model from the native voice.
        plan = item.get('_speech_plan')
        if isinstance(plan, dict) and (target := speech_language_id(plan.get('language'))):
            return target
    context = item.get('_review_context')
    return speech_language_id(context.get('language')) if isinstance(context, dict) else None


def refresh_saved_reactions(store, item, spoken):
    """Rebuild legacy spoken names from the retained words without rerunning repair."""
    from .chat_triggers import action_marker_and_body
    from .donation_analysis import AnalysisSettings, prepare_reactions, prepare_reading, settings

    captured = item.get('_analysis_settings') or settings(store)
    previous = item.get('_donation_analysis') or {}
    emotes = {emote['name']: emote for emote in item.get('_analysis_emotes') or item.get('emotes') or ()}
    profile = store.find('profiles', item['profile_id']) if item.get('profile_id') else None
    checkpoint_id = (profile or {}).get('checkpoint_id')
    if any(isinstance(edit, dict) and edit.get('kind') in ('emoji', 'emoticon', 'seven_tv')
           for edit in previous.get('changes') or ()):
        rules = AnalysisSettings.model_validate(captured).model_dump()
        _, body = action_marker_and_body(item, item['text'])
        return prepare_reading(body, rules, previous.get('language') or item.get('_analysis_language') or 'en', emotes,
                               checkpoint_id=checkpoint_id)[0]
    return prepare_reactions(spoken, captured, emotes=emotes, checkpoint_id=checkpoint_id)


def _blocked_trigger(trigger):
    return {**trigger, 'status': 'cancelled', 'input_blocked': True,
            'reason': 'The action message was blocked by the saved text filters.'}


def prepare_impersonation(store, item, reply):
    """Prepare the replacement reading while retaining the donor's visual and financial record."""
    from .chat_triggers import speech_wording
    from .donation_analysis import LANGUAGES, prepare_reactions, prepare_reading, saved_settings
    from .language_codes import persona_reply_languages
    from .processing_presets import alert_policy, alert_store

    workspace = alert_store(store, item)
    rules = ModerationSettings.model_validate(workspace.data.get('live_settings') or {})
    value = saved_settings(workspace).model_dump()
    if item.get('_analysis_settings'):
        value.update(item['_analysis_settings'])
    review_language, speech_language = persona_reply_languages(
        reply.get('language') or item.get('_analysis_language') or 'en', reply.get('custom_reply_language'))
    spoken = filtered_text(reply['text'], rules, native_speech=True)
    emotes = {entry['name']: entry for entry in item.get('_analysis_emotes') or item.get('emotes') or ()}
    profile = workspace.find('profiles', item['profile_id']) if item.get('profile_id') else None
    checkpoint_id = (profile or {}).get('checkpoint_id')
    if value['enabled']:
        reading_language = review_language if review_language in LANGUAGES else item.get('_analysis_language')
        spoken = prepare_reading(spoken, value, reading_language if reading_language in LANGUAGES else 'en', emotes,
                                 checkpoint_id=checkpoint_id)[0]
    else:
        spoken = prepare_reactions(spoken, value, emotes=emotes, checkpoint_id=checkpoint_id)
    spoken = filtered_text(spoken, rules, native_speech=True).strip()
    if len(spoken) > 5000:
        raise ValueError('The persona reading is too long for a Live alert.')

    old_spoken = speech_wording(item)
    if spoken == old_spoken:
        return {}

    policy = alert_policy(item)
    mode = policy['review']['mode'] if policy else (store.data.get('live_queue_settings') or {}).get('review_mode', 'llm')
    moderation = reply.get('moderation') or {}
    hold = reply.get('completion_warning') or moderation.get('decision') in ('block', 'hold')
    previous = item.get('_donation_analysis')
    changes = {
        'spoken_text': spoken,
        '_native_reactions_prepared': True,
        '_spoken_action_removed': True,
        '_speech_language': speech_language,
        '_speech_plan': None,
    }
    if previous:
        edit = {'kind': 'persona_impersonation', 'before': old_spoken, 'after': spoken}
        receipt = {**previous, 'spoken_text': spoken, 'native_reactions_prepared': True,
                   'changes': [*previous.get('changes', []), edit]}
        changes.update(_donation_analysis=receipt, analysis={**(item.get('analysis') or {}),
                       'changed': True, 'change_count': len(receipt['changes'])})
    if hold or mode == 'manual':
        reason = ('The persona reading needs your review before playback.' if not hold else
                  'Check this persona reading before playback. ' + str(moderation.get('reason') or ''))
        changes.update(status='held', reviewed_by=None, review_reason=reason[:500], delivery_phase=None)
    elif mode == 'llm':
        from .chat import review_resolution

        assigned = policy['review']['model_id'] if policy else None
        selected = review_resolution(store, review_language, model_id=assigned, use_saved=policy is None)
        context = {'language': review_language, 'model_id': selected['selected_model_id'] or selected['requested_model_id']}
        changes.update(status='reviewing', reviewed_by=None, delivery_phase=None,
                       _review_context=context, review_reason='Checking the persona reading before playback.')
    return changes


def begin_analysis(store, item, received_text, *, preserve_hold=False):
    from .donation_analysis import LANGUAGES, prepare_reactions, saved_settings
    from .processing_presets import alert_policy, alert_store
    policy = alert_policy(item)
    workspace = alert_store(store, item)
    value = saved_settings(workspace)
    kind = item.get("kind", "donation")
    from .chat_triggers import action_marker_and_body
    marker, body = action_marker_and_body(item, item["text"])
    if marker:
        # Removing the marker can expose a second, anchored filter match.
        # The same approved body must go to repair, the persona and speech.
        trigger = item['_chat_trigger']
        try:
            speech = filtered_text(body, ModerationSettings.model_validate(workspace.data['live_settings']), native_speech=True) if body else ''
        except ValueError as error:
            return {**item, 'status':'held', 'reviewed_by':None, 'review_reason':str(error)[:500],
                    'spoken_text':'', '_spoken_action_removed':True,
                    '_chat_trigger': _blocked_trigger(trigger)}
        if speech != body:
            item = {**item, 'text': marker + speech, '_received_text': received_text}
        item = {**item, 'spoken_text':speech, '_spoken_action_removed':True,
                '_chat_trigger':{**trigger, 'resolution':{**trigger['resolution'], 'message':speech.strip()}}}
        body = speech
        if not body:
            return item
    if kind not in ("donation", "reply"):
        return item
    from .seven_tv import matched_cached
    try:
        emotes = matched_cached(store, item["text"])
    except Exception:
        # An optional cached image must not prevent donation admission.
        emotes = []
    profile = store.find("profiles", item["profile_id"]) if item.get("profile_id") else None
    if not value.enabled:
        source = item.get('spoken_text', body)
        spoken = prepare_reactions(source, value.model_dump(), emotes={emote['name']: emote for emote in emotes},
                                   checkpoint_id=(profile or {}).get('checkpoint_id'))
        prepared = {**item, '_native_reactions_prepared': True}
        if emotes:
            prepared['emotes'] = emotes[:64]
        if spoken == source:
            return prepared
        try:
            rules = ModerationSettings.model_validate(workspace.data['live_settings'])
            spoken = filtered_text(spoken, rules, native_speech=True) if spoken else ''
        except ValueError as error:
            return {**prepared, 'status': 'held', 'reviewed_by': None, 'review_reason': str(error)[:500], 'spoken_text': ''}
        return {**prepared, 'spoken_text': spoken}
    if kind == "reply":
        # Generated replies already have their final words and history entry.
        # Apply reading rules, never another spelling/spacing model pass, and
        # keep the streamer's saved donation repair settings unchanged.
        value = value.model_copy(update={"repair_spaces": False, "repair_diacritics": False})
    from .alignment import voice_language_context
    from .language_codes import primary_language
    checkpoint = store.find("checkpoints", profile["checkpoint_id"]) if profile else None
    reply_language = reply_speech_language(item)
    language = (reply_language if reply_language in LANGUAGES else policy['language'] if policy else
                value.language if value.language != "auto" else
                voice_language_context(store, profile, checkpoint)['language'] or primary_language(store))
    speech_language = reply_language or (policy.get('speech_language', policy['language']) if policy else language)
    if not language:
        language = store.data.get("chat_settings", {}).get("language", "en")
    return {**item, "original_text": item["text"], "_received_text": received_text,
            "_analysis_pending": True, "_analysis_settings": value.model_dump(), "_analysis_language": language,
            "_speech_language": speech_language,
            "_analysis_emotes": emotes,
            "_analysis_hold_reason": item.get("review_reason") if preserve_hold else None,
            "status": "reviewing", "reviewed_by": None, "review_reason": ("Preparing reply reading before its configured review." if kind == "reply" else "Preparing donation text before its configured review."),
            "analysis": {"version": 1, "pending": True, "changed": False, "warnings": [], "change_count": 0, "emote_count": 0}}


async def prepare_alert(store, item):
    from .donation_analysis import analyse_text
    from .chat_triggers import action_marker_and_body
    from .processing_presets import alert_store
    original = received = item.get("original_text", item["text"])
    marker, body = action_marker_and_body(item, original)
    fallback_spoken = '' if marker else original
    held = item.get("_analysis_hold_reason")
    blocked = False
    try:
        if marker and body:
            # Retained alerts can predate body filtering at admission even
            # when their spoken text already omits the action marker.
            try:
                rules = ModerationSettings.model_validate(alert_store(store, item).data.get("live_settings") or {})
                body = filtered_text(body, rules, native_speech=True)
            except ValueError:
                blocked = True
                raise
            original = marker + body
            fallback_spoken = body
        emotes = {value["name"]: value for value in item.get("_analysis_emotes", [])}
        result = await analyse_text(store, body, item.get("_analysis_language"),
                                    item.get("_analysis_settings"), emotes, item.get('profile_id'))
        if (not isinstance(result, dict) or not isinstance(result.get("repaired_text"), str)
                or not isinstance(result.get("spoken_text"), str)
                or not 0 < len(result["repaired_text"]) <= 2000-len(marker) or len(result["spoken_text"]) > 5000):
            raise ValueError("Donation preparation returned incomplete text. The received message is kept.")
        # Applying a preset while this pass runs backfills the retained alert
        # with its old policy. Use that receipt before final filtering.
        latest = next((value for value in store.data.get('live_alerts', []) if value['id'] == item['id']), item)
        rules = ModerationSettings.model_validate(alert_store(store, latest).data["live_settings"])
        repaired = filtered_text(result['repaired_text'], rules) if marker else result['repaired_text']
        display = filtered_text(marker + repaired, rules,
                                native_sounds=item.get('source') == 'assistant' and item.get('kind') == 'reply')
        spoken = filtered_text(result["spoken_text"], rules, native_speech=True) if result["spoken_text"].strip() else ""
        result = {**result, "original_text": original, "repaired_text": display, "spoken_text": spoken}
    except ValueError as error:
        # New text must never bypass the streamer's existing filters. Hold an
        # unsuccessful transformation and keep the safe admitted text available.
        display = original
        spoken = fallback_spoken
        held = str(error)[:500]
        result = {"version": 1, "original_text": original, "repaired_text": original, "spoken_text": spoken,
                  "changes": [], "warnings": [held], "repair": {"requested": False, "available": False, "applied": False,
                  "model_id": None, "reason": held}, "emotes": []}
    except Exception:
        display = original
        spoken = fallback_spoken
        result = {"version": 1, "original_text": original, "repaired_text": original, "spoken_text": spoken,
                  "changes": [], "warnings": ["Donation analysis was unavailable. The received text is kept."],
                  "repair": {"requested": False, "available": False, "applied": False, "model_id": None,
                  "reason": "Preparation unavailable."}, "emotes": []}
    changes = {
        "text": display, "spoken_text": spoken, "_analysis_pending": False, "_donation_analysis": result,
        "emotes": result.get("emotes", [])[:64],
        "analysis": {"version": 1, "pending": False, "changed": display != original or spoken != display,
                     "warnings": result.get("warnings", [])[:20], "repair": result.get("repair"),
                     "change_count": len(result.get("changes", [])), "emote_count": len(result.get("emotes", []))},
    }
    if marker:
        changes['_spoken_action_removed'] = True
    if original != received:
        changes.update(original_text=original, _received_text=item.get('_received_text', received))
    trigger = item.get("_chat_trigger")
    if blocked:
        changes["_chat_trigger"] = _blocked_trigger(trigger)
    elif marker and trigger and display != received:
        retained_marker, approved_body = action_marker_and_body(item, display)
        if retained_marker:
            # Keep the admitted action, language and prompt even if its aliases
            # were edited while cleanup ran. The worker checks On/Off again.
            changes["_chat_trigger"] = {**deepcopy(trigger), "resolution": {**trigger["resolution"], "message": approved_body.strip()}}
        else:
            changes["_chat_trigger"] = {**trigger, 'status': 'cancelled', 'input_blocked': True,
                                        'reason': 'Text preparation removed the action marker before approval.'}
    if held:
        changes.update(status="held", reviewed_by=None, review_reason=held)
    return changes
