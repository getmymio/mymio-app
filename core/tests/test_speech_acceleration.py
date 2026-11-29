"""CPU adapters preserve meaningful native positions and fail open to native."""
from types import SimpleNamespace
import pytest

torch = pytest.importorskip('torch')
from mymio_heart.speech_acceleration import accelerate_cpu


class ToyTransformer(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.proj = torch.nn.Linear(4, 4, bias=False)
        self.config = SimpleNamespace(model_type='qwen3', _attn_implementation='sdpa',
            use_cache=False, layer_types=['full_attention'], rope_parameters={'rope_type':'default'})
        self.seen = []
        self.fail = False

    def forward(self, *, inputs_embeds, attention_mask, position_ids=None, return_dict=True, **kwargs):
        self.seen.append((inputs_embeds.shape, attention_mask.clone(), None if position_ids is None else position_ids.clone()))
        if self.fail:
            raise RuntimeError('native transformer failed')
        positions = torch.arange(inputs_embeds.shape[1]).unsqueeze(0) if position_ids is None else position_ids
        x = self.proj(inputs_embeds) + positions.unsqueeze(-1) * .125
        # Use explicit normalized full attention so independent packed blocks
        # can be checked with exact integer-valued fixtures on every platform.
        weights = attention_mask[:, 0].to(x.dtype)
        hidden = weights @ x / weights.sum(-1, keepdim=True)
        return SimpleNamespace(last_hidden_state=hidden)


class ToyModel(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.llm = ToyTransformer()
        self.audio_heads = torch.nn.Linear(4, 8, bias=False)
        self._mymio_cpu_precision = 'fp32'
        with torch.no_grad():
            self.llm.proj.weight.copy_(torch.eye(4))
            self.audio_heads.weight.copy_(torch.arange(32).reshape(8, 4).float() / 8)
        self.eval()

    def forward(self, *, inputs_embeds, attention_mask, labels=None, **kwargs):
        hidden = self.llm(inputs_embeds=inputs_embeds, attention_mask=attention_mask,
                          return_dict=True, **kwargs).last_hidden_state
        return self.audio_heads(hidden)


def inputs(n=6, t=2):
    embeds = torch.arange(2*n*4).reshape(2,n,4).float() / 4
    mask = torch.zeros((2,1,n,n), dtype=torch.bool)
    mask[0] = True
    mask[1,0] = torch.eye(n, dtype=torch.bool)
    mask[1,0,:t,:t] = True
    return embeds, mask


def meaningful(output, t=2):
    return torch.cat((output[0,-t:], output[1,:t]))


@pytest.mark.parametrize('pack_cfg,target_head',[(True,False),(False,True),(True,True)])
def test_meaningful_native_positions_and_inputs_stay_exact(pack_cfg,target_head):
    model = ToyModel(); embeds, mask = inputs()
    original_embeds, original_mask = embeds.clone(), mask.clone()
    with torch.inference_mode():
        expected = model(inputs_embeds=embeds, attention_mask=mask)
        stats = {}
        with accelerate_cpu(model,pack_cfg=pack_cfg,target_head=target_head,stats=stats):
            actual = model(inputs_embeds=embeds, attention_mask=mask)
    assert torch.equal(meaningful(expected),meaningful(actual))
    assert torch.equal(embeds,original_embeds) and torch.equal(mask,original_mask)
    assert stats.get('packed_calls',0) == int(pack_cfg)
    assert stats.get('target_head_calls',0) == int(target_head)
    if pack_cfg:
        shape,packed,positions = model.llm.seen[-1]
        assert tuple(shape) == (1,8,4)
        assert positions.tolist() == [[0,1,2,3,4,5,0,1]]
        assert not bool(packed[0,0,:6,6:].any()) and not bool(packed[0,0,6:,:6].any())


def test_repeated_native_mask_reuses_allocations_but_detects_inplace_changes():
    model = ToyModel(); embeds, mask = inputs(); stats = {}
    with torch.inference_mode(), accelerate_cpu(model,pack_cfg=True,stats=stats):
        model(inputs_embeds=embeds, attention_mask=mask)
        model(inputs_embeds=embeds, attention_mask=mask)
        mask[1,0,0,-1] = True
        model(inputs_embeds=embeds, attention_mask=mask)
    assert stats['packed_calls'] == 2 and stats['mask_cache_hits'] >= 1
    assert stats['native_fallback_calls'] >= 1
    assert tuple(model.llm.seen[-1][0]) == (2,6,4)


@pytest.mark.parametrize('key',['rope_type','type'])
def test_default_rotary_scaling_alias_is_eligible(key):
    model=ToyModel();embeds,mask=inputs();stats={}
    model.llm.config.rope_parameters={key:'default','rope_theta':1000000}
    model.llm.config.rope_scaling=model.llm.config.rope_parameters
    with torch.inference_mode(),accelerate_cpu(model,pack_cfg=True,stats=stats):
        model(inputs_embeds=embeds,attention_mask=mask)
    assert stats['model_eligible'] and stats['packed_calls']==1


@pytest.mark.parametrize('target_head',[False,True])
def test_long_target_ratio_uses_native_without_extra_dense_attention(target_head):
    model=ToyModel();embeds,mask=inputs(n=10,t=8);stats={}
    with torch.inference_mode():
        expected=model(inputs_embeds=embeds,attention_mask=mask)
        with accelerate_cpu(model,pack_cfg=True,target_head=target_head,stats=stats):
            actual=model(inputs_embeds=embeds,attention_mask=mask)
    assert torch.equal(actual,expected)
    assert stats['model_eligible'] and stats.get('packed_calls',0)==0
    assert stats.get('target_head_calls',0)==0 and stats.get('mask_layouts',0)==0
    assert stats['fallback_reasons']=={'long target sequence':1}
    assert tuple(model.llm.seen[-1][0])==(2,10,4)


def test_seventy_percent_target_ratio_still_packs_and_retains_target_values():
    model=ToyModel();embeds,mask=inputs(n=10,t=7);stats={}
    with torch.inference_mode():
        expected=model(inputs_embeds=embeds,attention_mask=mask)
        with accelerate_cpu(model,pack_cfg=True,stats=stats):
            actual=model(inputs_embeds=embeds,attention_mask=mask)
    assert torch.equal(meaningful(actual,t=7),meaningful(expected,t=7))
    assert stats['packed_calls']==1 and stats['transformer_tokens_after']==17


def test_head_only_experiment_does_not_change_long_target_transformer_layout():
    model=ToyModel();embeds,mask=inputs(n=10,t=8);stats={}
    with torch.inference_mode():
        expected=model(inputs_embeds=embeds,attention_mask=mask)
        with accelerate_cpu(model,target_head=True,stats=stats):
            actual=model(inputs_embeds=embeds,attention_mask=mask)
    assert torch.equal(meaningful(actual,t=8),meaningful(expected,t=8))
    assert stats.get('packed_calls',0)==0 and stats['target_head_calls']==1


@pytest.mark.parametrize('change', ['int8','training','cache','sliding','rope','scaling','unknown_scaling','fp16','quantized','gpu'])
def test_unsupported_model_paths_keep_native_forward(change):
    model = ToyModel(); embeds, mask = inputs(); stats = {}
    if change == 'int8': model._mymio_cpu_precision = 'int8'
    elif change == 'gpu': model.device = torch.device('cuda')  # Device object only; no accelerator initialization.
    elif change == 'training': model.train()
    elif change == 'cache': model.llm.config.use_cache = True
    elif change == 'sliding': model.llm.config.layer_types = ['sliding_attention']
    elif change == 'rope': model.llm.config.rope_parameters = {'rope_type':'linear'}
    elif change == 'scaling': model.llm.config.rope_scaling = {'rope_type':'linear','factor':2}
    elif change == 'unknown_scaling': model.llm.config.rope_scaling = {'factor':2}
    elif change == 'fp16': model.half(); embeds = embeds.half()
    elif change == 'quantized':
        # No quantized operation is executed; the ownership guard rejects its
        # presence before installing any inference hooks.
        marker = torch.nn.Identity()
        marker.__class__ = type('QuantizedMarker',(torch.nn.Identity,),{'__module__':'torch.ao.nn.quantized.modules'})
        model.marker = marker
    with torch.inference_mode(), accelerate_cpu(model,pack_cfg=True,target_head=True,stats=stats):
        if change != 'fp16': model(inputs_embeds=embeds,attention_mask=mask)
    assert not stats['model_eligible'] and stats.get('packed_calls',0) == 0
    assert not model.llm._forward_hooks and not model.llm._forward_pre_hooks


@pytest.mark.parametrize('change',['gradient','labels','mask','explicit_positions','batch'])
def test_unsupported_forward_keeps_original_outputs(change):
    model=ToyModel(); embeds,mask=inputs();kwargs={}
    if change=='labels':kwargs['labels']=torch.ones(1)
    elif change=='mask':mask[0,0,0,1]=False
    elif change=='explicit_positions':kwargs['position_ids']=torch.arange(6).unsqueeze(0)
    elif change=='batch':embeds=embeds[:1];mask=mask[:1]
    context=torch.enable_grad if change=='gradient' else torch.inference_mode
    with context():
        expected=model(inputs_embeds=embeds,attention_mask=mask,**kwargs)
        stats={}
        with accelerate_cpu(model,pack_cfg=True,target_head=True,stats=stats):
            actual=model(inputs_embeds=embeds,attention_mask=mask,**kwargs)
    assert torch.equal(expected,actual) and stats.get('packed_calls',0)==0
    assert stats['native_fallback_calls']==1


def test_native_failure_propagates_and_all_hooks_are_removed():
    model=ToyModel();embeds,mask=inputs();model.llm.fail=True
    with pytest.raises(RuntimeError,match='native transformer failed'):
        with torch.inference_mode(), accelerate_cpu(model,pack_cfg=True,target_head=True):
            model(inputs_embeds=embeds,attention_mask=mask)
    for owner in (model,model.llm,model.audio_heads):
        assert not owner._forward_pre_hooks and not owner._forward_hooks
    model.llm.fail=False
    with torch.inference_mode():model(inputs_embeds=embeds,attention_mask=mask)
    assert tuple(model.llm.seen[-1][0])==(2,6,4)


def test_fixed_seed_does_not_change_global_rng_state_or_native_next_request():
    model=ToyModel();embeds,mask=inputs()
    before=torch.random.get_rng_state().clone()
    with torch.inference_mode():
        native=model(inputs_embeds=embeds,attention_mask=mask)
        for _ in range(2):
            with accelerate_cpu(model,pack_cfg=True,target_head=True):
                actual=model(inputs_embeds=embeds,attention_mask=mask)
            assert torch.equal(meaningful(actual),meaningful(native))
        after=model(inputs_embeds=embeds,attention_mask=mask)
    assert torch.equal(before,torch.random.get_rng_state()) and torch.equal(native,after)
