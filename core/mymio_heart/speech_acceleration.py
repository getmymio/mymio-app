"""Scoped, conservative CPU adapters around native OmniVoice inference.

The sampler, transformer layers, codec and weights remain upstream. These hooks
only omit padded transformer positions or unused output-head positions. They
are experimental until an actual speech comparison verifies the result.
"""
from __future__ import annotations

from contextlib import contextmanager


# Packing removes padded token projections, but dense SDPA still evaluates a
# square attention layout. With a long target and short reference, (N+T)^2
# can outweigh the saved projections compared with the original 2*N^2 layout.
# Keep at least 15% of token work removable; longer-target layouts stay native.
MAX_CFG_TARGET_RATIO = 0.7


def _increment(stats, key, amount=1):
    stats[key] = stats.get(key, 0) + amount


def _fallback(stats, reason):
    _increment(stats, 'native_fallback_calls')
    reasons = stats.setdefault('fallback_reasons', {})
    reasons[reason] = reasons.get(reason, 0) + 1


def _eligibility(model, torch):
    llm = getattr(model, 'llm', None)
    head = getattr(model, 'audio_heads', None)
    config = getattr(llm, 'config', None)
    if not isinstance(model, torch.nn.Module) or not isinstance(llm, torch.nn.Module):
        return 'unsupported model'
    if not isinstance(head, torch.nn.Linear):
        return 'unsupported output head'
    if model.training or llm.training or head.training:
        return 'training'
    device = getattr(model, 'device', None)
    if device is not None and str(device).split(':', 1)[0] != 'cpu':
        return 'non-CPU device'
    if getattr(model, '_mymio_cpu_precision', 'fp32') != 'fp32':
        return 'quantized precision'
    if config is None or getattr(config, 'model_type', None) != 'qwen3':
        return 'unsupported transformer'
    if getattr(config, '_attn_implementation', None) != 'sdpa':
        return 'unsupported attention'
    if getattr(config, 'use_cache', True):
        return 'key/value caching'
    if getattr(config, 'output_attentions', False) or getattr(config, 'output_hidden_states', False):
        return 'extra model outputs'
    layers = getattr(config, 'layer_types', None)
    if not layers or any(layer != 'full_attention' for layer in layers):
        return 'non-full attention'
    rope = getattr(config, 'rope_parameters', None)
    if rope is not None and (not isinstance(rope, dict) or rope.get('rope_type', rope.get('type')) != 'default'):
        return 'non-default rotary positions'
    scaling = getattr(config, 'rope_scaling', None)
    # Recent Transformers exposes rope_scaling as an alias of the default
    # rope_parameters dict. Its presence alone does not imply scaled RoPE.
    # Keep unknown/scaled variants on the untouched native path.
    if scaling is not None and (not isinstance(scaling, dict)
            or scaling.get('rope_type', scaling.get('type')) != 'default'):
        return 'scaled rotary positions'
    for owner in model.modules():
        if '.quantized.' in type(owner).__module__:
            return 'quantized layers'
    parameters = list(model.parameters())
    if not parameters or any(p.device.type != 'cpu' or p.dtype != torch.float32 for p in parameters):
        return 'non-FP32 CPU weights'
    return None


@contextmanager
def accelerate_cpu(model, *, pack_cfg=False, target_head=False, stats=None):
    """Temporarily adapt only strictly recognized single-item CFG forwards.

    ``pack_cfg`` joins the full conditioned sequence and meaningful unconditioned
    sequence into one block-diagonal sequence, resetting its rotary positions.
    ``target_head`` projects only the two target spans, scattering logits back
    to the original shape. Unused logits become zero; target logits retain the
    native projection. INT8, GPU, training, unusual masks and extra-output paths
    execute unchanged. Packing also stays native when the target exceeds 70%
    of conditioned length, limiting dense-attention overhead for long speech.
    Native exceptions propagate and all hooks are removed.
    """
    stats = {} if stats is None else stats
    if not pack_cfg and not target_head:
        yield stats
        return
    import torch
    reason = _eligibility(model, torch)
    stats['model_eligible'] = reason is None
    if reason:
        _fallback(stats, reason)
        yield stats
        return

    llm, head = model.llm, model.audio_heads
    handles, state, cache = [], {'active': False}, {}

    def outer_pre(owner, args, kwargs):
        # Native OmniVoice.forward positional arg three is labels. Inference
        # loss evaluation must retain every output-head position too.
        labels = kwargs.get('labels', args[2] if len(args) > 2 else None)
        state.clear()
        state['active'] = labels is None and not owner.training and not torch.is_grad_enabled()
        if not state['active']:
            state['layout_rejection'] = 'labels, training or gradients'

    def outer_post(owner, args, kwargs, output):
        state.clear()
        state['active'] = False

    def layout_for(args, kwargs):
        if not state.get('active') or args or llm.training or torch.is_grad_enabled():
            return None
        if (getattr(llm.config, 'use_cache', True) or getattr(llm.config, 'output_attentions', False)
                or getattr(llm.config, 'output_hidden_states', False)):
            return None
        permitted = {'inputs_embeds', 'attention_mask', 'position_ids', 'return_dict',
                     'past_key_values', 'use_cache', 'output_attentions', 'output_hidden_states'}
        if set(kwargs) - permitted:
            return None
        if (kwargs.get('position_ids') is not None or kwargs.get('past_key_values') is not None
                or kwargs.get('use_cache') or kwargs.get('output_attentions')
                or kwargs.get('output_hidden_states') or kwargs.get('return_dict') is False):
            return None
        embeds, mask = kwargs.get('inputs_embeds'), kwargs.get('attention_mask')
        if (not torch.is_tensor(embeds) or embeds.ndim != 3 or embeds.shape[0] != 2
                or embeds.device.type != 'cpu' or embeds.dtype != torch.float32
                or not torch.is_tensor(mask) or mask.dtype != torch.bool
                or mask.device.type != 'cpu' or mask.shape != (2, 1, embeds.shape[1], embeds.shape[1])):
            return None
        n = embeds.shape[1]
        t = int(mask[1, 0, 0].count_nonzero().item())
        if not 0 < t < n:
            return None
        if pack_cfg and t / n > MAX_CFG_TARGET_RATIO:
            state['layout_rejection'] = 'long target sequence'
            return None
        key = (n, t)
        # Cache allocations, not a claim that caller tensors are immutable.
        # Recheck both masks even for inference tensors without version counters.
        if cache.get('key') != key or cache.get('source_mask') is not mask:
            expected = torch.eye(n, dtype=torch.bool)
            expected[:t, :t] = True
            packed = torch.zeros((1, 1, n + t, n + t), dtype=torch.bool)
            packed[0, 0, :n, :n] = True
            packed[0, 0, n:, n:] = True
            positions = torch.cat((torch.arange(n), torch.arange(t))).unsqueeze(0)
            cache.clear()
            cache.update(key=key, source_mask=mask, expected=expected, mask=packed, positions=positions)
            _increment(stats, 'mask_layouts')
        else:
            _increment(stats, 'mask_cache_hits')
        if not bool(mask[0, 0].all()) or not torch.equal(mask[1, 0], cache['expected']):
            return None
        return n, t

    def llm_pre(owner, args, kwargs):
        _increment(stats, 'llm_calls')
        state.pop('layout', None)
        state.pop('head_layout', None)
        layout = layout_for(args, kwargs)
        if layout is None:
            _fallback(stats, state.pop('layout_rejection', 'unsupported forward or CFG mask'))
            return None
        state['layout'] = layout
        if not pack_cfg:
            return None
        n, t = layout
        embeds = kwargs['inputs_embeds']
        packed = torch.cat((embeds[0:1], embeds[1:2, :t]), dim=1)
        _increment(stats, 'packed_calls')
        _increment(stats, 'transformer_tokens_before', 2 * n)
        _increment(stats, 'transformer_tokens_after', n + t)
        return args, {**kwargs, 'inputs_embeds': packed, 'attention_mask': cache['mask'],
                      'position_ids': cache['positions']}

    def llm_post(owner, args, kwargs, output):
        layout = state.get('layout')
        if not pack_cfg or layout is None or output is None:
            return output
        n, t = layout
        hidden = output.last_hidden_state
        if hidden.shape[:2] != (1, n + t):
            raise RuntimeError('Packed speech transformer returned an unexpected hidden-state shape.')
        restored = hidden.new_zeros((2, n, hidden.shape[-1]))
        restored[0] = hidden[0, :n]
        restored[1, :t] = hidden[0, n:]
        # Native caller consumes last_hidden_state only; do not mutate the
        # upstream output object a separate observer might still hold.
        from transformers.modeling_outputs import BaseModelOutputWithPast
        return BaseModelOutputWithPast(last_hidden_state=restored)

    def head_pre(owner, args, kwargs):
        _increment(stats, 'head_calls')
        state.pop('head_layout', None)
        layout = state.get('layout')
        if not target_head or layout is None or kwargs or len(args) != 1 or owner.training or torch.is_grad_enabled():
            return None
        hidden = args[0]
        n, t = layout
        if (not torch.is_tensor(hidden) or hidden.shape[:2] != (2, n)
                or hidden.device.type != 'cpu' or hidden.dtype != torch.float32):
            return None
        state['head_layout'] = layout
        compact = torch.cat((hidden[0:1, n-t:], hidden[1:2, :t]), dim=1)
        _increment(stats, 'target_head_calls')
        _increment(stats, 'projection_tokens_before', 2 * n)
        _increment(stats, 'projection_tokens_after', 2 * t)
        return (compact,), kwargs

    def head_post(owner, args, kwargs, output):
        layout = state.pop('head_layout', None)
        if layout is None or output is None:
            return output
        n, t = layout
        if output.ndim != 3 or output.shape[:2] != (1, 2 * t):
            raise RuntimeError('Compact speech output head returned an unexpected shape.')
        restored = output.new_zeros((2, n, output.shape[-1]))
        restored[0, n-t:] = output[0, :t]
        restored[1, :t] = output[0, t:]
        return restored

    try:
        handles.append(model.register_forward_pre_hook(outer_pre, with_kwargs=True))
        handles.append(model.register_forward_hook(outer_post, with_kwargs=True, always_call=True))
        handles.append(llm.register_forward_pre_hook(llm_pre, with_kwargs=True))
        handles.append(llm.register_forward_hook(llm_post, with_kwargs=True, always_call=True))
        if target_head:
            handles.append(head.register_forward_pre_hook(head_pre, with_kwargs=True))
            handles.append(head.register_forward_hook(head_post, with_kwargs=True, always_call=True))
        yield stats
    finally:
        for handle in reversed(handles):
            handle.remove()
        state.clear()
        cache.clear()
