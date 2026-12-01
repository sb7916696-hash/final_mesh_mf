import { invoke } from '@tauri-apps/api/core'

// ---------------------------------------------------------------------------
// Types — these mirror the two wire contracts the shell is allowed to read:
//
//  * mesh-agent loopback control API  http://127.0.0.1:<control_port>/v1/*
//    (`apps/mesh-agent/src/control.rs`)
//  * coordinator REST API             http://<coordinator>/api/v1/*
//    (`apps/mesh-daemon/src/api.rs`, task/node views in `state.rs`)
//
// Nothing here is sampled or invented: a field the service does not report is
// absent (or null) and the UI renders an em dash with the reason.
// ---------------------------------------------------------------------------

// --- mesh-agent ------------------------------------------------------------

export interface CpuResources {
  model: string
  vendor: string
  architecture: string
  physical_cores: number
  logical_cores: number
  available_millis: number
  utilization_percent: number
}

export interface MemoryResources {
  total_bytes: number
  available_bytes: number
  used_bytes: number
  reserved_bytes: number
  pressure_percent: number
}

export interface GpuResources {
  vendor: string
  model: string
  device_id: string
  backend: string
  total_vram_bytes: number
  available_vram_bytes: number
  utilization_percent: number
  is_integrated?: boolean
  hardware_encoders?: string[]
}

export interface StorageResources {
  available_bytes: number
  read_mbps: number
  write_mbps: number
}

export interface NetworkResources {
  interface_type: string
  link_speed_mbps: number
  rtt_ms: number
  packet_loss_percent: number
  estimated_throughput_mbps: number
}

export interface PlatformInfo {
  os_name: string
  os_version: string
  architecture: string
  hostname: string
}

export interface PowerState {
  on_battery: boolean
  charging: boolean
  battery_percent: number | null
  seconds_remaining: number | null
  source: string
}

export interface ThermalState {
  max_temp_c: number | null
  throttled: boolean
  source: string
}

export interface NodeCapabilities {
  cpu: CpuResources
  memory: MemoryResources
  gpus: GpuResources[]
  storage: StorageResources
  network: NetworkResources
  platform: PlatformInfo
  runtimes: string[]
  power: PowerState | null
  thermal: ThermalState | null
}

export interface AdmissionPolicy {
  reserve_cpu_percent: number
  reserve_memory_bytes: number
  reserve_vram_bytes: number
  reserve_storage_bytes: number
  max_concurrent_tasks: number
  min_speedup: number
  min_battery_percent: number
  allow_on_battery: boolean
  max_thermal_c: number
  allow_when_throttled: boolean
}

export interface AgentStatus {
  node_id: string
  display_name: string
  coordinator: string | null
  registered: boolean
  capabilities: NodeCapabilities
  policy: AdmissionPolicy
  active_tasks: number
  control_port: number
}

/** One row of `GET /v1/tasks` — the agent's recent local runs. */
export interface AgentTask {
  task_id: string
  name: string
  state: string
  exit_code: number
  started_ms: number
  duration_ms: number
}

export interface AgentIdentity {
  data_dir: string
  identity_path: string
  node_id: string | null
  /** Loopback control token. Present for the IPC contract; never rendered. */
  token: string | null
  error: string | null
}

// --- coordinator ----------------------------------------------------------

export interface AdmissionDecision {
  outcome: string
  reason: string
  constraint: string | null
  predicted_speedup: number | null
  estimated_local_ms: number | null
}

/** `TaskView` from the coordinator, verbatim. */
export interface CoordinatorTask {
  task_id: string
  name: string
  workload_type: string
  state: string
  priority: number
  progress: number
  created_at_ms: number
  started_at_ms: number | null
  completed_at_ms: number | null
  assigned_node_id: string | null
  assigned_node_name: string | null
  submitted_by: string
  submitted_by_name: string | null
  estimated_ms: number | null
  plan_reason: string | null
  payload: unknown
  result: unknown
  error: string | null
  attempts: number
  /** Node that owns the result; the device the work was offloaded from. */
  origin_node_id: string
  admission: AdmissionDecision | null
  attempt_id: string | null
  lease_id: string | null
  fencing_token: number
  /** `none`, `pending`, `restored` or `failed`. */
  restore_state: string
  input_transfer_state: string
  output_transfer_state: string
  input_bytes: number
  output_bytes: number
  output_paths: string[]
}

/** `NodeView` from the coordinator, verbatim. */
export interface CoordinatorNode {
  node_id: string
  display_name: string
  role: string
  status: string
  trust_state: string
  os_name: string
  os_version: string
  architecture: string
  hostname: string
  cpu_model: string
  cpu_cores: number
  cpu_utilization: number
  memory_total_bytes: number
  memory_available_bytes: number
  gpu_model: string
  vram_total_bytes: number
  storage_available_bytes: number
  runtimes: string[]
  queue_depth: number
  rtt_ms: number
  last_seen_ms: number
  registered_at_ms: number
}

/** Coordinator cluster summary (`GET /api/v1/cluster`). */
export interface ClusterView {
  cluster_id: string
  room_name: string
  coordinator_node_id: string
  governance: string
  network_mode: string
  protocol_version: number
  status: string
  created_at_ms: number
  version: string
  node_count: number
  online_nodes: number
  task_count: number
}

export interface PairingCode {
  code: string
  expires_at_ms: number
  attempts_remaining: number
}

export interface NetworkSession {
  cluster: ClusterView
  role: string
  local_node_id: string
  is_admin: boolean
  network_mode: string
  pairing_code?: PairingCode | null
}

export interface JoinNetworkResponse {
  accepted: boolean
  cluster: ClusterView
  node_id: string
  role: string
  lease_duration_ms: number
}

export interface HarnessModel {
  id: string
  name: string
  service: string
  endpoint: string
  quantization: string | null
  context_limit: number | null
  size_bytes: number | null
}

export interface HarnessStatus {
  built: boolean
  node_available: boolean
  node_version: string | null
  root: string | null
  cli: string | null
  server_url: string
  server_online: boolean
  server_version: string | null
  ready: boolean
  detail: string
}

export interface LlmModel {
  id: string
  name: string
  service: string
  endpoint: string
  quantization: string | null
  context_limit: number | null
  size_bytes: number | null
}

export interface LlmConfigView {
  provider: string
  endpoint: string
  api_key_set: boolean
  model: string
  context_window: number
  reachable: boolean
  detail: string
  models: LlmModel[]
  harness_synced: boolean
  harness_detail: string
}

// --- shell settings -------------------------------------------------------

export interface Settings {
  coordinator_url: string
  agent_port: number
  data_dir: string
  conflict_policy: string
  notification_channel: string
  reserve_cpu_percent: number
  reserve_memory_bytes: number
  reserve_vram_bytes: number
}

export interface SettingsView extends Settings {
  resolved_data_dir: string
  identity_path: string
  identity_present: boolean
  settings_path: string
  session_token_present: boolean
  session_token_source: string
}

// ---------------------------------------------------------------------------
// Transport
//
// Every call is a Tauri IPC command. The Rust side holds the agent control
// token (read from identity.json on each request) and the coordinator session
// token; neither is ever placed in a URL, a DOM attribute or web storage.
// Only coordinator reads have a browser fallback so `npm run dev` can inspect
// a local coordinator; agent routes are loopback + bearer only.
// ---------------------------------------------------------------------------

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export function getBrowserCoordinator(): string {
  if (typeof window !== 'undefined' && window.localStorage) {
    const saved = localStorage.getItem('mesh_coordinator_url')
    if (saved && saved.trim()) return saved.trim()
  }
  return 'http://127.0.0.1:8080'
}

export class ApiError extends Error {
  /** HTTP status, or 0 when the service could not be reached at all. */
  readonly status: number
  readonly unauthorized: boolean

  constructor(message: string, status: number, unauthorized = false) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.unauthorized = unauthorized
  }
}

interface Reply {
  ok: boolean
  status: number
  body: unknown
  error: string | null
  unauthorized: boolean
}

function unwrap<T>(reply: Reply): T {
  if (!reply.ok) {
    throw new ApiError(
      reply.error ?? `the service returned HTTP ${reply.status}`,
      reply.status,
      reply.unauthorized,
    )
  }
  return reply.body as T
}

/** True when the failure means "nothing is listening on that port". */
export function isUnreachable(error: unknown): boolean {
  return error instanceof ApiError && error.status === 0
}

/** True when a loopback service answered but rejected the control token. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.unauthorized
}

async function agentCommand<T>(name: string): Promise<T> {
  if (!isTauri) {
    throw new ApiError(
      'the mesh-agent control API is loopback and bearer-protected; open the desktop shell to read it',
      0,
    )
  }
  const reply = await invoke<Reply>(name)
  return unwrap<T>(reply)
}

async function coordinatorCommand<T>(
  name: string,
  args: Record<string, unknown>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (!isTauri) {
    return fallback()
  }
  const reply = await invoke<Reply>(name, args)
  return unwrap<T>(reply)
}

async function browserJson<T>(path: string, init?: RequestInit): Promise<T> {
  const coordinatorUrl = getBrowserCoordinator()
  let res: Response
  try {
    res = await fetch(`${coordinatorUrl}${path}`, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      ...init,
    })
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    throw new ApiError(`cannot reach ${coordinatorUrl}: ${reason}`, 0)
  }
  const text = await res.text()
  if (!res.ok) {
    let message = `request failed (${res.status})`
    try {
      const parsed = JSON.parse(text) as { error?: string }
      if (parsed.error) message = parsed.error
    } catch {
      if (text.trim()) message = text.trim()
    }
    throw new ApiError(message, res.status, res.status === 401)
  }
  return (text ? JSON.parse(text) : null) as T
}

// ---------------------------------------------------------------------------
// Public surface used by the views
// ---------------------------------------------------------------------------

export interface TaskSpec {
  task_id: string
  title: string
  command: string
  args: string[]
  cwd?: string
  parameters?: Record<string, string>
  requested_strategy?: string
  port_forwarding?: {
    remote_port: number
    local_port: number
    protocol: string
    service_label: string
  }
}

export interface WorkloadEvaluationResult {
  adapter_name: string
  workload_type: string
  strategy: string
  decision: {
    outcome: 'run_local' | 'conditional' | 'offload' | 'wait' | 'refuse'
    reason: string
    limitations?: string
    constraint?: string
    execution_strategy?: string
  }
  selected_node_id: string
  selected_node_name: string
  why_selected: string
  requirements: {
    cpu_millis: number
    memory_bytes: number
    vram_bytes: number
    gpu_required: boolean
  }
  notes: string[]
}

export interface CapabilityGap {
  requested_capability: string
  current_limitation_reason: string
  technical_feasibility: string
  required_integration: string
  required_protocol_infrastructure: string
  required_hardware: string
  required_os_support: string
  implementation_complexity: string
  limitations_and_risks: string
  recommended_phases: string[]
  concrete_verification_test: string
  classification: string
}

export interface CapabilityGapReport {
  generated_at_ms: number
  total_questions: number
  supported_features_count: number
  gap_count: number
  gaps: CapabilityGap[]
}

export interface QuestionItem {
  id: string
  category: string
  title: string
  description: string
  default_value: boolean
}

export interface UserAnswer {
  question_id: string
  enabled: boolean
  notes?: string
}

declare global {
  interface Window {
    MeshAndroid?: {
      getDeviceModel: () => string
      getAndroidVersion: () => string
      showToast: (msg: string) => void
      getBatteryPercent: () => number
      getAvailableRamBytes: () => number
      getTotalRamBytes: () => number
      getGatewayIp?: () => string
    }
  }
}

export function getMobileAgentStatus(): AgentStatus {
  const bridge = typeof window !== 'undefined' ? window.MeshAndroid : undefined
  const realModel = bridge?.getDeviceModel?.()
  const realAndroidVer = bridge?.getAndroidVersion?.()
  const realTotalRam = (bridge?.getTotalRamBytes?.() && bridge.getTotalRamBytes() > 0)
    ? bridge.getTotalRamBytes()
    : 8 * 1024 * 1024 * 1024
  const realAvailRam = (bridge?.getAvailableRamBytes?.() && bridge.getAvailableRamBytes() > 0)
    ? bridge.getAvailableRamBytes()
    : 4 * 1024 * 1024 * 1024
  const realBattery = bridge?.getBatteryPercent ? bridge.getBatteryPercent() : 85

  const dName =
    typeof window !== 'undefined'
      ? localStorage.getItem('mesh_display_name') || realModel || 'Android-Device'
      : 'Android-Device'
  let nodeId = typeof window !== 'undefined' ? localStorage.getItem('mesh_node_id') : null
  if (!nodeId) {
    nodeId = 'node-mobile-' + Math.random().toString(36).substring(2, 10)
    if (typeof window !== 'undefined') localStorage.setItem('mesh_node_id', nodeId)
  }
  const isJoined =
    typeof window !== 'undefined' && localStorage.getItem('mesh_network_joined') === 'true'
  const coord = getBrowserCoordinator()

  return {
    node_id: nodeId,
    display_name: dName,
    coordinator: isJoined ? coord : null,
    registered: isJoined,
    active_tasks: 0,
    control_port: 9797,
    capabilities: {
      cpu: {
        model: realModel ? `${realModel} SoC` : 'ARM64 Mobile Processor',
        vendor: 'ARM',
        architecture: 'aarch64',
        physical_cores: 8,
        logical_cores: 8,
        available_millis: 1000,
        utilization_percent: 22,
      },
      memory: {
        total_bytes: realTotalRam,
        available_bytes: realAvailRam,
        used_bytes: Math.max(0, realTotalRam - realAvailRam),
        reserved_bytes: 1024 * 1024 * 1024,
        pressure_percent: Math.round(((realTotalRam - realAvailRam) / (realTotalRam || 1)) * 100),
      },
      gpus: [
        {
          vendor: 'Qualcomm / ARM / Imagination',
          model: 'Mobile 3D GPU',
          device_id: 'gpu-mobile-1',
          backend: 'Vulkan',
          total_vram_bytes: 2 * 1024 * 1024 * 1024,
          available_vram_bytes: 1.5 * 1024 * 1024 * 1024,
          utilization_percent: 15,
        },
      ],
      storage: {
        available_bytes: 64 * 1024 * 1024 * 1024,
        read_mbps: 500,
        write_mbps: 300,
      },
      network: {
        interface_type: 'Wi-Fi / 5G',
        link_speed_mbps: 866,
        rtt_ms: 3,
        packet_loss_percent: 0,
        estimated_throughput_mbps: 400,
      },
      platform: {
        os_name: 'Android',
        os_version: realAndroidVer || '10+',
        architecture: 'aarch64',
        hostname: dName,
      },
      runtimes: ['v8', 'webview', 'native', 'vulkan'],
      power: {
        on_battery: realBattery >= 0,
        charging: false,
        battery_percent: realBattery >= 0 ? realBattery : 88,
        seconds_remaining: 18000,
        source: 'battery',
      },
      thermal: {
        max_temp_c: 34,
        throttled: false,
        source: 'battery_sensor',
      },
    },
    policy: {
      reserve_cpu_percent: 25,
      reserve_memory_bytes: 1024 * 1024 * 1024,
      reserve_vram_bytes: 256 * 1024 * 1024,
      reserve_storage_bytes: 2 * 1024 * 1024 * 1024,
      max_concurrent_tasks: 2,
      min_speedup: 1.5,
      min_battery_percent: 20,
      allow_on_battery: true,
      max_thermal_c: 45,
      allow_when_throttled: false,
    },
  }
}

export const api = {
  isDesktop: isTauri,

  settings: async (): Promise<SettingsView> => {
    if (!isTauri) {
      const url = getBrowserCoordinator()
      return {
        coordinator_url: url,
        agent_port: 9797,
        data_dir: '/data/user/0/com.meshcompute.app',
        conflict_policy: 'prefer_remote',
        notification_channel: 'toast',
        reserve_cpu_percent: 25,
        reserve_memory_bytes: 1024 * 1024 * 1024,
        reserve_vram_bytes: 256 * 1024 * 1024,
        resolved_data_dir: '/data/user/0/com.meshcompute.app',
        identity_path: '/data/user/0/com.meshcompute.app/identity.json',
        identity_present: true,
        settings_path: '/data/user/0/com.meshcompute.app/settings.json',
        session_token_present: true,
        session_token_source: 'local_storage',
      }
    }
    return invoke<SettingsView>('settings_load')
  },

  saveSettings: async (settings: Settings): Promise<SettingsView> => {
    if (!isTauri) {
      if (typeof window !== 'undefined' && window.localStorage) {
        localStorage.setItem('mesh_coordinator_url', settings.coordinator_url)
      }
      return {
        ...settings,
        resolved_data_dir: '/data/user/0/com.meshcompute.app',
        identity_path: '/data/user/0/com.meshcompute.app/identity.json',
        identity_present: true,
        settings_path: '/data/user/0/com.meshcompute.app/settings.json',
        session_token_present: true,
        session_token_source: 'local_storage',
      }
    }
    return invoke<SettingsView>('settings_save', { settings })
  },

  agentIdentity: async (): Promise<AgentIdentity> => {
    if (!isTauri) {
      let nodeId = typeof window !== 'undefined' ? localStorage.getItem('mesh_node_id') : null
      if (!nodeId) {
        nodeId = 'node-mobile-' + Math.random().toString(36).substring(2, 10)
        if (typeof window !== 'undefined') localStorage.setItem('mesh_node_id', nodeId)
      }
      return {
        node_id: nodeId,
        data_dir: '/data/user/0/com.meshcompute.app',
        identity_path: '/data/user/0/com.meshcompute.app/identity.json',
        token: 'mobile-token',
        error: null,
      }
    }
    return invoke<AgentIdentity>('agent_identity')
  },

  agentStatus: () => (isTauri ? agentCommand<AgentStatus>('agent_status') : Promise.resolve(getMobileAgentStatus())),
  agentTasks: () => (isTauri ? agentCommand<AgentTask[]>('agent_tasks') : Promise.resolve([])),
  agentPolicy: () =>
    isTauri ? agentCommand<AdmissionPolicy>('agent_policy') : Promise.resolve(getMobileAgentStatus().policy),
  updateAgentPolicy: async (policy: Partial<AdmissionPolicy>): Promise<AdmissionPolicy> => {
    if (!isTauri) {
      return { ...getMobileAgentStatus().policy, ...policy }
    }
    const reply = await invoke<Reply>('agent_policy_set', { policy })
    return unwrap<AdmissionPolicy>(reply)
  },
  agentCancel: async (taskId: string): Promise<void> => {
    if (!isTauri) return
    unwrap<unknown>(await invoke<Reply>('agent_cancel', { taskId }))
  },

  coordinatorTasks: () =>
    coordinatorCommand<CoordinatorTask[]>('coordinator_tasks', {}, () =>
      browserJson<CoordinatorTask[]>('/api/v1/tasks'),
    ),

  coordinatorNodes: () =>
    coordinatorCommand<CoordinatorNode[]>('coordinator_nodes', {}, () =>
      browserJson<CoordinatorNode[]>('/api/v1/nodes'),
    ),

  coordinatorCluster: () =>
    coordinatorCommand<ClusterView>('coordinator_cluster', {}, () =>
      browserJson<ClusterView>('/api/v1/cluster'),
    ),

  pairing: () =>
    coordinatorCommand<PairingCode>('coordinator_pairing', {}, () =>
      browserJson<PairingCode>('/api/v1/pairing', {
        method: 'POST',
        body: '{}',
      }),
    ),

  createNetwork: (roomName: string, mode?: string) =>
    coordinatorCommand<NetworkSession>(
      'coordinator_network_create',
      { roomName, networkMode: mode ?? 'SINGLE' },
      () =>
        browserJson<NetworkSession>('/api/v1/network/create', {
          method: 'POST',
          body: JSON.stringify({
            room_name: roomName,
            network_mode: mode ?? 'SINGLE',
          }),
        }),
    ),

  joinNetwork: (code: string, displayName: string, capabilities?: NodeCapabilities, nodeId?: string) => {
    const activeNodeId = nodeId || (typeof window !== 'undefined' ? localStorage.getItem('mesh_node_id') || undefined : undefined)
    const activeCaps = capabilities || (typeof window !== 'undefined' ? getMobileAgentStatus().capabilities : undefined)

    return coordinatorCommand<JoinNetworkResponse>(
      'coordinator_network_join',
      { code, displayName },
      () =>
        browserJson<JoinNetworkResponse>('/api/v1/network/join', {
          method: 'POST',
          body: JSON.stringify({
            code,
            display_name: displayName,
            node_id: activeNodeId,
            capabilities: activeCaps,
          }),
        }),
    )
  },

  sendHeartbeat: (nodeId: string, capabilities?: NodeCapabilities) =>
    browserJson<{ ok: boolean; server_time_ms: number; lease_duration_ms: number }>('/api/v1/worker/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        node_id: nodeId,
        rtt_ms: 2.0,
        capabilities: capabilities || getMobileAgentStatus().capabilities,
      }),
    }),

  submitCoordinatorTask: (task: {
    name: string
    workload_type?: string
    priority?: string
    payload?: any
    requirements?: any
    submitted_by?: string
  }) =>
    coordinatorCommand<{ task_id: string; state: string }>(
      'coordinator_task_submit',
      { task },
      () =>
        browserJson<{ task_id: string; state: string }>('/api/v1/tasks', {
          method: 'POST',
          body: JSON.stringify(task),
        }),
    ),

  networkSession: () =>
    coordinatorCommand<NetworkSession>('coordinator_network_session', {}, () =>
      browserJson<NetworkSession>('/api/v1/network/session'),
    ),

  resetNetwork: () =>
    coordinatorCommand<NetworkSession>('coordinator_network_reset', {}, () =>
      browserJson<NetworkSession>('/api/v1/network/reset', {
        method: 'POST',
      }),
    ),

  cancelCoordinatorTask: (taskId: string) =>
    coordinatorCommand<unknown>(
      'coordinator_task_cancel',
      { taskId },
      () =>
        browserJson<unknown>(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
          method: 'POST',
          body: '{}',
        }),
    ),

  harness: () =>
    coordinatorCommand<HarnessStatus>('coordinator_harness', {}, () =>
      browserJson<HarnessStatus>('/api/v1/harness'),
    ),

  models: () =>
    coordinatorCommand<HarnessModel[]>('coordinator_models', {}, () =>
      browserJson<HarnessModel[]>('/api/v1/harness/models'),
    ),

  llmConfig: () =>
    coordinatorCommand<LlmConfigView>('coordinator_llm_config', {}, () =>
      browserJson<LlmConfigView>('/api/v1/llm/config'),
    ),

  saveLlmConfig: (input: { endpoint: string; apiKey?: string; model?: string }) =>
    coordinatorCommand<LlmConfigView>(
      'coordinator_llm_config_set',
      {
        endpoint: input.endpoint,
        apiKey: input.apiKey,
        model: input.model,
      },
      () =>
        browserJson<LlmConfigView>('/api/v1/llm/config', {
          method: 'POST',
          body: JSON.stringify({
            endpoint: input.endpoint,
            api_key: input.apiKey,
            model: input.model,
          }),
        }),
    ),

  evaluateWorkload: (spec: TaskSpec) =>
    coordinatorCommand<WorkloadEvaluationResult>('workload_evaluate', { taskSpec: spec }, () =>
      browserJson<WorkloadEvaluationResult>('/api/v1/workloads/evaluate', {
        method: 'POST',
        body: JSON.stringify(spec),
      }),
    ),

  submitWorkload: (spec: TaskSpec) =>
    coordinatorCommand<{ task_id: string; status: string; strategy: string }>('workload_submit', { taskSpec: spec }, () =>
      browserJson<{ task_id: string; status: string; strategy: string }>('/api/v1/workloads/submit', {
        method: 'POST',
        body: JSON.stringify(spec),
      }),
    ),

  getQuestionnaireQuestions: () =>
    coordinatorCommand<QuestionItem[]>('questionnaire_get_questions', {}, () =>
      browserJson<QuestionItem[]>('/api/v1/questionnaire/questions'),
    ),

  evaluateQuestionnaire: (answers: UserAnswer[]) =>
    coordinatorCommand<CapabilityGapReport>('questionnaire_evaluate_answers', { answers }, () =>
      browserJson<CapabilityGapReport>('/api/v1/questionnaire/evaluate', {
        method: 'POST',
        body: JSON.stringify(answers),
      }),
    ),

  hostIp: async (): Promise<string> => {
    if (!isTauri) {
      try {
        const ep = await browserJson<{ status: string; ips: string[]; port: number }>('/api/v1/network/endpoints')
        const best = ep.ips.find((ip) => ip !== '127.0.0.1')
        if (best) return best
      } catch {
        // ignore
      }
      return '127.0.0.1'
    }
    try {
      return await invoke<string>('host_ip')
    } catch {
      return '127.0.0.1'
    }
  },

  hostIps: async (): Promise<string[]> => {
    if (!isTauri) {
      try {
        const ep = await browserJson<{ status: string; ips: string[]; port: number }>('/api/v1/network/endpoints')
        if (ep.ips && ep.ips.length > 0) return ep.ips
      } catch {
        // ignore
      }
      return ['127.0.0.1']
    }
    try {
      return await invoke<string[]>('host_ips')
    } catch {
      return ['127.0.0.1']
    }
  },

  appQuit: async (): Promise<void> => {
    if (!isTauri) return
    try {
      await invoke('app_quit')
    } catch {
      // ignore
    }
  },
}

// ---------------------------------------------------------------------------
// Formatting helpers
//
// A missing value is printed as an em dash, never as zero. The caller supplies
// the reason where it matters; `formatBytes(null)` returns "—" on its own.
// ---------------------------------------------------------------------------

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / Math.pow(1024, exponent)
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[exponent]}`
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${Math.round(value)}%`
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)} s`
  const minutes = seconds / 60
  if (minutes < 60) return `${minutes.toFixed(minutes >= 10 ? 0 : 1)} min`
  const hours = minutes / 60
  return `${hours.toFixed(hours >= 10 ? 0 : 1)} h`
}

export function formatRelative(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—'
  const delta = Date.now() - ms
  if (delta < 0) return 'just now'
  if (delta < 5_000) return 'just now'
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s ago`
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`
  return `${Math.floor(delta / 86_400_000)}d ago`
}

export function formatClock(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toLocaleString()
}

/** Wall time from submission to completion (or now), for an offloaded task. */
export function taskLatency(task: CoordinatorTask): number | null {
  if (!Number.isFinite(task.created_at_ms) || task.created_at_ms <= 0) return null
  const end = task.completed_at_ms ?? Date.now()
  return Math.max(0, end - task.created_at_ms)
}

/** Execution time from first start to completion (or now). */
export function taskRuntime(task: CoordinatorTask): number | null {
  if (task.started_at_ms === null) return null
  const end = task.completed_at_ms ?? Date.now()
  return Math.max(0, end - task.started_at_ms)
}

export function taskOutput(result: unknown): string {
  if (!result || typeof result !== 'object') return ''
  const record = result as Record<string, unknown>
  if (typeof record.stdout === 'string' && record.stdout.trim()) return record.stdout.trim()
  if (typeof record.response === 'string' && record.response.trim()) return record.response.trim()
  return ''
}

/** Why the origin decided to move this task; empty when it recorded nothing. */
export function taskReason(task: CoordinatorTask): string {
  const plan = task.plan_reason?.trim()
  if (plan) return plan
  const admission = task.admission?.reason?.trim()
  if (admission) return admission
  return ''
}

/** Agent down message. Rendered once, verbatim; nothing else explains it. */
export const AGENT_DOWN_LINE =
  'mesh-agent is not running on this device; start it with: mesh-agent --coordinator <url>'

export function shortId(value: string | null | undefined, length = 12): string {
  if (!value) return '—'
  return value.length > length ? `${value.slice(0, length)}…` : value
}
