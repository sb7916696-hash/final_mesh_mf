import { useCallback, useMemo, useState } from 'react'
import {
  api,
  formatBytes,
  formatDuration,
  formatRelative,
  isUnauthorized,
  isUnreachable,
  shortId,
  taskLatency,
  taskReason,
  taskRuntime,
  type CoordinatorTask,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import {
  Badge,
  Card,
  CardHead,
  Empty,
  ErrorNote,
  Loading,
  Unavailable,
  stateTone,
} from './ui'

// ---------------------------------------------------------------------------
// Tasks is a read-only view of the coordinator's task list. The only write it
// offers is cancelling a task that is still in flight. Nothing here submits
// work: offloading is a decision mesh-agent makes on the device that owns the
// task, and this shell is not a participant in it.
// ---------------------------------------------------------------------------

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED'])
const STATES = [
  'ALL',
  'PENDING',
  'ASSIGNED',
  'LEASED',
  'RUNNING',
  'RECOVERY_CHECK',
  'RESUMABLE',
  'REASSIGNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]

function transferLabel(state: string, bytes: number): string {
  const label = state || 'unknown'
  if (bytes <= 0) return label
  return `${label} / ${formatBytes(bytes)}`
}

export default function TasksView() {
  const fetcher = useCallback(() => api.coordinatorTasks(), [])
  const tasks = useApi(fetcher, 5000)

  const [query, setQuery] = useState('')
  const [state, setState] = useState('ALL')
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [submittingTask, setSubmittingTask] = useState(false)

  const rows = useMemo(() => {
    const list = tasks.data ?? []
    const needle = query.trim().toLowerCase()
    return list
      .filter((task) => state === 'ALL' || task.state.toUpperCase() === state)
      .filter((task) => {
        if (!needle) return true
        return (
          task.name.toLowerCase().includes(needle) ||
          task.task_id.toLowerCase().includes(needle) ||
          (task.assigned_node_name ?? '').toLowerCase().includes(needle) ||
          task.origin_node_id.toLowerCase().includes(needle)
        )
      })
      .sort((a, b) => b.created_at_ms - a.created_at_ms)
  }, [tasks.data, query, state])

  async function cancel(task: CoordinatorTask) {
    setBusy(task.task_id)
    setActionError(null)
    try {
      await api.cancelCoordinatorTask(task.task_id)
      tasks.refetch()
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function dispatchQuickTask(title: string, workloadType: string) {
    setSubmittingTask(true)
    setActionError(null)
    try {
      const nodeId = localStorage.getItem('mesh_node_id') || undefined
      await api.submitCoordinatorTask({
        name: title,
        workload_type: workloadType,
        priority: 'high',
        submitted_by: nodeId,
        payload: { benchmark: true, timestamp: Date.now() },
      })
      tasks.refetch()
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setSubmittingTask(false)
    }
  }

  const unauthorized = isUnauthorized(tasks.error)
  const unreachable = isUnreachable(tasks.error)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-slate-900">Tasks</h2>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            Everything the coordinator has scheduled, including the work this device offloaded.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={unreachable ? 'red' : unauthorized ? 'amber' : 'slate'}>
            {unreachable
              ? 'coordinator unreachable'
              : unauthorized
                ? 'session rejected'
                : `${rows.length} of ${(tasks.data ?? []).length} shown`}
          </Badge>
          <button
            type="button"
            disabled={submittingTask}
            onClick={() => dispatchQuickTask('Distributed Matrix Benchmark', 'simulation')}
            className="btn-primary text-xs flex items-center gap-1.5"
            title="Submit a real distributed compute task to the cluster"
          >
            <span>⚡</span>
            <span>{submittingTask ? 'Dispatching...' : 'Dispatch Benchmark Job'}</span>
          </button>
          <button type="button" onClick={() => tasks.refetch()} className="btn-secondary text-xs">
            Refresh
          </button>
        </div>
      </div>

      {tasks.error && (
        <ErrorNote
          message={
            unauthorized
              ? `${tasks.error.message}. The coordinator needs a session token; the shell reads it from MESH_DASHBOARD_SESSION or session.token in its own data directory.`
              : tasks.error.message
          }
        />
      )}
      {actionError && <ErrorNote message={actionError} />}

      <Card>
        <CardHead
          title="Coordinator task list"
          detail="Origin is the device that owns the result; assigned is the device that ran it."
          action={
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter by name or node"
                className="input h-9 w-[210px] py-0 text-xs"
                spellCheck={false}
              />
              <select
                value={state}
                onChange={(event) => setState(event.target.value)}
                className="input h-9 w-[150px] py-0 text-xs"
              >
                {STATES.map((value) => (
                  <option key={value} value={value}>
                    {value === 'ALL' ? 'All states' : value.toLowerCase()}
                  </option>
                ))}
              </select>
            </div>
          }
        />

        {tasks.loading && !tasks.data ? (
          <Loading label="Reading the coordinator..." />
        ) : rows.length === 0 ? (
          <Empty
            title={tasks.data && tasks.data.length > 0 ? 'No task matches the filter' : 'No task recorded'}
            hint={
              tasks.data && tasks.data.length > 0
                ? 'Clear the filter to see the full task list.'
                : 'The coordinator has not recorded any task yet.'
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1120px] text-left text-xs">
              <thead className="table-head">
                <tr>
                  <th className="px-5 py-2.5">Task</th>
                  <th className="px-3 py-2.5">Origin</th>
                  <th className="px-3 py-2.5">Assigned</th>
                  <th className="px-3 py-2.5">State</th>
                  <th className="px-3 py-2.5">Input transfer</th>
                  <th className="px-3 py-2.5">Output transfer</th>
                  <th className="px-3 py-2.5">Restore</th>
                  <th className="px-3 py-2.5">Created</th>
                  <th className="px-3 py-2.5">Started</th>
                  <th className="px-3 py-2.5">Duration</th>
                  <th className="px-3 py-2.5">Latency</th>
                  <th className="px-3 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((task) => {
                  const terminal = TERMINAL.has(task.state.toUpperCase())
                  return (
                    <tr key={task.task_id} className="align-top">
                      <td className="px-5 py-3">
                        <p className="max-w-[230px] truncate font-medium text-slate-900">{task.name}</p>
                        <p className="mt-0.5 font-mono text-[10.5px] text-slate-500">
                          {shortId(task.task_id, 12)} / {task.workload_type}
                          {task.attempts > 1 ? ` / ${task.attempts} attempts` : ''}
                        </p>
                        {taskReason(task) && (
                          <p className="mt-1 max-w-[260px] whitespace-normal text-[10.5px] leading-snug text-slate-500">
                            {taskReason(task)}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 font-mono text-[10.5px] text-slate-600">
                        {task.origin_node_id === '' ? (
                          <Unavailable reason="the coordinator did not record an origin" />
                        ) : (
                          shortId(task.origin_node_id)
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {task.assigned_node_id ? (
                          <>
                            <p className="max-w-[150px] truncate text-slate-800">
                              {task.assigned_node_name || shortId(task.assigned_node_id)}
                            </p>
                            <p className="mt-0.5 font-mono text-[10.5px] text-slate-500">
                              {shortId(task.assigned_node_id, 10)}
                            </p>
                          </>
                        ) : (
                          <Unavailable reason="no node has been assigned yet" />
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <Badge tone={stateTone(task.state)}>{task.state.toLowerCase()}</Badge>
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {transferLabel(task.input_transfer_state, task.input_bytes)}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {transferLabel(task.output_transfer_state, task.output_bytes)}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">{task.restore_state}</td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {formatRelative(task.created_at_ms)}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {formatRelative(task.started_at_ms)}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {formatDuration(taskRuntime(task))}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-slate-700">
                        {formatDuration(taskLatency(task))}
                      </td>
                      <td className="px-3 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => void cancel(task)}
                          disabled={terminal || busy === task.task_id}
                          className="btn-danger px-2.5 py-1 text-[11px]"
                          title={
                            terminal
                              ? 'the task has already finished'
                              : 'asks the coordinator to cancel the task'
                          }
                        >
                          {busy === task.task_id ? 'Cancelling...' : 'Cancel'}
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="px-1 text-[11px] leading-relaxed text-slate-500">
        Cancelling stops the task at the coordinator. A task already running on a node ends when that
        node acknowledges the cancellation; the state column shows the outcome.
      </p>
    </div>
  )
}
