/**
 * Filesystem helpers for per-router work directories.
 *
 * Each Router owns `<workspaceRoot>/<routerId>/`, created when the Router is
 * registered. The Router session keeps its own workspace-root cwd; every
 * Worker it dispatches runs with the Router directory (or a subdirectory) as
 * its session cwd, so DSH's immutable session cwd and the workspace-write
 * sandbox boundary coincide with the Worker's work directory.
 * @module dsh-super-agent/dirs
 */

import { mkdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Resolve and validate a worker directory that must stay inside the router root.
 * @param {string} routerDir absolute router root
 * @param {string | undefined} subdir optional relative subdirectory
 * @returns {string} absolute worker directory
 */
export function resolveWorkerDir(routerDir, subdir) {
  if (subdir === undefined || subdir === '') return routerDir
  if (typeof subdir !== 'string') throw new Error('subdir must be a string')
  if (isAbsolute(subdir)) throw new Error('subdir must be relative to the router directory')
  const candidate = resolve(routerDir, subdir)
  const rel = relative(routerDir, candidate)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('subdir must stay inside the router directory')
  return candidate
}

/**
 * A Router's workspace root follows its session's working directory (a Router
 * bound to a session whose cwd is `/data/im` gets workspace root `/data/im`),
 * and its own directory is `<workspaceRoot>/<routerId>/`. All plugin content
 * for that Router — Worker directories, temp files, metadata — stays inside
 * that directory. Worker sessions take the Router directory or a subdirectory
 * of it as their session cwd, so the workspace-write sandbox root coincides
 * with the Router root for those Workers.
 * @param {string} routerDir absolute router root
 * @param {{ routerId: string, name: string, scope?: string }} record
 * @returns {Promise<void>}
 */
export async function ensureRouterDir(routerDir, record) {
  await mkdir(join(routerDir, 'tmp'), { recursive: true })
  await mkdir(join(routerDir, '.superagent'), { recursive: true })
  const snapshot = {
    routerId: record.routerId,
    name: record.name,
    scope: record.scope,
    createdAt: Date.now(),
  }
  await writeFile(
    join(routerDir, '.superagent', 'router.json'),
    `${JSON.stringify(snapshot, null, 2)}\n`,
    'utf8',
  )
}

/**
 * Read whether a path exists and is a directory.
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Whether `path` is the router root or lies inside it (path-safe check).
 * @param {string} routerDir
 * @param {string} path
 * @returns {boolean}
 */
export function isInsideDir(routerDir, path) {
  const rel = relative(resolve(routerDir), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`))
}
