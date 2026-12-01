import { useCallback, useEffect, useMemo, useState } from 'react'
import QRCode from 'qrcode'
import {
  api,
  formatBytes,
  formatDuration,
  formatPercent,
  formatRelative,
  isUnreachable,
  shortId,
  taskLatency,
  taskReason,
  type AgentStatus,
  type AgentTask,
  type CoordinatorTask,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import {
  Badge,
  Bar,
  Card,
  CardHead,
  Empty,
  ErrorNote,
  KeyValue,
  Loading,
  Stat,
  Unavailable,
  stateTone,
} from './ui'

// ---------------------------------------------------------------------------
// Overview: this device as mesh-agent reports it, the runs currently executing
// here, and the work this device decided to offload elsewhere.
//
// Everything below is read from one of two surfaces:
//   GET /v1/status, GET /v1/tasks          (this device's agent)
//   GET /api/v1/tasks                      (coordinator, filtered in memory)
// There is no "run in browser" or "contribute compute" control: the agent
// decides by itself whether a task runs here or is moved to the mesh.
// ---------------------------------------------------------------------------

const ACTIVE_STATES = new Set(['admitted', 'running'])

export default function OverviewView({ nodeId }: { nodeId: string | null }) {
  const statusFetcher = useCallback(() => api.agentStatus(), [])
  const tasksFetcher = useCallback(() => api.agentTasks(), [])
  const coordinatorFetcher = useCallback(() => api.coordinatorTasks(), [])
  const sessionFetcher = useCallback(() => api.networkSession(), [])
  const hostIpFetcher = useCallback(() => api.hostIp(), [])
  const hostIpsFetcher = useCallback(() => api.hostIps(), [])

  const status = useApi(statusFetcher, 2000)
  const tasks = useApi(tasksFetcher, 2000)
  const coordinator = useApi(coordinatorFetcher, 5000)
  const session = useApi(sessionFetcher, 3000)
  const hostIp = useApi(hostIpFetcher, 10000)
  const hostIps = useApi(hostIpsFetcher, 10000)

  const [cancelling, setCancelling] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [generatingCode, setGeneratingCode] = useState(false)
  const [copyNotice, setCopyNotice] = useState<string | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string>('')

  // Ensure an initial pairing code is generated for the admin if absent
  useEffect(() => {
    if (session.data?.is_admin && !session.data.pairing_code) {
      api.pairing().then(() => session.refetch()).catch(() => {})
    }
  }, [session.data?.is_admin, session.data?.pairing_code, session])

  async function handleNewCode() {
    setGeneratingCode(true)
    try {
      await api.pairing()
      await session.refetch()
    } catch (err) {
      console.error(err)
    } finally {
      setGeneratingCode(false)
    }
  }

  function handleCopy(text: string, label: string) {
    navigator.clipboard.writeText(text)
    setCopyNotice(`${label} copied!`)
    setTimeout(() => setCopyNotice(null), 2500)
  }

  const device: AgentStatus | null = status.data

  const activeLocal = useMemo(
    () => (tasks.data ?? []).filter((task) => ACTIVE_STATES.has(task.state)),
    [tasks.data],
  )

  const offloads = useMemo(() => {
    const list = coordinator.data ?? []
    if (!nodeId) return []
    return list
      .filter(
        (task) =>
          task.origin_node_id === nodeId &&
          task.assigned_node_id !== null &&
          task.assigned_node_id !== nodeId,
      )
      .sort((a, b) => b.created_at_ms - a.created_at_ms)
      .slice(0, 8)
  }, [coordinator.data, nodeId])

  const agentDown = isUnreachable(status.error)
  const downReason = 'mesh-agent is not running on this device'
  const unreported = 'mesh-agent has not answered yet'

  async function cancelLocal(task: AgentTask) {
    setCancelling(task.task_id)
    setCancelError(null)
    try {
      await api.agentCancel(task.task_id)
      tasks.refetch()
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : String(e))
    } finally {
      setCancelling(null)
    }
  }

  const capabilities = device?.capabilities
  const policy = device?.policy
  const cpu = capabilities?.cpu
  const memory = capabilities?.memory
  const gpu = capabilities?.gpus?.[0]
  const storage = capabilities?.storage
  const network = capabilities?.network

  // Offload threshold & telemetry calculations
  const cpuLoad = cpu?.utilization_percent ?? null
  const cpuThreshold = policy ? 100 - policy.reserve_cpu_percent : 75
  const cpuConstrained = cpuLoad !== null && cpuLoad > cpuThreshold

  const memTotal = memory?.total_bytes ?? 0
  const memAvail = memory?.available_bytes ?? null
  const memReserve = policy?.reserve_memory_bytes ?? 2 * 1024 * 1024 * 1024
  const memConstrained = memAvail !== null && memAvail < memReserve
  const memAvailPercent = memTotal > 0 && memAvail !== null ? (memAvail / memTotal) * 100 : null
  const memReservePercent = memTotal > 0 ? (memReserve / memTotal) * 100 : 0

  const vramTotal = gpu?.total_vram_bytes ?? 0
  const vramAvail = gpu?.available_vram_bytes ?? null
  const vramReserve = policy?.reserve_vram_bytes ?? 512 * 1024 * 1024
  const vramConstrained = vramAvail !== null && vramAvail < vramReserve
  const vramAvailPercent = vramTotal > 0 && vramAvail !== null ? (vramAvail / vramTotal) * 100 : null
  const vramReservePercent = vramTotal > 0 ? (vramReserve / vramTotal) * 100 : 0

  const pairingCode = session.data?.pairing_code
  const roomName = session.data?.cluster?.room_name || localStorage.getItem('mesh_room_name') || 'Mesh-Cluster'
  const isAdmin = session.data?.is_admin ?? false
  const hostAddress = hostIp.data ? `${hostIp.data}:8080` : '127.0.0.1:8080'
  const availableIps = (hostIps.data ?? []).filter((ip) => ip !== '127.0.0.1')

  useEffect(() => {
    if (pairingCode?.code && hostAddress) {
      const payload = JSON.stringify({ host: hostAddress, code: pairingCode.code })
      QRCode.toDataURL(payload, { width: 140, margin: 1 })
        .then(setQrDataUrl)
        .catch(() => {})
    } else {
      setQrDataUrl('')
    }
  }, [pairingCode?.code, hostAddress])

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-slate-900">Overview</h2>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            This device, what it is running right now, and the work it handed to the mesh.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={device ? 'green' : agentDown ? 'red' : 'slate'}>
            {device ? 'agent running' : agentDown ? 'agent down' : 'agent unknown'}
          </Badge>
          <Badge tone={device?.registered ? 'blue' : 'slate'}>
            {device?.registered ? 'registered' : 'not registered'}
          </Badge>
        </div>
      </div>

      {/* Prominent Network Room & Device Pairing Hero Card */}
      <Card className="border-blue-200/80 bg-gradient-to-br from-white via-blue-50/20 to-indigo-50/30 shadow-md">
        <CardHead
          title="Network Room & Device Pairing"
          detail="Connect your Android phone, laptops, or workstations to pool compute, share GPU/RAM, and execute workloads."
          action={
            <div className="flex items-center gap-2">
              {copyNotice && (
                <span className="rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-600 animate-fade-in">
                  {copyNotice}
                </span>
              )}
              <Badge tone={isAdmin ? 'blue' : 'green'}>
                {isAdmin ? 'Admin (Host Coordinator)' : 'Member (Worker Node)'}
              </Badge>
            </div>
          }
        />
        <div className="p-5">
          <div className="grid gap-5 md:grid-cols-3">
            {/* Box 1: Room & Topology */}
            <div className="rounded-xl border border-slate-200/80 bg-white/95 p-4 shadow-2xs flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs font-medium uppercase tracking-wider text-slate-500">
                  <span>Room Details</span>
                  <span className="font-semibold text-blue-600">
                    {session.data?.network_mode || 'MULTIPLE'} Mode
                  </span>
                </div>
                <p className="mt-2 text-xl font-bold tracking-tight text-slate-900">
                  {roomName}
                </p>
                <p className="mt-1 text-xs text-slate-500 leading-relaxed">
                  {isAdmin
                    ? 'This machine is the primary Coordinator for the compute fabric.'
                    : 'Connected as a worker node in this compute fabric.'}
                </p>
              </div>

              <div className="mt-3 border-t border-slate-100 pt-2.5 text-xs text-slate-500 flex items-center justify-between">
                <span>Cluster ID:</span>
                <span className="font-mono text-slate-700 font-medium">
                  {shortId(session.data?.cluster?.cluster_id, 14)}
                </span>
              </div>
            </div>

            {/* Box 2: Host Coordinator IP & Addresses */}
            <div className="rounded-xl border border-slate-200/80 bg-white/95 p-4 shadow-2xs flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs font-medium uppercase tracking-wider text-slate-500">
                  <span>Host Connection Address</span>
                  <span className="text-[10.5px] font-mono text-emerald-600 font-semibold">Port 8080 Active</span>
                </div>

                <div className="mt-2 space-y-2">
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-blue-200/80 bg-blue-50/70 px-3 py-2">
                    <div>
                      <div className="text-[10px] text-blue-700 font-semibold uppercase tracking-wider">Primary Network IP</div>
                      <div className="font-mono text-sm font-bold text-blue-950">{hostAddress}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopy(hostAddress, 'Host IP')}
                      className="rounded border border-blue-200 bg-white px-2 py-1 text-xs font-semibold text-blue-700 shadow-2xs hover:bg-blue-100 transition"
                      title="Copy primary Host IP"
                    >
                      Copy IP
                    </button>
                  </div>

                  {availableIps.length > 1 && (
                    <div>
                      <div className="text-[10px] text-slate-400 font-medium uppercase mb-1">Other Available Interfaces</div>
                      <div className="space-y-1">
                        {availableIps.map((ip) => {
                          const addr = `${ip}:8080`
                          if (addr === hostAddress) return null
                          return (
                            <div key={ip} className="flex items-center justify-between text-xs font-mono text-slate-600 bg-slate-50 px-2.5 py-1 rounded border border-slate-200/70">
                              <span>{addr}</span>
                              <button
                                type="button"
                                onClick={() => handleCopy(addr, 'Alternative IP')}
                                className="text-[10.5px] text-blue-600 hover:text-blue-800 font-sans font-medium"
                              >
                                Copy
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <p className="mt-2 text-[11px] text-slate-400">
                Enter this address on your phone or laptop under "Join Existing Room".
              </p>
            </div>

            {/* Box 3: Active Pairing Code & QR */}
            <div className="rounded-xl border border-slate-200/80 bg-white/95 p-4 shadow-2xs flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs font-medium uppercase tracking-wider text-slate-500">
                  <span>Pairing Join Code</span>
                  {isAdmin && (
                    <button
                      type="button"
                      disabled={generatingCode}
                      onClick={handleNewCode}
                      className="flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-700 disabled:opacity-50"
                    >
                      <span>↻</span>
                      <span>{generatingCode ? 'New...' : 'New Code'}</span>
                    </button>
                  )}
                </div>

                {isAdmin ? (
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <div className="flex-1">
                      <div className="rounded-xl border border-blue-200 bg-blue-50/40 px-3 py-2 text-center shadow-inner">
                        <span className="select-all font-mono text-3xl font-extrabold tracking-[0.2em] text-blue-600">
                          {pairingCode?.code || '------'}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                        <span>
                          {pairingCode?.expires_at_ms && pairingCode.expires_at_ms > Date.now()
                            ? `Valid ~${Math.max(1, Math.round((pairingCode.expires_at_ms - Date.now()) / 60000))}m`
                            : 'Active code'}
                        </span>
                        {pairingCode?.code && (
                          <button
                            type="button"
                            onClick={() => handleCopy(pairingCode.code, 'Pairing Code')}
                            className="font-medium text-blue-600 hover:text-blue-700 underline"
                          >
                            Copy Code
                          </button>
                        )}
                      </div>
                    </div>

                    {qrDataUrl && (
                      <div className="flex flex-col items-center shrink-0">
                        <img
                          src={qrDataUrl}
                          alt="Pairing QR Code"
                          className="h-20 w-20 rounded-lg border border-slate-200 p-0.5 bg-white shadow-2xs"
                        />
                        <span className="mt-0.5 text-[9.5px] font-mono text-slate-400">Scan to Pair</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                    <p className="font-semibold text-slate-800">Connected to Cluster</p>
                    <p className="mt-1 text-[11px] text-slate-500">
                      This node is linked to host coordinator ({hostAddress}).
                    </p>
                  </div>
                )}
              </div>

              <div className="mt-2 text-[10.5px] text-slate-400">
                To connect: Open app on other device &gt; Join Existing Room &gt; Enter Code
              </div>
            </div>
          </div>
        </div>
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Active local tasks"
          tone="blue"
          value={tasks.error && !tasks.data ? <Unavailable reason={downReason} /> : activeLocal.length}
          hint={device ? `${device.active_tasks} admitted or running inside mesh-agent` : 'agent state unavailable'}
        />
        <Stat
          label="Recent offloads"
          value={
            coordinator.error && !coordinator.data ? (
              <Unavailable reason="coordinator state unavailable" />
            ) : (
              offloads.length
            )
          }
          hint="tasks this device moved to another node"
        />
        <Stat
          label="CPU utilization"
          tone={cpuConstrained ? 'amber' : 'green'}
          value={cpu ? formatPercent(cpu.utilization_percent) : <Unavailable reason={unreported} />}
          hint={
            cpu && policy
              ? `${formatPercent(cpu.utilization_percent)} load (offloads > ${cpuThreshold}%)`
              : cpu
                ? `${cpu.logical_cores} logical cores / ${cpu.available_millis} ms free`
                : 'not reported'
          }
        />
        <Stat
          label="Memory available"
          tone={memConstrained ? 'amber' : 'green'}
          value={memory ? formatBytes(memory.available_bytes) : <Unavailable reason={unreported} />}
          hint={
            memory && policy
              ? `${formatBytes(memory.available_bytes)} free (${formatBytes(memReserve)} reserved)`
              : memory
                ? `of ${formatBytes(memory.total_bytes)} / ${formatPercent(memory.pressure_percent)} pressure`
                : 'not reported'
          }
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-[1.05fr_1fr]">
        <Card>
          <CardHead
            title="This device"
            detail="Read from the agent loopback control API on this machine"
            action={
              <Badge tone={device ? 'green' : agentDown ? 'red' : 'slate'}>
                {device ? 'live' : agentDown ? 'down' : 'unknown'}
              </Badge>
            }
          />
          {status.loading && !device ? (
            <Loading label="Reading mesh-agent..." />
          ) : (
            <div className="px-5 py-3">
              <KeyValue label="Node id" value={nodeId ?? <Unavailable reason="no identity.json yet" />} mono />
              <KeyValue
                label="Display name"
                value={device?.display_name || <Unavailable reason={unreported} />}
              />
              <KeyValue
                label="Coordinator"
                value={device?.coordinator || <Unavailable reason={unreported} />}
                mono
              />
              <KeyValue
                label="Control port"
                value={device ? `127.0.0.1:${device.control_port}` : <Unavailable reason={downReason} />}
                mono
              />
              <KeyValue
                label="Platform"
                value={
                  capabilities
                    ? `${capabilities.platform.os_name} ${capabilities.platform.os_version} (${capabilities.platform.architecture})`
                    : <Unavailable reason={unreported} />
                }
              />
              <KeyValue
                label="CPU"
                value={
                  cpu ? `${cpu.model} / ${cpu.physical_cores} physical, ${cpu.logical_cores} logical` : <Unavailable reason={unreported} />
                }
              />
              <KeyValue
                label="Memory"
                value={
                  memory
                    ? `${formatBytes(memory.available_bytes)} available of ${formatBytes(memory.total_bytes)}`
                    : <Unavailable reason={unreported} />
                }
              />
              <KeyValue
                label="GPU"
                value={
                  gpu ? `${gpu.model} / ${formatBytes(gpu.available_vram_bytes)} free VRAM` : <Unavailable reason="no GPU reported by the agent" />
                }
              />
              <KeyValue
                label="Storage"
                value={
                  storage
                    ? `${formatBytes(storage.available_bytes)} free / ${storage.read_mbps} MB/s read`
                    : <Unavailable reason={unreported} />
                }
              />
              <KeyValue
                label="Network"
                value={
                  network
                    ? `${network.interface_type} / ${network.rtt_ms} ms / ${network.estimated_throughput_mbps} Mbps`
                    : <Unavailable reason={unreported} />
                }
              />
              <KeyValue
                label="Runtimes"
                value={
                  capabilities?.runtimes && capabilities.runtimes.length > 0
                    ? capabilities.runtimes.join(', ')
                    : <Unavailable reason="the agent reports no runtime" />
                }
              />
              <KeyValue
                label="Power"
                value={
                  capabilities?.power
                    ? capabilities.power.battery_percent === null
                    ? capabilities.power.source
                    : `${capabilities.power.battery_percent}% / ${capabilities.power.source}`
                    : <Unavailable reason="not reported on this platform" />
                }
              />
              <KeyValue
                label="Thermal"
                value={
                  capabilities?.thermal
                    ? capabilities.thermal.max_temp_c === null
                    ? `${capabilities.thermal.throttled ? 'throttled' : 'nominal'} / ${capabilities.thermal.source}`
                    : `${capabilities.thermal.max_temp_c} C / ${capabilities.thermal.throttled ? 'throttled' : 'nominal'}`
                    : <Unavailable reason="not reported on this platform" />
                }
              />
            </div>
          )}
          {memory && (
            <div className="border-t border-slate-100 px-5 py-4">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Memory pressure</span>
                <span className="font-medium text-slate-800">
                  {formatPercent(memory.pressure_percent)}
                </span>
              </div>
              <Bar value={memory.pressure_percent} tone="amber" className="mt-1.5" />
            </div>
          )}
        </Card>

        {/* Admission Policy & Dynamic Hardware Telemetry Overlays */}
        <Card>
          <CardHead
            title="Admission Policy & Telemetry Overlays"
            detail="Hardware limits and real-time utilization vs offload thresholds"
            action={
              policy && (
                <Badge tone={cpuConstrained || memConstrained || vramConstrained ? 'amber' : 'green'}>
                  {cpuConstrained || memConstrained || vramConstrained
                    ? 'Offload Active'
                    : 'All Nominal'}
                </Badge>
              )
            }
          />
          {device ? (
            <div className="divide-y divide-slate-100 px-5 py-3">
              {/* Dynamic Telemetry Visual Gauges Section */}
              <div className="space-y-4 pb-4">
                <p className="text-[11.5px] font-semibold uppercase tracking-wider text-slate-500">
                  Live Telemetry vs Threshold Markers
                </p>

                {/* CPU Gauge */}
                <div className="space-y-1 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700">CPU Load vs Offload Limit</span>
                    <span className="font-mono text-[11.5px] text-slate-800">
                      {cpuLoad !== null ? formatPercent(cpuLoad) : '—'} / max {cpuThreshold}%
                    </span>
                  </div>
                  <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full transition-all duration-300 ${
                        cpuConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, cpuLoad ?? 0))}%` }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                      style={{ left: `${Math.min(100, Math.max(0, cpuThreshold))}%` }}
                      title={`Offload threshold: ${cpuThreshold}%`}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10.5px] text-slate-500">
                    <span>Reserve: {device.policy.reserve_cpu_percent}%</span>
                    <Badge tone={cpuConstrained ? 'amber' : 'green'}>
                      {cpuLoad === null
                        ? 'no live cpu'
                        : cpuConstrained
                          ? 'Triggers offload'
                          : 'Local execution ok'}
                    </Badge>
                  </div>
                </div>

                {/* Memory Gauge */}
                <div className="space-y-1 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700">Memory Headroom vs Floor</span>
                    <span className="font-mono text-[11.5px] text-slate-800">
                      {memAvail !== null ? formatBytes(memAvail) : '—'} free / {formatBytes(memReserve)} floor
                    </span>
                  </div>
                  <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full transition-all duration-300 ${
                        memConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, memAvailPercent ?? 0))}%` }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                      style={{ left: `${Math.min(100, Math.max(0, memReservePercent))}%` }}
                      title={`Reserve floor: ${formatBytes(memReserve)}`}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10.5px] text-slate-500">
                    <span>Total RAM: {formatBytes(memTotal)}</span>
                    <Badge tone={memConstrained ? 'amber' : 'green'}>
                      {memAvail === null
                        ? 'no live ram'
                        : memConstrained
                          ? 'Below reserve floor'
                          : 'Headroom nominal'}
                    </Badge>
                  </div>
                </div>

                {/* GPU VRAM Gauge */}
                <div className="space-y-1 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700">GPU VRAM Headroom</span>
                    <span className="font-mono text-[11.5px] text-slate-800">
                      {vramAvail !== null ? formatBytes(vramAvail) : 'No GPU'} / {formatBytes(vramReserve)} reserve
                    </span>
                  </div>
                  {gpu ? (
                    <>
                      <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-200">
                        <div
                          className={`h-full transition-all duration-300 ${
                            vramConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                          }`}
                          style={{ width: `${Math.min(100, Math.max(0, vramAvailPercent ?? 0))}%` }}
                        />
                        <div
                          className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                          style={{ left: `${Math.min(100, Math.max(0, vramReservePercent))}%` }}
                          title={`VRAM reserve floor: ${formatBytes(vramReserve)}`}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10.5px] text-slate-500">
                        <span>{gpu.model}</span>
                        <Badge tone={vramConstrained ? 'amber' : 'green'}>
                          {vramConstrained ? 'Below VRAM reserve' : 'Headroom nominal'}
                        </Badge>
                      </div>
                    </>
                  ) : (
                    <div className="text-[10.5px] text-slate-400">
                      No discrete GPU active. GPU-demanding workloads will automatically offload to mesh.
                    </div>
                  )}
                </div>
              </div>

              {/* Policy Limits KeyValues */}
              <div className="pt-3">
                <KeyValue label="Reserved CPU" value={`${device.policy.reserve_cpu_percent}%`} />
                <KeyValue label="Reserved memory" value={formatBytes(device.policy.reserve_memory_bytes)} />
                <KeyValue label="Reserved VRAM" value={formatBytes(device.policy.reserve_vram_bytes)} />
                <KeyValue label="Max concurrent tasks" value={String(device.policy.max_concurrent_tasks)} />
                <KeyValue label="Minimum speedup" value={`${device.policy.min_speedup}x`} />
                <KeyValue
                  label="On battery"
                  value={device.policy.allow_on_battery ? 'allowed' : 'not allowed'}
                />
                <KeyValue
                  label="When throttled"
                  value={device.policy.allow_when_throttled ? 'allowed' : 'not allowed'}
                />
              </div>
            </div>
          ) : status.loading ? (
            <Loading label="Reading the admission policy..." />
          ) : (
            <div className="px-5 py-3">
              <Empty
                title="Policy unavailable"
                hint="The limits are reported by mesh-agent over its loopback control API."
              />
            </div>
          )}
        </Card>
      </div>

      <Card>
        <CardHead
          title="Active local tasks"
          detail="Runs mesh-agent is executing or has admitted on this device"
          action={
            <button type="button" onClick={() => tasks.refetch()} className="btn-secondary text-[11px]">
              Refresh
            </button>
          }
        />
        {tasks.loading && !tasks.data ? (
          <Loading />
        ) : activeLocal.length === 0 ? (
          <Empty
            title="No local task is running"
            hint={
              agentDown
                ? 'Nothing reports local runs while mesh-agent is down.'
                : 'mesh-agent has admitted no task on this device right now.'
            }
          />
        ) : (
          <ul className="divide-y divide-slate-100">
            {activeLocal.map((task) => (
              <AgentRunRow
                key={task.task_id}
                task={task}
                busy={cancelling === task.task_id}
                onCancel={() => void cancelLocal(task)}
              />
            ))}
          </ul>
        )}
        {cancelError && (
          <div className="border-t border-slate-100 px-5 py-3">
            <ErrorNote message={cancelError} />
          </div>
        )}
      </Card>

      <Card>
        <CardHead
          title="Recent offloads"
          detail="Tasks this device started and another node executed"
          action={
            coordinator.error && !coordinator.data ? (
              <Badge tone="amber">coordinator unreachable</Badge>
            ) : (
              <Badge tone="slate">{offloads.length} shown</Badge>
            )
          }
        />
        {coordinator.loading && !coordinator.data ? (
          <Loading />
        ) : !nodeId ? (
          <Empty
            title="Node identity unavailable"
            hint="No identity.json exists in the agent data directory yet, so offloads cannot be attributed to this device."
          />
        ) : offloads.length === 0 ? (
          <Empty
            title="No offloaded tasks"
            hint="When this device encounters resource pressure, runs are handed to the mesh and listed here."
          />
        ) : (
          <ul className="divide-y divide-slate-100">
            {offloads.map((task) => (
              <OffloadRow key={task.task_id} task={task} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}

function AgentRunRow({
  task,
  busy,
  onCancel,
}: {
  task: AgentTask
  busy: boolean
  onCancel: () => void
}) {
  return (
    <li className="flex items-center justify-between gap-4 px-5 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-semibold text-slate-800">{task.name}</span>
          <Badge tone={stateTone(task.state)}>{task.state}</Badge>
        </div>
        <p className="mt-0.5 font-mono text-[11px] text-slate-500">
          id: {shortId(task.task_id, 16)} · started {formatDuration(task.duration_ms)} ago
        </p>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onCancel}
        className="btn-danger px-2.5 py-1 text-xs"
      >
        {busy ? 'Cancelling...' : 'Cancel'}
      </button>
    </li>
  )
}

function OffloadRow({ task }: { task: CoordinatorTask }) {
  const reason = taskReason(task)
  const latency = taskLatency(task)
  return (
    <li className="flex items-center justify-between gap-4 px-5 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-semibold text-slate-800">{task.name}</span>
          <Badge tone={stateTone(task.state)}>{task.state}</Badge>
          {task.assigned_node_name && (
            <span className="text-[11px] text-slate-500">→ {task.assigned_node_name}</span>
          )}
        </div>
        <p className="mt-0.5 text-[11px] text-slate-500">
          {reason ? (
            <span className="font-medium text-slate-600">Reason: {reason}</span>
          ) : (
            'Offloaded automatically'
          )}
          {latency !== null && ` · ${formatDuration(latency)}`}
          {task.completed_at_ms && ` · finished ${formatRelative(task.completed_at_ms)}`}
        </p>
      </div>
      <span className="font-mono text-[11px] text-slate-400">
        {shortId(task.task_id, 10)}
      </span>
    </li>
  )
}
