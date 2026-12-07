'use client';

import {useId, useRef, useState, type ReactNode} from 'react';
import './addon-setup-steps.css';

export type AddonSetupTask = {
  id: string;
  title: string;
  summary: string;
  steps: readonly {title: string; detail: string}[];
  status?: ReactNode;
  action: ReactNode;
};

export function AddonSetupSteps({tasks, initialTask, onClose}: {
  tasks: readonly [AddonSetupTask, ...AddonSetupTask[]];
  initialTask?: string;
  onClose: () => void;
}) {
  const [taskId, setTaskId] = useState(initialTask ?? tasks[0].id);
  const [preparing, setPreparing] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = tasks.find(task => task.id === taskId) ?? tasks[0];
  const fieldName = useId();
  const move = (next: boolean) => {
    setPreparing(next);
    requestAnimationFrame(() => heading.current?.focus({preventScroll: true}));
  };

  return <div className="addon-setup-steps">
    <div className="addon-setup-stage">
      <h3 tabIndex={-1} ref={heading}>{preparing ? current.title : 'What would you like to do?'}</h3>
      <span aria-label="Setup progress">Step {preparing ? 2 : 1} of 2</span>
    </div>
    {preparing ? <>
      <ol className="addon-setup-sequence">
        {current.steps.map(step => <li key={step.title}><strong>{step.title}</strong><p>{step.detail}</p></li>)}
      </ol>
      {current.status}
    </> : <fieldset className="addon-setup-choices" aria-label="Choose a task">
      {tasks.map(task => <label key={task.id}>
        <input type="radio" name={fieldName} value={task.id} checked={current.id === task.id} onChange={() => setTaskId(task.id)}/>
        <span><strong>{task.title}</strong><small>{task.summary}</small></span>
      </label>)}
    </fieldset>}
    <footer className="addon-setup-actions">
      {preparing && <button type="button" className="button" onClick={() => move(false)}>Back</button>}
      <button type="button" className="button" onClick={onClose}>Close guide</button>
      {preparing ? current.action : <button type="button" className="button primary" onClick={() => move(true)}>Next</button>}
    </footer>
  </div>;
}
