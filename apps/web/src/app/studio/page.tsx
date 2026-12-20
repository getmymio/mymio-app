import { Workspace } from '@/components/workspace';
// Let the route own its title: streamed layout metadata can arrive after the
// shared workspace's client effect during navigation.
export const metadata={title:'Studio - Yap! by Mymio'};
export default function Page(){return <Workspace view="studio"/>;}
