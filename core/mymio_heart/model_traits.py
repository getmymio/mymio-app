"""Descriptive OmniVoice facts without invented speed or quality rankings."""
from __future__ import annotations


def model_profile(entry, evidence=None):
    count=entry.get("parameter_count")
    label=(f"{count/1_000_000_000:.2f}B" if count>=1_000_000_000 else f"{count/1_000_000:.0f}M") if isinstance(count,int) and count>0 else "Not verified"
    return {"parameter_count":count,"parameter_label":label,"parameter_source":"Verified safetensors tensor shapes" if count else "Not verified", "precision":"Native safetensors; runtime selects a supported dtype", "training_step":None,"speed_tier":"standard" if entry.get("model")=="OmniVoice" else "unknown", "use_case":"Multilingual local voice cloning from a short transcribed recording; one complete model and paired audio tokenizer.","quality_notes":"Judge voice likeness from your recording. More decoding steps trade speed for quality; a fine-tune or larger file is not automatically better.","speed_notes":"The upstream default is 32 decoding steps; 16 is a faster option. Hardware, text length, cached voice prompts and keeping the model loaded affect latency.","benchmarked":False,"source_url":entry.get("source_url") or ("https://huggingface.co/"+entry['repo'] if entry.get('repo') else None)}
