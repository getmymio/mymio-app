"""Tiny real native/PEFT round trip; no pretrained model or GPU is loaded."""
import hashlib
import io
import json
from pathlib import Path
import tarfile
from types import SimpleNamespace

import pytest

torch = pytest.importorskip("torch")
np = pytest.importorskip("numpy")
pytest.importorskip("omnivoice")
pytest.importorskip("peft")


def test_native_dataset_lora_update_and_adapter_inference_roundtrip(tmp_path, monkeypatch):
    from omnivoice import OmniVoice
    from omnivoice.models.omnivoice import OmniVoiceConfig
    from transformers import Qwen3Config, Qwen3Model
    from peft import LoraConfig, get_peft_model
    from mymio_heart.train_worker import build_train_loader
    from mymio_heart.omnivoice_runtime import load_model
    from mymio_heart.storage import Store
    from omni_test_helpers import bundle

    folder = tmp_path / "training with spaces"
    folder.mkdir()
    tar_path, labels_path = folder / "tokens.tar", folder / "labels.jsonl"
    labels = [{"id":f"sample-{i}", "text":text, "language_id":"pl", "num_tokens":12}
              for i, text in enumerate(["Cześć, tu Matt.", "Dokładny drugi tekst.", "Trzecia próbka głosu."])]
    with tarfile.open(tar_path, "w") as archive:
        for label in labels:
            buffer = io.BytesIO()
            np.save(buffer, np.ones((2,12), dtype=np.int16), allow_pickle=False)
            raw = buffer.getvalue()
            member = tarfile.TarInfo(label["id"] + ".npy")
            member.size = len(raw)
            archive.addfile(member, io.BytesIO(raw))
    labels_path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in labels),encoding="utf-8")
    class Tokenizer:
        pad_token_id = 0
        def __call__(self, text, return_tensors=None):
            ids = [1,2,3]
            return SimpleNamespace(input_ids=torch.tensor([ids]) if return_tensors else ids)
    config = SimpleNamespace(num_audio_codebook=2,audio_mask_id=8,prompt_ratio_range=(.1,.3),
        mask_ratio_range=(.5,.7),drop_cond_ratio=.1,language_ratio=.8,batch_tokens=128,max_sample_tokens=128)
    manifest = {"tar_uri":tar_path.resolve().as_uri(),"labels_path":str(labels_path),
        "num_items":3,"duration":3,"labels":labels}
    loader = build_train_loader(manifest,config,Tokenizer())
    batches = list(loader)
    assert len(batches) == 3
    batch = batches[0]
    assert batch["input_ids"].shape[:2] == (1,2)
    assert batch["attention_mask"].ndim == 4

    llm_config = Qwen3Config(vocab_size=64,hidden_size=16,intermediate_size=32,
        num_hidden_layers=1,num_attention_heads=2,num_key_value_heads=2,head_dim=8,
        max_position_embeddings=128,attention_dropout=0,use_cache=False)
    omni_config = OmniVoiceConfig(llm_config=llm_config,audio_vocab_size=9,audio_mask_id=8,
        num_audio_codebook=2,audio_codebook_weights=[1,1])
    def fresh():
        return OmniVoice(omni_config,llm=Qwen3Model(llm_config))
    base = fresh()
    initial = {key:value.clone() for key,value in base.state_dict().items()}
    model = get_peft_model(base,LoraConfig(r=2,lora_alpha=4,lora_dropout=0,
        target_modules=["q_proj","k_proj","v_proj","o_proj","gate_proj","up_proj","down_proj"],
        modules_to_save=["audio_embeddings","audio_heads"]))
    optimizer = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=.01)
    output = model(**batch)
    assert torch.isfinite(output.loss)
    output.loss.backward()
    optimizer.step()
    adapter = folder / "adapter"
    model.save_pretrained(str(adapter),safe_serialization=True)
    assert (adapter/"adapter_config.json").is_file() and (adapter/"adapter_model.safetensors").is_file()
    checkpoint = bundle(tmp_path/"base")
    checkpoint.update(adapter_path=str(adapter),adapter_files=[{"filename":name,
        "size_bytes":(adapter/name).stat().st_size,"sha256":hashlib.sha256((adapter/name).read_bytes()).hexdigest()}
        for name in ("adapter_config.json","adapter_model.safetensors")])
    def recreate(*args,**kwargs):
        result = fresh()
        result.load_state_dict(initial)
        return result
    monkeypatch.setattr(OmniVoice,"from_pretrained",recreate)
    merged = load_model(checkpoint,"cpu",Store(tmp_path/"store"))
    model.eval()
    with torch.inference_mode():
        expected, actual = model(**batch).logits, merged(**batch).logits
    assert torch.allclose(expected,actual,atol=1e-5,rtol=1e-4)
