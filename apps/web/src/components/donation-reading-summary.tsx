import type {OperatorAlert} from '@/lib/live-queue';

export function DonationReadingSummary({item}:{item:OperatorAlert}){
  if(!item.analysis)return null;
  if(item._analysis_pending||item.analysis.pending)return <p className="notice" role="status">Preparing donation text before review. The contribution is already recorded.</p>;
  return <details className="live-reading-summary"><summary>Donation analysis and spoken text</summary><dl>
    <dt>Received donation</dt><dd style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item._received_text??item.original_text??item.text}</dd>
    <dt>Shown on the overlay</dt><dd style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.text}</dd>
    <dt>Prepared for speech</dt><dd style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.spoken_text||'Reading rules omit speech; the visual alert can still appear.'}</dd>
  </dl>{item.analysis.repair?.applied&&<small>Local spelling or spacing repair was applied. Review ambiguous wording before approving.</small>}{item.analysis.warnings.map((warning,index)=><p className="live-review-reason" key={index}>{warning}</p>)}</details>;
}
