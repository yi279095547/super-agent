/**
 * Persistence vocabulary for dsh-super-agent.
 *
 * Storage is a declarative `ctx.storageDomain` domain so router records,
 * tasks and bindings survive Host restarts and remain validated on open.
 * Worker sessions themselves are ordinary DSH sessions persisted by DSH.
 * @module dsh-super-agent/store
 */

import { z } from 'zod'

const routerIdSchema = z.string().min(1)
const sessionIdSchema = z.string().min(1)

export const defaultConfigSchema = z.object({
  cwd: z.literal('router').optional(),
  agentPreset: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  notifyDebounceMs: z.number().int().min(0).optional(),
})

export const notifyPolicySchema = z.object({
  mode: z.enum(['all', 'attention-only', 'silent']).optional(),
})

/**
 * One Router: a user-facing coordinator bound to a dedicated directory under
 * the configured workspace root. `routerId` doubles as the directory name and
 * never changes; `name` is a mutable display name.
 */
export const routerRecordSchema = z.object({
  routerId: routerIdSchema,
  name: z.string(),
  sessionId: sessionIdSchema,
  workspaceRoot: z.string(),
  routerDir: z.string(),
  agentPreset: z.string().optional(),
  scope: z.string().optional(),
  instructions: z.string().optional(),
  /** Whether this Router may execute tools directly instead of only dispatching Workers. */
  allowDirectExecution: z.boolean().optional(),
  /**
   * Whether a Router model switch is mirrored onto running Workers. Off by
   * default: Workers sync only when newly dispatched or retried, never mid-turn.
   */
  syncWorkerModelWhileRunning: z.boolean().optional(),
  defaults: defaultConfigSchema.optional(),
  notifyPolicy: notifyPolicySchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

/**
 * One Worker task dispatched by a Router. `version` is used for optimistic
 * compare-and-swap updates; `routerId` is the ownership/isolation key.
 */
export const taskRecordSchema = z.object({
  taskId: z.string().min(1),
  routerId: routerIdSchema,
  title: z.string(),
  brief: z.string(),
  status: z.enum(['queued', 'running', 'waiting_input', 'done', 'failed', 'cancelled', 'archived']),
  parentTaskId: z.string().optional(),
  workerSessionId: sessionIdSchema.optional(),
  workerCwd: z.string().optional(),
  agentPreset: z.string().optional(),
  version: z.number().int().min(0),
  result: z.object({
    summary: z.string(),
    workerSessionId: sessionIdSchema.optional(),
    artifacts: z.array(z.string()).optional(),
  }).optional(),
  error: z.string().optional(),
  archivedFrom: z.enum(['queued', 'running', 'waiting_input', 'done', 'failed', 'cancelled']).optional(),
  notify: z.boolean().optional(),
  dedupeKey: z.string().optional(),
  notifiedAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

/**
 * One outbound endpoint binding for a Router. `kind` identifies the endpoint
 * provider (e.g. a dsh-im conversation); channels stay decoupled from routers.
 */
export const bindingRecordSchema = z.object({
  bindingId: z.string().min(1),
  routerId: routerIdSchema,
  kind: z.string().min(1),
  endpoint: z.object({
    botId: z.string().optional(),
    targetId: z.string().optional(),
    conversationKey: z.string().optional(),
    sessionId: sessionIdSchema.optional(),
  }),
  direction: z.object({
    inbound: z.boolean(),
    outbound: z.enum(['reply', 'proactive', 'none']),
  }),
  isPrimary: z.boolean().optional(),
  createdAt: z.number(),
})

export const routerIndexSchema = z.object({
  routerId: routerIdSchema,
})

export const sessionIndexSchema = z.object({
  routerId: routerIdSchema,
})

/**
 * Declare the storage domain used by the coordinator. Domain names must match
 * /^[a-z][a-z0-9_]*$/; table names share that grammar.
 */
export function domainSpec(defineDomain, domainTable) {
  return defineDomain({
    name: 'super_agent',
    version: 1,
    global: {
      schema: z.object({
        sidebarEntry: z.enum(['auto', 'show', 'hide']).optional(),
      }),
      initial: {},
    },
    tables: {
      routers: domainTable(routerRecordSchema),
      tasks: domainTable(taskRecordSchema),
      bindings: domainTable(bindingRecordSchema),
      router_index: domainTable(routerIndexSchema),
      session_index: domainTable(sessionIndexSchema),
    },
  })
}

/** Zod record schema exported for the coordinator's validation use. */
export const schemas = {
  router: routerRecordSchema,
  task: taskRecordSchema,
  binding: bindingRecordSchema,
}
