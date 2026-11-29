import type { Checkpoint, Job } from './api';

export type CatalogAvailability = 'ready' | 'downloadable' | 'unverified' | 'unavailable' | 'gated' | 'unsupported';
export type CatalogVerification = {
  status: 'verified'|'unsupported'|'needs_files'|'needs_review'|'unavailable'|'error';
  reason: string;
  checks: Array<{name:string;status:'passed'|'failed'|'unknown';detail:string}>;
  checked_at?: string|null;
  architecture_choices?: Array<'OmniVoice'>;
  verification_tier?: string;
};
export type CatalogModel = Checkpoint & {
  availability?: CatalogAvailability;
  downloadable?: boolean;
  reason?: string | null;
  repo?: string | null;
  filename?: string | null;
  vocab_filename?: string | null;
  revision?: string | null;
  size_bytes?: number | null;
  requirements?: { architecture: string; vocabulary: string | null; vocoder: string; config: string };
  language_codes?: string[];
  license_notes?: string;
  source_evidence?: string[] | string;
  verifiable?: boolean;
  verification?: CatalogVerification|null;
  alias_of?: string|null;
};

/** Older indexes and the official package can supply one evidence paragraph. */
export function catalogSourceEvidence(value: unknown): string[] {
  return (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
}
export type CatalogLanguage = { id: string; name: string; model_count: number; downloadable_count: number; installed_count: number; favorite: boolean };
export type ModelCatalog = {
  models: CatalogModel[];
  languages: CatalogLanguage[];
  discovery: { status: 'never' | 'ready' | 'partial' | 'error'; updated_at: string | null; repo_count: number; variant_count: number; coverage: string; truncated: boolean; errors: string[] };
  refresh_job: Job | null;
  verification_job?: Job | null;
};
