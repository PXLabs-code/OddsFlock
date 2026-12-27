import { HubPageShell, hubPageInfo } from '@/components/v31/shell'
import { Coverage } from '@/components/v31/coverage'
import { AgentBoard } from '@/components/v31/board'

export const metadata = hubPageInfo('agents', false)
export default function Page() {
  return (
    <HubPageShell en={false} page="agents">
      <AgentBoard en={false} coverage={<Coverage en={false} />} />
    </HubPageShell>
  )
}
