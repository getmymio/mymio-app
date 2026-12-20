import Link from './app-link';

export function ProductionToolHandoff(){
  return <main className="tool-page-heading">
    <h1>Open Lyv! for show production</h1>
    <p>Start Lyv! separately to open your production workspace. Yap! keeps your voices, spoken alerts, and video tools.</p>
    <p><a className="button" href="http://127.0.0.1:8780/">Open Lyv! by Mymio</a> <Link href="/voices/">Back to Yap!</Link></p>
  </main>;
}
