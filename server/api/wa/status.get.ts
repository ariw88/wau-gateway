import { requireWaAuth } from '~/server/utils/waAuth'
import { getSessionSnapshot, sanitizeSessionId } from '~/server/utils/waManager'

export default defineEventHandler((event) => {
  requireWaAuth(event)

  const query = getQuery(event)
  const sessionId = sanitizeSessionId(query.session as string | undefined)
  return getSessionSnapshot(sessionId)
})
