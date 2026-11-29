import type { Checkpoint } from '@/lib/api';

export function parameterLabel(model: Checkpoint) {
  const profile = model.model_profile;
  if (profile?.parameter_label) return profile.parameter_label;
  const count = profile?.parameter_count;
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  return count >= 1_000_000_000 ? `${(count / 1_000_000_000).toFixed(2)}B` : count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count.toLocaleString();
}

export function ModelProfileSummary({ model }: { model: Checkpoint }) {
  const profile = model.model_profile, parameters = parameterLabel(model);
  const source = (() => { try { const url = new URL(profile?.source_url ?? ''); return url.protocol === 'https:' ? url.href : null; } catch { return null; } })();
  return <div className="catalog-model-profile" aria-label="Model size and use">
    <div className="catalog-model-facts"><p><strong>Parameters</strong><span title={profile?.parameter_count ? `${profile.parameter_count.toLocaleString()} parameters` : undefined}>{parameters ?? 'Not confirmed'}</span></p>{profile?.precision && <p><strong>Weight precision</strong><span>{profile.precision}</span></p>}{typeof profile?.training_step === 'number' && <p><strong>Training checkpoint</strong><span>{profile.training_step.toLocaleString()} steps</span></p>}</div>
    {profile?.use_case && <p><strong>Best fit</strong> {profile.use_case}</p>}
    {profile?.speed_notes && <p><strong>Speed</strong> {profile.speed_notes}</p>}
    {profile?.quality_notes && <p><strong>Quality</strong> {profile.quality_notes}</p>}
    <small>{profile?.benchmarked ? 'Performance details come from the source; your hardware and synthesis settings affect latency.' : 'Latency has not been benchmarked on your device.'}{parameters && profile?.parameter_source ? ` Parameter information: ${profile.parameter_source.replace('-', ' ')}.` : ''}{source && <> <a href={source} target="_blank" rel="noreferrer">View model details</a></>}</small>
  </div>;
}

export function ModelChoiceGuide() {
  return <details className="catalog-choice-guide"><summary>Speed or quality: what should I choose?</summary><div>
    <p><strong>One multilingual model serves your voices.</strong> OmniVoice uses the same model and audio tokenizer for every supported language. Matching recordings, text language and generation settings determine the result; a separate language checkpoint is not required.</p>
    <p><strong>A LoRA adapter reuses the base model.</strong> Its small file contains voice adjustments, while generation still loads the complete base and audio tokenizer. A smaller adapter is not a smaller or faster speech engine.</p>
    <p><strong>Download size is disk space.</strong> A complete package includes speech weights, configuration, text tokenizer and audio tokenizer. File size and precision alone do not establish a speed or quality ranking.</p>
    <p><strong>Inference steps control synthesis work.</strong> Training steps are separate: 16 does less work, 32 is a useful starting point, and 64 does more work. Compare the same words and recording when checking pronunciation, completeness and voice likeness.</p>
    <p><strong>Keep a model ready to avoid repeated loading.</strong> Hot mode uses more memory between requests; Cold releases the model after a complete operation. Prepared voice prompts are reused where possible. Manage these choices in Settings.</p>
  </div></details>;
}
