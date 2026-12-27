import { handleLab } from '@/v4/http'

export const runtime = 'nodejs'

function route(request: Request) {
  return handleLab(request)
}
export { route as GET, route as POST }
