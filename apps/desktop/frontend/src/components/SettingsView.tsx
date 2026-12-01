import { useCallback, useEffect, useState } from 'react'
import {
  api,
  formatBytes,
  formatPercent,
  isUnreachable,
  shortId,
  type Settings,
  type SettingsView as SettingsViewPayload,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import { Badge, Card, CardHead, Empty, ErrorNote, Icon, KeyValue, Loading, Unavailable } from './ui'

// ---------------------------------------------------------------------------
// Settings edits the shell's own settings.json. The values are passed to the
// Tauri command, persisted to disk, and synchronized with mesh-agent's
// dynamic admission policy via PUT /v1/policy.
// ---------------------------------------------------------------------------

const CONFLICT_POLICIES = ['refuse', 'overwrite-if-unchanged', 'rename'] as const

interface FormState {
  coordinator_url: string
  agent_port: string
  data_dir: string
  conflict_policy: string
  notification_channel: string
  reserve_cpu_percent: number
  reserve_memory_bytes: number
  reserve_vram_bytes: number
}

function formFrom(view: SettingsViewPayload): FormState {
  return {
    coordinator_url: view.coordinator_url,
    agent_port: String(view.agent_port),
    data_dir: view.data_dir,
    conflict_policy: view.conflict_policy,
    notification_channel: view.notification_channel,
    reserve_cpu_percent: view.reserve_cpu_percent ?? 25.0,
    reserve_memory_bytes: view.reserve_memory_bytes ?? 2 * 1024 * 1024 * 1024,
    reserve_vram_bytes: view.reserve_vram_bytes ?? 512 * 1024 * 1024,
  }
}

export default function SettingsView({
  nodeId,
  onSaved,
  onResetNetwork,
}: {
  nodeId: string | null
  onSaved: (view: SettingsViewPayload) => void
  onResetNetwork?: () => void
}) {
  const fetcher = useCallback(() => api.settings(), [])
  const settings = useApi(fetcher, 0)

  const statusFetcher = useCallback(() => api.agentStatus(), [])
  const agentStatus = useApi(statusFetcher, 2000)

  const clusterFetcher = useCallback(() => api.coordinatorCluster(), [])
  const cluster = useApi(clusterFetcher, 4000)

  const sessionFetcher = useCallback(() => api.networkSession(), [])
  const session = useApi(sessionFetcher, 4000)

  const [form, setForm] = useState<FormState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [netBusy, setNetBusy] = useState(false)
  const [netNotice, setNetNotice] = useState<string | null>(null)
  const [netError, setNetError] = useState<string | null>(null)

  useEffect(() => {
    if (settings.data) setForm(formFrom(settings.data))
  }, [settings.data])

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => (current ? { ...current, [key]: value } : current))
    setNotice(null)
  }

  async function handleDisconnectNetwork() {
    setNetBusy(true)
    setNetError(null)
    setNetNotice(null)
    try {
      if (form) {
        const localDefault = 'http://127.0.0.1:8080'
        update('coordinator_url', localDefault)
        await api.saveSettings({
          coordinator_url: localDefault,
          agent_port: Number(form.agent_port),
          data_dir: form.data_dir,
          conflict_policy: form.conflict_policy,
          notification_channel: form.notification_channel,
          reserve_cpu_percent: form.reserve_cpu_percent,
          reserve_memory_bytes: form.reserve_memory_bytes,
          reserve_vram_bytes: form.reserve_vram_bytes,
        })
      }
      setNetNotice('Disconnected from remote mesh room. Returned to local coordinator.')
      localStorage.removeItem('mesh_network_joined')
      localStorage.removeItem('mesh_room_name')
      cluster.refetch()
      session.refetch()
      if (onResetNetwork) {
        onResetNetwork()
      }
    } catch (err: any) {
      setNetError(err.message || 'Failed to disconnect from network')
    } finally {
      setNetBusy(false)
    }
  }

  async function handleDeleteNetworkConfig() {
    if (typeof window !== 'undefined' && !window.confirm('Are you sure you want to delete and reset the current network room configuration? This clears all paired nodes.')) {
      return
    }
    setNetBusy(true)
    setNetError(null)
    setNetNotice(null)
    try {
      await api.resetNetwork()
      setNetNotice('Network configuration deleted and reset to standalone mode successfully.')
      localStorage.removeItem('mesh_network_joined')
      localStorage.removeItem('mesh_room_name')
      cluster.refetch()
      session.refetch()
      settings.refetch()
      if (onResetNetwork) {
        onResetNetwork()
      }
    } catch (err: any) {
      setNetError(err.message || 'Failed to reset network configuration')
    } finally {
      setNetBusy(false)
    }
  }

  async function handleReconnectNetwork() {
    setNetBusy(true)
    setNetError(null)
    setNetNotice(null)
    try {
      await api.coordinatorCluster()
      cluster.refetch()
      session.refetch()
      agentStatus.refetch()
      setNetNotice('Network handshake re-established and status synchronized.')
    } catch (err: any) {
      setNetError('Reconnect failed: coordinator is unreachable on ' + (form?.coordinator_url || 'configured URL'))
    } finally {
      setNetBusy(false)
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!form) return
    const port = Number(form.agent_port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('The agent control port must be a whole number between 1 and 65535.')
      return
    }
    const cpuVal = Number(form.reserve_cpu_percent)
    if (!Number.isFinite(cpuVal) || cpuVal < 0 || cpuVal > 100) {
      setError('CPU reserve percentage must be between 0 and 100.')
      return
    }
    const payload: Settings = {
      coordinator_url: form.coordinator_url,
      agent_port: port,
      data_dir: form.data_dir,
      conflict_policy: form.conflict_policy,
      notification_channel: form.notification_channel,
      reserve_cpu_percent: cpuVal,
      reserve_memory_bytes: Number(form.reserve_memory_bytes),
      reserve_vram_bytes: Number(form.reserve_vram_bytes),
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const next = await api.saveSettings(payload)
      setForm(formFrom(next))
      setNotice('Settings saved to disk and synchronized with mesh-agent policy.')
      onSaved(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const desktopUnavailable = isUnreachable(settings.error) && !api.isDesktop

  // Live telemetry metrics from agent status
  const caps = agentStatus.data?.capabilities
  const liveCpu = caps?.cpu
  const liveMemory = caps?.memory
  const liveGpu = caps?.gpus?.[0]

  const totalRam = liveMemory?.total_bytes ?? 16 * 1024 * 1024 * 1024
  const maxRamGiB = Math.max(32, Math.ceil(totalRam / (1024 * 1024 * 1024)))
  const totalVram = liveGpu?.total_vram_bytes ?? 8 * 1024 * 1024 * 1024
  const maxVramGiB = Math.max(16, Math.ceil(totalVram / (1024 * 1024 * 1024)))

  // Telemetry vs proposed threshold computations
  const currentCpuLoad = liveCpu?.utilization_percent ?? null
  const proposedCpuMaxLoad = form ? 100 - form.reserve_cpu_percent : 75
  const cpuConstrained = currentCpuLoad !== null && currentCpuLoad > proposedCpuMaxLoad

  const currentMemAvailable = liveMemory?.available_bytes ?? null
  const proposedMemReserve = form?.reserve_memory_bytes ?? 2 * 1024 * 1024 * 1024
  const memConstrained = currentMemAvailable !== null && currentMemAvailable < proposedMemReserve

  const currentVramAvailable = liveGpu?.available_vram_bytes ?? null
  const proposedVramReserve = form?.reserve_vram_bytes ?? 512 * 1024 * 1024
  const vramConstrained =
    currentVramAvailable !== null && currentVramAvailable < proposedVramReserve

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[18px] font-semibold tracking-tight text-slate-900">Settings</h2>
        <p className="mt-0.5 text-[12.5px] text-slate-500">
          Configure automatic task offload thresholds, hardware limits, and node connectivity.
          Settings are saved to disk and synchronized with the agent runtime.
        </p>
      </div>

      {settings.error && (
        <ErrorNote
          message={
            desktopUnavailable
              ? 'Settings are stored by the desktop shell, so this form only works in the Tauri window. The values below cannot be read from a plain browser.'
              : settings.error.message
          }
        />
      )}
      {error && <ErrorNote message={error} />}
      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700">
          {notice}
        </div>
      )}

      {settings.loading && !settings.data ? (
        <Card>
          <Loading label="Reading settings..." />
        </Card>
      ) : !form ? (
        <Card>
          <Empty
            title="Settings not available"
            hint="The form is populated by the desktop shell so the values are read from disk, never from browser storage."
          />
        </Card>
      ) : (
        <form onSubmit={submit} className="space-y-5">
          {/* Network Room & Connection Management */}
          <Card>
            <CardHead
              title="Network Room & Mesh Connection"
              detail="Control cluster pairing, disconnect from remote networks, or reset network configuration"
              action={
                <Badge tone={cluster.data?.status === 'running' ? 'green' : 'amber'}>
                  {cluster.data?.status === 'running' ? 'Connected' : 'Standalone'}
                </Badge>
              }
            />

            <div className="space-y-4 px-5 py-5">
              {netError && <ErrorNote message={netError} />}
              {netNotice && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700">
                  {netNotice}
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
                  <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Active Room Name</span>
                  <div className="mt-1 text-sm font-semibold text-slate-900">
                    {session.data?.cluster?.room_name || cluster.data?.room_name || 'Mesh Room'}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
                    Mode: {session.data?.network_mode || cluster.data?.network_mode || 'SINGLE'}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5">
                  <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Coordinator Endpoint</span>
                  <div className="mt-1 font-mono text-sm font-semibold text-indigo-600 truncate">
                    {form.coordinator_url}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    Cluster ID: {shortId(cluster.data?.cluster_id ?? 'None', 14)}
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center gap-3 pt-2">
                <button
                  type="button"
                  disabled={netBusy}
                  onClick={handleReconnectNetwork}
                  className="btn-secondary text-xs flex items-center gap-1.5"
                >
                  <Icon name="cluster" className="h-3.5 w-3.5" />
                  {netBusy ? 'Connecting...' : 'Reconnect to Network'}
                </button>

                <button
                  type="button"
                  disabled={netBusy}
                  onClick={handleDisconnectNetwork}
                  className="btn-secondary text-xs text-amber-700 hover:text-amber-800 border-amber-200 hover:bg-amber-50"
                >
                  Disconnect / Leave Network
                </button>

                <button
                  type="button"
                  disabled={netBusy}
                  onClick={handleDeleteNetworkConfig}
                  className="btn-secondary text-xs text-rose-700 hover:text-rose-800 border-rose-200 hover:bg-rose-50 ml-auto"
                >
                  Delete Network & Reset
                </button>
              </div>
            </div>
          </Card>

          {/* Automatic Task Offload Thresholds (Requirement R1) */}
          <Card>
            <CardHead
              title="Automatic Task Offload Thresholds"
              detail="Tasks exceeding local limits are automatically evaluated and offloaded to remote or distributed nodes"
              action={
                <Badge tone={agentStatus.data ? 'green' : 'slate'}>
                  {agentStatus.data ? 'agent connected' : 'agent offline'}
                </Badge>
              }
            />

            <div className="space-y-6 px-5 py-5">
              {/* CPU Reserve % */}
              <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="label text-[13px] font-semibold text-slate-800">
                      CPU Reserve
                    </span>
                    <span className="ml-2 font-mono text-sm font-semibold text-blue-600">
                      {form.reserve_cpu_percent}%
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-500">
                      Offload limit: {proposedCpuMaxLoad}% load
                    </span>
                    <Badge tone={cpuConstrained ? 'amber' : 'green'}>
                      {currentCpuLoad === null
                        ? 'no live cpu data'
                        : cpuConstrained
                          ? 'Constrained (would offload)'
                          : 'Nominal (local ok)'}
                    </Badge>
                  </div>
                </div>

                <p className="mt-1 text-[11px] text-slate-500">
                  Percentage of CPU capacity reserved exclusively for the host system. When
                  active load exceeds {proposedCpuMaxLoad}%, new tasks automatically offload.
                </p>

                <div className="mt-3 flex items-center gap-4">
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={form.reserve_cpu_percent}
                    onChange={(e) => update('reserve_cpu_percent', Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-blue-600"
                  />
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      value={form.reserve_cpu_percent}
                      onChange={(e) => update('reserve_cpu_percent', Math.max(0, Math.min(100, Number(e.target.value))))}
                      className="input w-20 px-2 py-1 text-center font-mono text-xs"
                    />
                    <span className="text-xs text-slate-500">%</span>
                  </div>
                </div>

                {/* Live telemetry indicator bar */}
                <div className="mt-3">
                  <div className="flex justify-between text-[10.5px] text-slate-500">
                    <span>
                      Live CPU utilization: {currentCpuLoad !== null ? formatPercent(currentCpuLoad) : '—'}
                    </span>
                    <span>Max allowed load: {proposedCpuMaxLoad}%</span>
                  </div>
                  <div className="relative mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full transition-all duration-300 ${
                        cpuConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(0, currentCpuLoad ?? 0))}%` }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                      style={{ left: `${Math.min(100, Math.max(0, proposedCpuMaxLoad))}%` }}
                      title={`Offload threshold: ${proposedCpuMaxLoad}%`}
                    />
                  </div>
                </div>
              </div>

              {/* RAM Reserve / Threshold */}
              <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="label text-[13px] font-semibold text-slate-800">
                      RAM Reserve Floor
                    </span>
                    <span className="ml-2 font-mono text-sm font-semibold text-blue-600">
                      {formatBytes(form.reserve_memory_bytes)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-500">
                      Available: {currentMemAvailable !== null ? formatBytes(currentMemAvailable) : '—'}
                    </span>
                    <Badge tone={memConstrained ? 'amber' : 'green'}>
                      {currentMemAvailable === null
                        ? 'no live ram data'
                        : memConstrained
                          ? 'Constrained (would offload)'
                          : 'Nominal (local ok)'}
                    </Badge>
                  </div>
                </div>

                <p className="mt-1 text-[11px] text-slate-500">
                  Minimum host memory floor that must remain free. Tasks requiring more memory than
                  the remaining headroom are automatically offloaded with a memory constraint.
                </p>

                <div className="mt-3 flex items-center gap-4">
                  <input
                    type="range"
                    min="536870912" // 512 MiB
                    max={String(maxRamGiB * 1024 * 1024 * 1024)}
                    step="268435456" // 256 MiB
                    value={form.reserve_memory_bytes}
                    onChange={(e) => update('reserve_memory_bytes', Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-blue-600"
                  />
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      step="0.25"
                      min="0.5"
                      max={maxRamGiB}
                      value={(form.reserve_memory_bytes / (1024 * 1024 * 1024)).toFixed(2)}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value)
                        if (!isNaN(val) && val >= 0) {
                          update('reserve_memory_bytes', Math.round(val * 1024 * 1024 * 1024))
                        }
                      }}
                      className="input w-20 px-2 py-1 text-center font-mono text-xs"
                    />
                    <span className="text-xs text-slate-500">GiB</span>
                  </div>
                </div>

                {/* Live RAM indicator bar */}
                <div className="mt-3">
                  <div className="flex justify-between text-[10.5px] text-slate-500">
                    <span>
                      Free RAM: {currentMemAvailable !== null ? formatBytes(currentMemAvailable) : '—'} /{' '}
                      {formatBytes(totalRam)}
                    </span>
                    <span>Reserve floor: {formatBytes(form.reserve_memory_bytes)}</span>
                  </div>
                  <div className="relative mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full transition-all duration-300 ${
                        memConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                      }`}
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(0, ((currentMemAvailable ?? 0) / totalRam) * 100),
                        )}%`,
                      }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                      style={{
                        left: `${Math.min(
                          100,
                          Math.max(0, (form.reserve_memory_bytes / totalRam) * 100),
                        )}%`,
                      }}
                      title={`Reserve floor: ${formatBytes(form.reserve_memory_bytes)}`}
                    />
                  </div>
                </div>
              </div>

              {/* GPU / VRAM Threshold */}
              <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="label text-[13px] font-semibold text-slate-800">
                      GPU / VRAM Reserve
                    </span>
                    <span className="ml-2 font-mono text-sm font-semibold text-blue-600">
                      {formatBytes(form.reserve_vram_bytes)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-500">
                      Free VRAM: {currentVramAvailable !== null ? formatBytes(currentVramAvailable) : '—'}
                    </span>
                    <Badge tone={!liveGpu ? 'slate' : vramConstrained ? 'amber' : 'green'}>
                      {!liveGpu
                        ? 'No GPU'
                        : vramConstrained
                          ? 'Constrained (would offload)'
                          : 'Nominal (local ok)'}
                    </Badge>
                  </div>
                </div>

                <p className="mt-1 text-[11px] text-slate-500">
                  VRAM buffer reserved on local GPU(s). Tasks requesting more VRAM than available
                  headroom (Available VRAM minus VRAM Reserve) automatically offload to GPU nodes.
                </p>

                <div className="mt-3 flex items-center gap-4">
                  <input
                    type="range"
                    min="0"
                    max={String(maxVramGiB * 1024 * 1024 * 1024)}
                    step="134217728" // 128 MiB
                    value={form.reserve_vram_bytes}
                    onChange={(e) => update('reserve_vram_bytes', Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-blue-600"
                  />
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      step="0.25"
                      min="0"
                      max={maxVramGiB}
                      value={(form.reserve_vram_bytes / (1024 * 1024 * 1024)).toFixed(2)}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value)
                        if (!isNaN(val) && val >= 0) {
                          update('reserve_vram_bytes', Math.round(val * 1024 * 1024 * 1024))
                        }
                      }}
                      className="input w-20 px-2 py-1 text-center font-mono text-xs"
                    />
                    <span className="text-xs text-slate-500">GiB</span>
                  </div>
                </div>

                {/* Live VRAM indicator bar */}
                {liveGpu ? (
                  <div className="mt-3">
                    <div className="flex justify-between text-[10.5px] text-slate-500">
                      <span>
                        Free VRAM: {formatBytes(currentVramAvailable)} / {formatBytes(totalVram)} ({liveGpu.model})
                      </span>
                      <span>Reserve threshold: {formatBytes(form.reserve_vram_bytes)}</span>
                    </div>
                    <div className="relative mt-1 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                      <div
                        className={`h-full transition-all duration-300 ${
                          vramConstrained ? 'bg-amber-500' : 'bg-emerald-500'
                        }`}
                        style={{
                          width: `${Math.min(
                            100,
                            Math.max(0, ((currentVramAvailable ?? 0) / totalVram) * 100),
                          )}%`,
                        }}
                      />
                      <div
                        className="absolute top-0 bottom-0 w-0.5 bg-slate-900 shadow-sm"
                        style={{
                          left: `${Math.min(
                            100,
                            Math.max(0, (form.reserve_vram_bytes / totalVram) * 100),
                          )}%`,
                        }}
                        title={`VRAM reserve floor: ${formatBytes(form.reserve_vram_bytes)}`}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 text-[10.5px] text-slate-400">
                    No discrete GPU reported by mesh-agent. VRAM threshold is preserved for attached accelerator configurations.
                  </div>
                )}
              </div>
            </div>
          </Card>

          {/* Connection and Platform Settings */}
          <div className="grid gap-5 lg:grid-cols-[1.05fr_1fr]">
            <Card>
              <CardHead
                title="Connection"
                detail="Read from settings.json on this machine"
                action={
                  <button
                    type="button"
                    onClick={() => settings.refetch()}
                    className="btn-secondary text-[11px]"
                  >
                    <Icon name="refresh" className="h-3 w-3" />
                    Re-read
                  </button>
                }
              />
              <div className="space-y-4 px-5 py-4">
                <label className="block">
                  <span className="label">Coordinator URL</span>
                  <input
                    value={form.coordinator_url}
                    onChange={(event) => update('coordinator_url', event.target.value)}
                    placeholder="http://127.0.0.1:8080"
                    spellCheck={false}
                    className="input mt-1.5 font-mono text-[12px]"
                  />
                  <span className="mt-1 block text-[10.5px] text-slate-500">
                    A bare host is accepted and gets an http:// prefix when saved.
                  </span>
                </label>

                <label className="block">
                  <span className="label">Agent control port</span>
                  <input
                    value={form.agent_port}
                    onChange={(event) => update('agent_port', event.target.value)}
                    inputMode="numeric"
                    className="input mt-1.5 w-[160px] font-mono text-[12px]"
                  />
                  <span className="mt-1 block text-[10.5px] text-slate-500">
                    Loopback port mesh-agent listens on; /v1/status must answer on 127.0.0.1.
                  </span>
                </label>

                <label className="block">
                  <span className="label">Agent data directory</span>
                  <input
                    value={form.data_dir}
                    onChange={(event) => update('data_dir', event.target.value)}
                    placeholder="leave empty for the MESH_AGENT_DATA_DIR or ~/.mesh default"
                    spellCheck={false}
                    className="input mt-1.5 font-mono text-[12px]"
                  />
                  <span className="mt-1 block text-[10.5px] text-slate-500">
                    identity.json is read from here to authenticate loopback calls.
                  </span>
                </label>

                <label className="block">
                  <span className="label">Default conflict policy</span>
                  <select
                    value={form.conflict_policy}
                    onChange={(event) => update('conflict_policy', event.target.value)}
                    className="input mt-1.5"
                  >
                    {CONFLICT_POLICIES.map((policy) => (
                      <option key={policy} value={policy}>
                        {policy}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block text-[10.5px] text-slate-500">
                    Recorded for the agent's file handling; the shell does not act on it itself.
                  </span>
                </label>

                <label className="block">
                  <span className="label">Notification channel</span>
                  <input
                    value={form.notification_channel}
                    onChange={(event) => update('notification_channel', event.target.value)}
                    placeholder="e.g. desktop"
                    spellCheck={false}
                    className="input mt-1.5"
                  />
                  <span className="mt-1 block text-[10.5px] text-slate-500">
                    Stored verbatim preference label.
                  </span>
                </label>

                <button type="submit" disabled={busy} className="btn-primary w-full text-xs">
                  <Icon name="check" className="h-3.5 w-3.5" />
                  {busy ? 'Saving...' : 'Save settings & sync policy'}
                </button>
              </div>
            </Card>

            <Card>
              <CardHead
                title="Resolved on this device"
                detail="What the shell and agent actually read at runtime"
              />
              {!settings.data ? (
                <Empty
                  title="Nothing to show"
                  hint="These paths come from the desktop shell's own resolution, not from the browser."
                />
              ) : (
                <div className="px-5 py-3">
                  <KeyValue label="Settings file" value={settings.data.settings_path} mono />
                  <KeyValue label="Agent data directory" value={settings.data.resolved_data_dir} mono />
                  <KeyValue
                    label="Identity file"
                    value={
                      settings.data.identity_present ? (
                        settings.data.identity_path
                      ) : (
                        <span className="inline-flex items-center gap-2">
                          <Unavailable reason="mesh-agent has not written identity.json here yet" />
                        </span>
                      )
                    }
                    mono
                  />
                  <KeyValue
                    label="Identity node"
                    value={nodeId ? shortId(nodeId, 20) : <Unavailable reason="identity.json has no node_id yet" />}
                    mono
                  />
                  <KeyValue
                    label="Active CPU reserve"
                    value={`${settings.data.reserve_cpu_percent ?? 25.0}%`}
                  />
                  <KeyValue
                    label="Active RAM reserve floor"
                    value={formatBytes(settings.data.reserve_memory_bytes ?? 2 * 1024 * 1024 * 1024)}
                  />
                  <KeyValue
                    label="Active VRAM reserve"
                    value={formatBytes(settings.data.reserve_vram_bytes ?? 512 * 1024 * 1024)}
                  />
                  <KeyValue
                    label="Coordinator session token"
                    value={
                      settings.data.session_token_present ? (
                        <Badge tone="green">present</Badge>
                      ) : (
                        <Badge tone="amber">absent</Badge>
                      )
                    }
                  />
                  <KeyValue
                    label="Token source"
                    value={settings.data.session_token_source || 'none'}
                  />
                  <KeyValue
                    label="Agent port in use"
                    value={`127.0.0.1:${settings.data.agent_port}`}
                    mono
                  />
                  <KeyValue
                    label="Work mode"
                    value="dashboard and harness only - this shell never executes tasks"
                  />
                </div>
              )}
              <div className="border-t border-slate-100 px-5 py-3 text-[11px] leading-relaxed text-slate-500">
                Threshold changes are persisted to settings.json and immediately synchronized to
                the active mesh-agent process via PUT /v1/policy.
              </div>
            </Card>
          </div>
        </form>
      )}
    </div>
  )
}
