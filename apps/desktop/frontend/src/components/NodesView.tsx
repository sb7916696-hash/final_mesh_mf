import { useCallback, useMemo } from 'react'
import {
  api,
  formatBytes,
  formatPercent,
  formatRelative,
  isUnauthorized,
  isUnreachable,
  shortId,
  type CoordinatorNode,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import {
  Badge,
  Bar,
  Card,
  CardHead,
  Empty,
  ErrorNote,
  Loading,
  Stat,
  Unavailable,
  nodeTone,
} from './ui'

// ---------------------------------------------------------------------------
// Nodes lists the members of the room the coordinator knows about. It replaces
// the old "Workers" screen: a browser tab can no longer join, so every row is a
// device running mesh-agent. The panel is read-only.
// ---------------------------------------------------------------------------

function sortedNodes(nodes: CoordinatorNode[]): CoordinatorNode[] {
  const rank: Record<string, number> = { online: 0, suspect: 1, offline: 2 }
  return [...nodes].sort((a, b) => {
    const left = rank[a.status.toLowerCase()] ?? 3
    const right = rank[b.status.toLowerCase()] ?? 3
    if (left !== right) return left - right
    return a.display_name.localeCompare(b.display_name)
  })
}

export default function NodesView({ nodeId }: { nodeId: string | null }) {
  const fetcher = useCallback(() => api.coordinatorNodes(), [])
  const nodes = useApi(fetcher, 5000)

  const rows = useMemo(() => sortedNodes(nodes.data ?? []), [nodes.data])
  const online = rows.filter((node) => node.status.toLowerCase() === 'online').length
  const memory = rows.reduce((total, node) => total + (node.memory_available_bytes || 0), 0)

  const unauthorized = isUnauthorized(nodes.error)
  const unreachable = isUnreachable(nodes.error)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-slate-900">Nodes</h2>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            Devices that joined this room with mesh-agent. Each one decides for itself what it runs.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={unreachable ? 'red' : unauthorized ? 'amber' : online > 0 ? 'green' : 'slate'}>
            {unreachable
              ? 'coordinator unreachable'
              : unauthorized
                ? 'session rejected'
                : `${online} of ${rows.length} online`}
          </Badge>
          <button type="button" onClick={() => nodes.refetch()} className="btn-secondary text-xs">
            Refresh
          </button>
        </div>
      </div>

      {nodes.error && (
        <ErrorNote
          message={
            unauthorized
              ? `${nodes.error.message}. The coordinator needs a session token; the shell reads it from MESH_DASHBOARD_SESSION or session.token in its own data directory.`
              : nodes.error.message
          }
        />
      )}

      {rows.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Stat
            label="Members"
            tone={online > 0 ? 'green' : 'slate'}
            value={rows.length}
            hint={`${online} online right now`}
          />
          <Stat label="Free memory" value={formatBytes(memory)} hint="sum of what every member reports" />
          <Stat
            label="Queued work"
            tone="amber"
            value={rows.reduce((total, node) => total + (node.queue_depth || 0), 0)}
            hint="tasks waiting on a member"
          />
          <Stat
            label="Runtimes offered"
            tone="blue"
            value={new Set(rows.flatMap((node) => node.runtimes)).size}
            hint="distinct runtime names across the room"
          />
        </div>
      )}

      {nodes.loading && !nodes.data ? (
        <Card>
          <Loading label="Reading room members..." />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <Empty
            title="No member has registered"
            hint="Start mesh-agent on a device with --coordinator pointing at this room; it appears here on its next heartbeat."
          />
        </Card>
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {rows.map((node) => (
            <NodeCard key={node.node_id} node={node} mine={node.node_id === nodeId} />
          ))}
        </div>
      )}
    </div>
  )
}

function NodeCard({ node, mine }: { node: CoordinatorNode; mine: boolean }) {
  const memoryUsed =
    node.memory_total_bytes > 0
      ? Math.max(0, 100 - (node.memory_available_bytes / node.memory_total_bytes) * 100)
      : null

  return (
    <Card>
      <CardHead
        title={node.display_name || shortId(node.node_id)}
        detail={`${node.hostname || 'hostname not reported'} / ${node.role} / ${node.trust_state}`}
        action={
          <div className="flex items-center gap-2">
            {mine && <Badge tone="blue">this device</Badge>}
            <Badge tone={nodeTone(node.status)}>{node.status.toLowerCase()}</Badge>
          </div>
        }
      />
      <div className="px-5 py-4">
        <div className="grid gap-x-6 sm:grid-cols-2">
          <div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">Node id</span>
              <span className="truncate font-mono text-[11px] text-slate-700" title={node.node_id}>
                {shortId(node.node_id, 14)}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">Platform</span>
              <span className="truncate text-right text-xs font-medium text-slate-800">
                {node.os_name
                  ? `${node.os_name} ${node.os_version} (${node.architecture})`
                  : '—'}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">CPU</span>
              <span className="truncate text-right text-xs font-medium text-slate-800">
                {node.cpu_model || <Unavailable reason="the node reported no CPU model" />}
                {node.cpu_cores > 0 ? ` / ${node.cpu_cores} threads` : ''}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-2">
              <span className="text-xs text-slate-500">Round trip</span>
              <span className="text-xs font-medium text-slate-800">
                {Number.isFinite(node.rtt_ms) ? `${Math.round(node.rtt_ms)} ms` : '—'}
              </span>
            </div>
          </div>
          <div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">Memory available</span>
              <span className="text-right text-xs font-medium text-slate-800">
                {node.memory_total_bytes > 0
                  ? `${formatBytes(node.memory_available_bytes)} of ${formatBytes(node.memory_total_bytes)}`
                  : '—'}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">GPU</span>
              <span className="truncate text-right text-xs font-medium text-slate-800">
                {node.gpu_model
                  ? `${node.gpu_model}${node.vram_total_bytes > 0 ? ` / ${formatBytes(node.vram_total_bytes)}` : ''}`
                  : <Unavailable reason="the node reported no GPU" />}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-b border-slate-100 py-2">
              <span className="text-xs text-slate-500">Free storage</span>
              <span className="text-right text-xs font-medium text-slate-800">
                {formatBytes(node.storage_available_bytes)}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-2">
              <span className="text-xs text-slate-500">Last heartbeat</span>
              <span className="text-right text-xs font-medium text-slate-800">
                {formatRelative(node.last_seen_ms)}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-3">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-slate-500">CPU utilization</span>
            <span className="font-medium text-slate-800">{formatPercent(node.cpu_utilization)}</span>
          </div>
          <Bar value={node.cpu_utilization} className="mt-1.5" />
        </div>
        {memoryUsed !== null && (
          <div className="mt-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-500">Memory in use</span>
              <span className="font-medium text-slate-800">{formatPercent(memoryUsed)}</span>
            </div>
            <Bar value={memoryUsed} tone="amber" className="mt-1.5" />
          </div>
        )}

        <div className="mt-3 flex flex-wrap gap-1.5">
          {node.runtimes.length > 0 ? (
            node.runtimes.map((runtime) => (
              <Badge key={runtime} tone="blue">
                {runtime}
              </Badge>
            ))
          ) : (
            <span className="text-[11px] text-slate-500">
              No runtime reported by this node.
            </span>
          )}
        </div>
      </div>
    </Card>
  )
}
