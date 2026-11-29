import {Check, ChevronDown, CircleAlert, type LucideIcon} from 'lucide-react';
import './process-guide.css';

export type ProcessStep = {icon: LucideIcon; label: string; detail: string};
type GuideProps = {
  label: string;
  steps: readonly ProcessStep[];
  current: number;
  state?: 'ready'|'working'|'blocked'|'done';
  compact?: boolean;
  collapsible?: boolean;
};

/** A read-only diagram. The caller supplies the actual stage and owns the action controls. */
export function ProcessGuide({label, steps, current, state='ready', compact=false, collapsible=false}: GuideProps) {
  if (!steps.length) return null;
  const position = Math.min(steps.length - 1, Math.max(0, current));
  const diagram = <ol className="process-guide-flow" aria-label={label}>
    {steps.map(({icon: Icon, label: title, detail}, index) => {
      const complete = state === 'done' || index < position;
      const active = !complete && index === position;
      const status = complete ? 'complete' : active ? state : index === position + 1 ? 'next' : 'later';
      const caption = complete ? 'Done' : active ? (state === 'blocked' ? 'Needs attention' : 'Now') : index === position + 1 ? 'Next' : 'Later';
      return <li key={index} className={`process-guide-step pg-${status}`} aria-current={active ? 'step' : undefined}>
        <span className="process-guide-track" aria-hidden="true">
          <span className="process-guide-icon"><Icon size={21} strokeWidth={1.7}/>
            {complete && <span className="process-guide-mark"><Check size={10} strokeWidth={3}/></span>}
            {active && state === 'blocked' && <span className="process-guide-mark"><CircleAlert size={12}/></span>}
            {active && state === 'working' && <span className="process-guide-meter"><i/><i/><i/></span>}
          </span>
          <span className="process-guide-connector"/>
        </span>
        <span className="process-guide-copy"><small>{caption}</small><strong>{title}</strong><span>{detail}</span></span>
      </li>;
    })}
  </ol>;
  const className = 'process-guide' + (compact ? ' process-guide-compact' : '');
  return collapsible
    ? <details className={className}><summary>{label}<ChevronDown aria-hidden="true" size={16}/></summary>{diagram}</details>
    : <div className={className}>{diagram}</div>;
}
