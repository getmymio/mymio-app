"""Owned, bounded local GGUF inference process. No network or external tools."""
from __future__ import annotations

import contextlib
import ctypes
from itertools import permutations
import json
import math
import os
from pathlib import Path
import re
import sys
import time
import gc

from .chat_hardware import DEVICES, GPU_BACKENDS, gpu_layer_limit, native_devices, resolve_device

FORMATS = {'qwen-nonthinking', 'chatml', 'llama-3', 'gguf-native', 'gemma4'}
_STOP_TOKENS = {
    'llama-3': ['<|eot_id|>', '<|end_of_text|>', '<|eom_id|>'],
    'gguf-native': [],
    'gemma4': ['<turn|>', '<eos>'],
}
_GEMMA_CONTROL = re.compile(r'<(?:\|(?:turn|channel|think\|)|(?:turn|channel)\|)>', re.IGNORECASE)
MAX_REQUEST_BYTES = 131072
MAX_RESPONSE_BYTES = 65536


def effective_cpu_threads(requested=0):
    if type(requested) is not int or not 0 <= requested <= 64:
        raise ValueError('Choose an automatic CPU thread count or a value from 1 to 64.')
    available = max(1, os.cpu_count() or 1)
    return max(1, min(8, available // 2)) if requested == 0 else min(requested, available)


def cpu_thread_settings(requested=0):
    threads = effective_cpu_threads(requested)
    # Preserve the prior llama.cpp automatic prompt-batch behavior. An explicit
    # user limit caps both prompt processing and token generation.
    batch = max(1, os.cpu_count() or 1) if requested == 0 else threads
    return threads, batch


class ContextBudgetExceeded(ValueError):
    pass


class ChatFormatUnsupported(ValueError):
    pass


class ChatRuntimeUnavailable(RuntimeError):
    pass


def _gguf_library():
    try:
        import llama_cpp
    except (ImportError, OSError, RuntimeError) as error:
        raise ChatRuntimeUnavailable('The GGUF runtime could not be started.') from error
    isolated = os.getenv('MYMIO_GGUF_RUNTIME')
    if isolated and not Path(llama_cpp.__file__).resolve().is_relative_to(Path(isolated).resolve()):
        raise ChatRuntimeUnavailable('The isolated Vulkan runtime could not be loaded.')
    return llama_cpp


def safe_message_content(content):
    """Keep literal role delimiters in questionnaire data out of chat framing."""
    content = content.replace('<|', '‹|').replace('|>', '|›')
    for token in ('<start_of_turn>', '<end_of_turn>', '<bos>', '<eos>',
                  '<start_of_image>', '<end_of_image>'):
        content = content.replace(token, '‹' + token[1:-1] + '›')
    return content


def chatml(messages: list[dict[str, str]], *, nonthinking: bool = True) -> str:
    # Content cannot inject role delimiter tokens. Semantic prompt injection is
    # still a model limitation; moderation remains separate and fail-closed.
    parts = []
    for message in messages:
        content = safe_message_content(message['content'])
        parts.append(f"<|im_start|>{message['role']}\n{content}<|im_end|>\n")
    # Qwen3 non-thinking format: close the empty reasoning block ourselves.
    return ''.join(parts) + '<|im_start|>assistant\n' + ('<think>\n\n</think>\n\n' if nonthinking else '')


def validate_messages(messages):
    if not isinstance(messages, list) or not 1 <= len(messages) <= 16:
        raise ValueError('The chat message list is invalid.')
    if any(not isinstance(item, dict) or item.get('role') not in ('system', 'user', 'assistant') or not isinstance(item.get('content'), str) for item in messages):
        raise ValueError('The chat message roles or content are invalid.')
    if any('\0' in item['content'] for item in messages):
        raise ValueError('The chat message contains an invalid null character.')


def format_prompt(messages, chat_format='qwen-nonthinking'):
    if chat_format not in FORMATS or chat_format == 'gguf-native':
        raise ValueError('This model has no supported, verified chat format.')
    validate_messages(messages)
    if chat_format == 'gemma4':
        turns = []
        for message in messages:
            role = 'model' if message['role'] == 'assistant' else message['role']
            content = safe_message_content(message['content'])
            turns.append(f'<|turn>{role}\n{content}<turn|>\n')
        # Gemma 4 adds BOS through the tokenizer. Thinking is opt-in via a
        # control token, which ordinary conversational replies omit.
        return ''.join(turns) + '<|turn>model\n'
    if chat_format != 'llama-3':
        return chatml(messages, nonthinking=chat_format == 'qwen-nonthinking')
    pieces = ['<|begin_of_text|>']
    for message in messages:
        content = safe_message_content(message['content'])
        pieces.append(f"<|start_header_id|>{message['role']}<|end_header_id|>\n\n{content}<|eot_id|>")
    return ''.join(pieces) + '<|start_header_id|>assistant<|end_header_id|>\n\n'


def native_prompt(model, library, messages):
    """Use the owned native formatter, never Python or downloaded model code."""
    validate_messages(messages)
    metadata = getattr(model, 'metadata', {})
    template = metadata.get('tokenizer.chat_template') or metadata.get('tokenizer.chat_template.default')
    if not isinstance(template, str) or not template.strip() or '\0' in template or len(template.encode('utf-8')) > 65536:
        raise ChatFormatUnsupported('This GGUF needs a supported embedded chat template or an explicit known chat format.')
    if not hasattr(library, 'llama_chat_apply_template') or not hasattr(library, 'llama_chat_message'):
        raise ChatFormatUnsupported('This local runtime does not support native GGUF chat templates. Update the runtime or select a known format.')
    # Native llama.cpp accepts role/content strings; neutralize known role-token
    # delimiters in user-controlled content just as the fixed formats do.
    values = [(item['role'].encode(), safe_message_content(item['content']).encode('utf-8')) for item in messages]
    chat = (library.llama_chat_message * len(values))(*(library.llama_chat_message(role, content) for role, content in values))
    buffer = ctypes.create_string_buffer(MAX_REQUEST_BYTES)
    length = library.llama_chat_apply_template(template.encode('utf-8'), chat, len(values), True, buffer, MAX_REQUEST_BYTES)
    if length <= 0 or length >= MAX_REQUEST_BYTES:
        raise ChatFormatUnsupported('The embedded GGUF chat template is unsupported or produced an oversized prompt. Select a known format.')
    prompt = buffer.raw[:length].decode('utf-8')
    if not prompt.strip():
        raise ChatFormatUnsupported('The embedded GGUF chat template produced an empty prompt.')
    return prompt


def prompt_tokens(model, messages, max_tokens, chat_format='qwen-nonthinking', library=None):
    prompt = native_prompt(model, library, messages) if chat_format == 'gguf-native' else format_prompt(messages, chat_format)
    # Llama-3 includes its BOS explicitly. Other families follow their tokenizer
    # metadata; passing exact token IDs also avoids a second BOS in completion.
    add_bos = chat_format != 'llama-3'
    native = getattr(model, '_model', None)
    if add_bos and native is not None:
        add_bos = bool(native.add_bos_token())
    if chat_format == 'gguf-native' and native is not None:
        bos_id = model.token_bos()
        bos_text = native.token_get_text(bos_id) if bos_id >= 0 else ''
        if bos_text and prompt.startswith(bos_text):
            add_bos = False
    tokens = model.tokenize(prompt.encode('utf-8'), add_bos=add_bos, special=True)
    if len(tokens) + max_tokens > model.n_ctx():
        raise ContextBudgetExceeded('Shorten your persona answers or message to fit this model.')
    return prompt, tokens


def checked_prompt(model, messages: list[dict[str, str]], max_tokens: int, chat_format='qwen-nonthinking', library=None) -> str:
    return prompt_tokens(model, messages, max_tokens, chat_format, library)[0]


def fact_reply_grammar(messages):
    """Constrain the evidence header while leaving the spoken answer open."""
    validate_messages(messages)
    prefix = '<public_reference_data>'
    body = messages[-1]['content']
    if messages[-1]['role'] != 'user' or not body.startswith(prefix):
        raise ValueError('The persona reply is missing its evidence block.')
    raw, closing, _ = body[len(prefix):].partition('</public_reference_data>')
    if not closing or len(raw) > 8192:
        raise ValueError('The persona evidence block is invalid.')
    try:
        reports = json.loads(raw)['reports']
        if not isinstance(reports, list) or not 1 <= len(reports) <= 3:
            raise ValueError('Invalid report count')
        ids = [report['id'] for report in reports]
        if any(type(identifier) is not int or not 1 <= identifier <= 3 for identifier in ids) or len(set(ids)) != len(ids):
            raise ValueError('Invalid report IDs')
    except (KeyError, ValueError, TypeError, RecursionError) as error:
        raise ValueError('The persona evidence block has invalid report IDs.') from error
    headers = ['[]']
    for count in range(1, len(ids) + 1):
        headers.extend('[' + ','.join(map(str, group)) + ']' for group in permutations(ids, count))
    choices = ' | '.join(map(json.dumps, headers))
    return f'root ::= header "\\n" reply\nheader ::= {choices}\n' + r'reply ::= [^\x00-\x20\x7f] [^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*'


class Worker:
    def __init__(self):
        self.model = None
        self.signature = None
        self.device = 'cpu'
        self.gpu_layers = 0
        self.device_message = None
        self.library = None

    def close(self):
        if self.model is not None:
            self.model.close()
            self.model = None
        self.signature = None

    def _load(self, payload, context_length, cpu_threads, batch_threads, device, layers, message):
        arguments = {'model_path': payload['model_path'], 'n_ctx': context_length, 'n_batch': 256,
                     'n_threads': cpu_threads, 'n_threads_batch': batch_threads,
                     'no_perf': False, 'verbose': False}
        if device != 'cpu':
            try:
                self.model = self.library.Llama(**arguments, n_gpu_layers=layers, offload_kqv=True, op_offload=True)
            except (ValueError, RuntimeError, MemoryError, OSError):
                label = GPU_BACKENDS[device][0]
                message = f'{label} could not load this model. The request ran on CPU. Try fewer GPU layers or a smaller model.'
            else:
                self.device, self.gpu_layers, self.device_message = device, layers, message
                return
            gc.collect()
        # The negative main GPU with no splitting excludes GPU device buffers.
        self.model = self.library.Llama(**arguments, n_gpu_layers=0, offload_kqv=False, op_offload=False,
                                        split_mode=0, main_gpu=-1)
        self.device, self.gpu_layers, self.device_message = 'cpu', 0, message

    def _complete(self, options):
        native_context = getattr(getattr(self.model, '_ctx', None), 'ctx', None)
        if native_context is not None and hasattr(self.library, 'llama_perf_context_reset'):
            self.library.llama_perf_context_reset(native_context)
        started = time.perf_counter()
        result = self.model.create_completion(**options)
        return result, native_context, time.perf_counter() - started

    def run(self, payload, *, progress=None):
        started = time.perf_counter()
        chat_format = payload.get('chat_format', 'qwen-nonthinking')
        context_length = payload.get('context_length', 4096)
        maximum = payload.get('max_tokens')
        temperature = payload.get('temperature')
        if chat_format not in FORMATS or not isinstance(context_length, int) or not 512 <= context_length <= 16384:
            raise ValueError('The model format or context setting is invalid.')
        requested = payload.get('device', 'auto')
        # Accept old private worker callers that used the torch device name.
        if requested == 'mps':
            requested = 'metal'
        if requested not in DEVICES:
            raise ValueError('The local processing device is invalid.')
        layers = gpu_layer_limit(payload.get('gpu_layers', -1))
        mode = payload.get('mode')
        token_limit = {'persona-improve': 1536, 'audio-tune': 1024, 'persona-facts': 524, 'chat-lens': 112,
                       'revoice-translation': 700}.get(mode, 512)
        if mode not in ('reply', 'classify', 'expression', 'donation-repair', 'persona-improve', 'persona-guide',
                        'audio-tune', 'persona-facts', 'studio-edit', 'studio-channel', 'studio-clips',
                        'chat-lens', 'revoice-translation') or type(maximum) is not int or not 1 <= maximum <= token_limit:
            raise ValueError('The local inference request is invalid.')
        if not isinstance(temperature, (int, float)) or not math.isfinite(temperature) or not 0 <= temperature <= 2:
            raise ValueError('The local inference temperature is invalid.')
        persona_schema = None
        evidence_grammar = fact_reply_grammar(payload['messages']) if mode == 'persona-facts' else None
        if mode == 'persona-improve':
            from mymio_heart.persona_assistance_schema import batch_schema_for_messages
            persona_schema = batch_schema_for_messages(payload['messages'])
        elif mode == 'persona-guide':
            from mymio_heart.persona_assistance_schema import speaking_guide_schema
            persona_schema = speaking_guide_schema(payload['messages'])
        elif mode == 'audio-tune':
            from mymio_heart.audio_review_planning import tuning_schema_for_messages
            persona_schema = tuning_schema_for_messages(payload['messages'])
        cpu_threads, batch_threads = cpu_thread_settings(payload.get('cpu_threads', 0))
        signature = (payload['model_path'], requested, layers, chat_format, context_length, cpu_threads, batch_threads)
        reused = self.model is not None and self.signature == signature
        load_seconds = 0.0
        with contextlib.redirect_stdout(sys.stderr):
            if not reused:
                self.close()
                gc.collect()
                if progress is not None:
                    progress('loading')
                load_started = time.perf_counter()
                if self.library is None:
                    self.library = _gguf_library()
                detected = native_devices(self.library) if requested != 'cpu' and layers != 0 else None
                device, message = resolve_device(requested, layers, detected)
                if os.getenv('MYMIO_GGUF_RUNTIME') and device != 'vulkan':
                    raise ChatRuntimeUnavailable('The isolated runtime did not find a compatible Vulkan device.')
                self._load(payload, context_length, cpu_threads, batch_threads, device, layers, message)
                self.signature = signature
                load_seconds = time.perf_counter() - load_started
            grammar = None
            if payload['mode'] == 'classify':
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps({
                'type': 'object', 'properties': {
                    'decision': {'type': 'string', 'enum': ['allow', 'hold', 'block']},
                    'reason': {'type': 'string', 'maxLength': 180},
                }, 'required': ['decision', 'reason'], 'additionalProperties': False,
            }), verbose=False)
            elif payload['mode'] == 'expression':
                from mymio_heart.speech_expression_schema import prediction_schema_for_messages
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(prediction_schema_for_messages(payload['messages'])), verbose=False)
            elif payload['mode'] == 'donation-repair':
                from mymio_heart.donation_repair_schema import repair_schema_for_messages
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(repair_schema_for_messages(payload['messages'])), verbose=False)
            elif payload['mode'] in ('persona-improve', 'persona-guide'):
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(persona_schema), verbose=False)
            elif payload['mode'] == 'audio-tune':
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(persona_schema), verbose=False)
            elif mode == 'chat-lens':
                from mymio_heart.chat_lens_schema import HighlightChoices
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(HighlightChoices.model_json_schema()), verbose=False)
            elif mode == 'revoice-translation':
                from mymio_heart.revoice_worker import translation_schema
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(translation_schema(payload['messages'])), verbose=False)
            elif mode == 'studio-clips':
                from mymio_heart.studio_clip_schema import clip_schema
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps(clip_schema(payload['messages'])), verbose=False)
            elif mode == 'studio-channel':
                fields = {'clip_title': 90, 'short_title': 90, 'description': 420}
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps({
                    'type':'object',
                    'properties':{key:{'type':'string', 'minLength':1, 'maxLength':limit} for key, limit in fields.items()},
                    'required':list(fields), 'additionalProperties':False,
                }), verbose=False)
            elif mode == 'studio-edit':
                grammar = self.library.LlamaGrammar.from_json_schema(json.dumps({
                    'type':'object', 'properties':{'picks':{'type':'array','items':{'type':'integer'},'maxItems':16}},
                    'required':['picks'], 'additionalProperties':False,
                }), verbose=False)
            elif evidence_grammar is not None:
                grammar = self.library.LlamaGrammar.from_string(evidence_grammar, verbose=False)
            _, tokens = prompt_tokens(self.model, payload['messages'], maximum, chat_format, self.library)
            options = {'prompt': tokens, 'max_tokens': maximum, 'temperature': temperature,
                       'top_p': .95 if chat_format == 'gemma4' else .8, 'top_k': 64 if chat_format == 'gemma4' else 20, 'min_p': 0,
                       'repeat_penalty': 1.1, 'grammar': grammar,
                       'stop': _STOP_TOKENS.get(chat_format, ['<|im_end|>', '<|endoftext|>']), 'echo': False}
            if progress is not None:
                progress('generating')
            try:
                result, native_context, generation_seconds = self._complete(options)
            except (RuntimeError, ValueError, MemoryError, OSError):
                if self.device == 'cpu':
                    raise
                # Owned requests publish only the final answer, so retrying
                # here never posts a partial reply or review decision twice.
                label = GPU_BACKENDS[self.device][0]
                load_started = time.perf_counter()
                self.close()
                message = f'{label} could not finish generation. The request ran on CPU. Try fewer GPU layers or a smaller model.'
                self._load(payload, context_length, cpu_threads, batch_threads, 'cpu', 0, message)
                load_seconds += time.perf_counter() - load_started
                self.signature, reused = signature, False
                result, native_context, generation_seconds = self._complete(options)
            prompt_seconds = decode_seconds = None
            if native_context is not None and hasattr(self.library, 'llama_perf_context'):
                performance = self.library.llama_perf_context(native_context)
                prompt_seconds = max(0.0, float(performance.t_p_eval_ms) / 1000)
                decode_seconds = max(0.0, float(performance.t_eval_ms) / 1000)
            choice = result['choices'][0]
            text = choice['text'].strip()
            # A usable string is not necessarily a completed reply. Preserve
            # the native stop cause so callers can distinguish token exhaustion
            # from EOS/stop completion without guessing from punctuation.
            finish_reason = choice.get('finish_reason')
            if finish_reason not in ('stop', 'length'):
                finish_reason = None
            text = re.sub(r'<think>.*?</think>', '', text, flags=re.DOTALL).strip()
            if chat_format == 'gemma4':
                text = re.sub(r'<\|channel>thought\b.*?<channel\|>', '', text, flags=re.DOTALL).strip()
                if _GEMMA_CONTROL.search(text):
                    raise ValueError('Gemma did not produce a clean spoken response.')
            if '<think' in text.lower() or re.search(r'<\|[^<>\n]{1,80}\|>', text) or not text:
                raise ValueError('The model did not produce a complete public response.')
            return {'text': text, 'finish_reason': finish_reason, 'device': self.device, 'usage': result.get('usage', {}), 'reused_model': reused,
                    'gpu_layers': self.gpu_layers, 'device_message': self.device_message,
                    'cpu_threads': cpu_threads, 'cpu_threads_batch': batch_threads,
                    'timings': {'load_seconds': load_seconds, 'prompt_seconds': prompt_seconds, 'decode_seconds': decode_seconds,
                                'generation_seconds': generation_seconds, 'total_seconds': time.perf_counter() - started}}


_worker = Worker()


def run(payload: dict, *, progress=None) -> dict:
    return _worker.run(payload, progress=progress) if progress is not None else _worker.run(payload)


def response(payload):
    try:
        progress = None
        if isinstance(payload, dict) and payload.get('progress_events') is True:
            # Capture the protocol stream before native stdout is redirected
            # to its private log. One-shot/default callers still get exactly
            # one final response unless they explicitly request stage events.
            stream = sys.stdout
            def progress(stage):
                write_response({'type': 'progress', 'id': payload.get('id'), 'stage': stage}, stream=stream)
        result = {'ok': True, **(run(payload, progress=progress) if progress is not None else run(payload))}
    except BaseException as error:
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        if isinstance(error, ContextBudgetExceeded):
            result = {'ok': False, 'error': str(error), 'code': 'context_budget'}
        elif isinstance(error, ChatFormatUnsupported):
            result = {'ok': False, 'error': str(error), 'code': 'chat_format'}
        elif isinstance(error, ChatRuntimeUnavailable):
            result = {'ok': False, 'error': str(error), 'code': 'runtime_unavailable'}
        else:
            result = {'ok': False, 'error': 'Local chat inference could not finish. Check the selected model and runtime.'}
    if isinstance(payload, dict) and 'id' in payload:
        result['id'] = payload['id']
    return result


def write_response(value, *, stream=None):
    encoded = json.dumps(value, ensure_ascii=True)
    if len(encoded.encode()) > MAX_RESPONSE_BYTES:
        encoded = json.dumps({'ok': False, 'id': value.get('id'), 'error': 'The local model returned an oversized response.'})
    target = sys.stdout if stream is None else stream
    target.write(encoded + '\n')
    target.flush()


def main():
    if '--probe-hardware' in sys.argv[1:]:
        with contextlib.redirect_stdout(sys.stderr):
            detected = native_devices(_gguf_library())
        write_response(detected)
        return
    persistent = '--persistent' in sys.argv[1:]
    if persistent:
        write_response({'type': 'ready', 'protocol': 1, 'pid': os.getpid()})
    try:
        while raw := sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1):
            if len(raw) > MAX_REQUEST_BYTES or not raw.endswith(b'\n'):
                write_response({'ok': False, 'error': 'The local chat request is too large or incomplete.'})
                break
            try:
                payload = json.loads(raw)
                if not isinstance(payload, dict):
                    raise ValueError('Invalid local request.')
            except (ValueError, UnicodeError):
                write_response({'ok': False, 'error': 'The local chat request is invalid.'})
                break
            if payload.get('op') == 'shutdown':
                break
            write_response(response(payload))
            if not persistent:
                break
    finally:
        _worker.close()


if __name__ == '__main__':
    main()
