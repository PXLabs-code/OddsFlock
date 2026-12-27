import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { Coverage } from '@/components/v31/coverage'
import { AgentBoard } from '@/components/v31/board'

export const metadata = hubPageInfo('agents', true)
export default function Page() {
  return (
    <HubPageShell en={true} page="agents">
      <AgentBoard en={true} coverage={<Coverage en={true} />} />
    </HubPageShell>
  )
}
