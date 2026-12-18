/**
 * Authenticated Web routes for Super Agent Router management.
 *
 * Every route is registered inside `ctx.connection.fetch`, which enforces the
 * owner-only browser authentication fence and trusted Host/Origin checks. The
 * routes stay exact paths below `/api`, so the Client can call them with a
 * document-relative URL and the browser cookie.
 * @module dsh-super-agent/routes
 */

import { CoordinatorError } from './coordinator.js'
import {
  createRouterFromSession,
  createRouterFromWorkspace,
  deleteRouterById,
  listBindableSessions,
  listRouters,
  readSessionInfo,
  routerView,
  updateRouterById,
  workspaceOptions,
} from './management.js'

export const ROUTES = {
  routers: '/api/super-agent/routers',
  router: '/api/super-agent/router',
  session: '/api/super-agent/session',
  sessions: '/api/super-agent/sessions',
  settings: '/api/super-agent/settings',
}

function jsonError(error) {
  const status = error instanceof CoordinatorError
    ? (error.code === 'SESSION_NOT_FOUND' || error.code === 'ROUTER_NOT_FOUND' || error.code === 'WORKSPACE_NOT_FOUND' ? 404
      : error.code === 'ROUTER_EXISTS' || error.code === 'SESSION_ALREADY_ROUTER' ? 409
        : error.code === 'SESSION_CONTROLLER_UNAVAILABLE' ? 503
          : 400)
    : 500
  const code = error instanceof CoordinatorError ? error.code : 'INTERNAL_ERROR'
  const message = error instanceof Error ? error.message : String(error)
  return Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } })
}

async function readJson(request) {
  if (request.method === 'GET') return {}
  const text = await request.text()
  if (text.trim() === '') return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new CoordinatorError('Request body must be a JSON object.', 'INVALID_BODY')
    }
    return value
  } catch (error) {
    if (error instanceof CoordinatorError) throw error
    throw new CoordinatorError('Request body is not valid JSON.', 'INVALID_BODY')
  }
}

function okJson(value) {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

/**
 * Register the management routes when the Connection service is available.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} deps coordinator, logger and optional session lookup
 */
export function registerRoutes(ctx, { coordinator, logger, activator, onRouterUpdated }) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['connection'], (scope) => {
    const register = (path, methods, handler) => {
      scope.effect(() => scope.connection.fetch.register({
        path,
        methods,
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            return await handler(request)
          } catch (error) {
            if (!(error instanceof CoordinatorError)) {
              logger?.warn?.(`super-agent: ${path} failed: ${String(error)}`)
            }
            return jsonError(error)
          }
        },
      }), `super-agent: ${path}`)
    }

    register(ROUTES.routers, ['GET'], async () => okJson({
      routers: listRouters(coordinator, ctx),
      workspaces: workspaceOptions(ctx),
      settings: coordinator.getSettings(),
    }))

    register(ROUTES.sessions, ['GET'], async () => okJson({
      sessions: await listBindableSessions(coordinator, ctx),
    }))

    register(ROUTES.settings, ['GET', 'PATCH'], async (request) => {
      if (request.method === 'PATCH') {
        const body = await readJson(request)
        return okJson({ settings: await coordinator.updateSettings(body) })
      }
      return okJson({ settings: coordinator.getSettings() })
    })

    register(ROUTES.router, ['POST', 'PATCH', 'DELETE'], async (request) => {
      const body = await readJson(request)
      if (request.method === 'DELETE') {
        const routerId = typeof body.routerId === 'string' ? body.routerId : ''
        if (routerId === '') throw new CoordinatorError('routerId is required.', 'INVALID_ARGUMENT')
        return okJson(await deleteRouterById(coordinator, routerId))
      }
      if (request.method === 'PATCH') {
        const routerId = typeof body.routerId === 'string' ? body.routerId : ''
        if (routerId === '') throw new CoordinatorError('routerId is required.', 'INVALID_ARGUMENT')
        const record = await updateRouterById(coordinator, routerId, body)
        // Re-apply the Router tool policy so a changed allowDirectExecution is
        // reflected on the next step of a live Router session.
        onRouterUpdated?.(record, ctx.get?.('agents')?.get?.(record.sessionId))
        return okJson({ router: routerView(coordinator, ctx, record) })
      }
      if (typeof body.routerId !== 'string') throw new CoordinatorError('routerId is required.', 'INVALID_ARGUMENT')
      let result
      if (typeof body.sessionId === 'string' && body.sessionId !== '') {
        result = await createRouterFromSession({
          coordinator,
          ctx,
          logger,
          sessionId: body.sessionId,
          routerId: body.routerId,
          name: body.name,
          scope: body.scope,
          instructions: body.instructions,
          notifyMode: body.notifyMode,
          notifyDebounceMs: body.notifyDebounceMs,
          allowDirectExecution: body.allowDirectExecution,
          syncWorkerModelWhileRunning: body.syncWorkerModelWhileRunning,
          activator,
        })
      } else {
        result = await createRouterFromWorkspace({
          coordinator,
          ctx,
          logger,
          workspaceId: body.workspaceId,
          cwd: body.cwd,
          routerId: body.routerId,
          name: body.name,
          scope: body.scope,
          instructions: body.instructions,
          notifyMode: body.notifyMode,
          notifyDebounceMs: body.notifyDebounceMs,
          allowDirectExecution: body.allowDirectExecution,
          syncWorkerModelWhileRunning: body.syncWorkerModelWhileRunning,
          activator,
        })
      }
      return okJson({
        action: result.action,
        sessionId: result.sessionId,
        createdNewSession: result.createdNewSession,
        router: result.record === undefined ? null : routerView(coordinator, ctx, result.record),
        message: result.message,
      })
    })

    register(ROUTES.session, ['GET'], async (request) => {
      const url = new URL(request.url)
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (sessionId === '') throw new CoordinatorError('sessionId is required.', 'INVALID_ARGUMENT')
      const router = coordinator.routerBySession(sessionId)
      if (router !== undefined) {
        return okJson({ router: routerView(coordinator, ctx, router), exists: true })
      }
      const info = await readSessionInfo(ctx, sessionId)
      if (info === undefined) return okJson({ router: null, exists: false })
      return okJson({
        router: null,
        exists: true,
        session: {
          sessionId,
          cwd: info.cwd,
          preset: info.preset,
          blank: info.blank,
          live: info.live,
          // Binding always reuses the selected main session in place; it never
          // creates a replacement session.
          canAdoptInPlace: true,
        },
      })
    })
  })
}
