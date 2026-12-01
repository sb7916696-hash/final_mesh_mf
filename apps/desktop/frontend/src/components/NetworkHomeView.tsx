import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  api,
  shortId,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import { Badge, Card, CardHead, ErrorNote, Icon } from './ui'

export default function NetworkHomeView({
  nodeId,
}: {
  nodeId: string | null
}) {
  const navigate = useNavigate()

  const statusFetcher = useCallback(() => api.agentStatus(), [])
  const clusterFetcher = useCallback(() => api.coordinatorCluster(), [])
  const sessionFetcher = useCallback(() => api.networkSession(), [])

  const agent = useApi(statusFetcher, 3000)
  const cluster = useApi(clusterFetcher, 4000)
  const session = useApi(sessionFetcher, 4000)

  // Tab: 'create' | 'join'
  const [activeTab, setActiveTab] = useState<'create' | 'join'>('create')

  // Create Room state
  const [roomName, setRoomName] = useState('Mesh-Cluster')
  const [networkMode, setNetworkMode] = useState<'SINGLE' | 'MULTIPLE'>('MULTIPLE')
  const [creating, setCreating] = useState(false)
  const [createSuccess, setCreateSuccess] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)

  // Join Room state
  const [coordinatorIp, setCoordinatorIp] = useState('127.0.0.1:8080')
  const [joinCode, setJoinCode] = useState('')
  const [displayName, setDisplayName] = useState('My-Laptop')
  const [joining, setJoining] = useState(false)
  const [joinSuccess, setJoinSuccess] = useState<string | null>(null)
  const [joinError, setJoinError] = useState<string | null>(null)

  const isConnected = !!(cluster.data?.cluster_id && cluster.data?.status === 'running')
  const nodeCount = cluster.data?.node_count ?? (agent.data?.registered ? 1 : 0)

  async function handleCreateRoom(e: React.FormEvent) {
    e.preventDefault()
    if (!roomName.trim()) return
    setCreating(true)
    setCreateError(null)
    setCreateSuccess(null)
    try {
      const res = await api.createNetwork(roomName.trim(), networkMode)
      const name = res.cluster?.room_name || roomName.trim()
      const cid = res.cluster?.cluster_id || 'active'
      setCreateSuccess(`Room "${name}" created successfully! Cluster ID: ${cid}`)
      session.refetch()
      cluster.refetch()
    } catch (err: any) {
      setCreateError(err.message || 'Failed to create network room')
    } finally {
      setCreating(false)
    }
  }

  async function handleJoinRoom(e: React.FormEvent) {
    e.preventDefault()
    if (!joinCode.trim()) {
      setJoinError('Please enter a valid pairing code')
      return
    }
    setJoining(true)
    setJoinError(null)
    setJoinSuccess(null)
    try {
      const normalizedHost = coordinatorIp.trim().startsWith('http')
        ? coordinatorIp.trim()
        : `http://${coordinatorIp.trim()}`
      
      const currentSettings = await api.settings()
      if (currentSettings.coordinator_url !== normalizedHost) {
        await api.saveSettings({
          ...currentSettings,
          coordinator_url: normalizedHost,
        })
      }

      const res = await api.joinNetwork(joinCode.trim().toUpperCase(), displayName.trim() || 'WorkerNode')
      setJoinSuccess(`Joined network successfully! Registered as ${res.node_id}`)
      session.refetch()
      cluster.refetch()
      agent.refetch()
    } catch (err: any) {
      setJoinError(err.message || 'Failed to join network. Check IP and pairing code.')
    } finally {
      setJoining(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Hero Welcome Card */}
      <div className="relative overflow-hidden rounded-2xl border border-slate-200/80 bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 p-8 text-white shadow-xl">
        <div className="relative z-10 max-w-2xl">
          <div className="flex items-center gap-2.5">
            <span className="flex h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse" />
            <span className="text-xs font-semibold tracking-wider uppercase text-indigo-300">
              Mesh-Compute Distributed Control Plane
            </span>
          </div>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-white sm:text-4xl">
            Connect Your Devices
          </h1>
          <p className="mt-2 text-sm text-slate-300 leading-relaxed">
            Link your laptops and PCs into a private computing mesh. Workloads like AAA games, 3D viewport rendering, and heavy local LLMs automatically run on the device with the best GPU and RAM.
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <button
              onClick={() => navigate('/overview')}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white shadow-md transition hover:bg-indigo-400 active:scale-95"
            >
              <Icon name="dashboard" className="h-4 w-4" />
              Go to Overview Dashboard
            </button>
            <div className="flex items-center gap-2 rounded-xl bg-slate-800/80 px-4 py-2 text-xs font-medium text-slate-300 border border-slate-700/50">
              <span className="text-slate-400">Cluster Status:</span>
              <span className={isConnected ? 'text-emerald-400 font-semibold' : 'text-amber-300 font-semibold'}>
                {isConnected ? `Online (${nodeCount} devices)` : 'Standalone / Not Paired'}
              </span>
            </div>
          </div>
        </div>

        {/* Ambient subtle glow background decor */}
        <div className="absolute -right-20 -top-20 h-72 w-72 rounded-full bg-indigo-500/20 blur-3xl pointer-events-none" />
        <div className="absolute right-32 -bottom-20 h-64 w-64 rounded-full bg-emerald-500/10 blur-3xl pointer-events-none" />
      </div>

      {/* Network Setup Section */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Main Network Onboarding Card */}
        <div className="lg:col-span-8">
          <Card>
            <div className="border-b border-slate-100 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">Network Room & Pairing</h2>
                  <p className="text-xs text-slate-500">Create a new mesh room or join an existing network on your local WiFi/LAN</p>
                </div>
                {/* Mode Selector Tabs */}
                <div className="flex rounded-lg bg-slate-100 p-1">
                  <button
                    type="button"
                    onClick={() => setActiveTab('create')}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition ${
                      activeTab === 'create'
                        ? 'bg-white text-indigo-600 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Create Network Room
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('join')}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition ${
                      activeTab === 'join'
                        ? 'bg-white text-indigo-600 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Join Existing Room
                  </button>
                </div>
              </div>
            </div>

            <div className="p-6">
              {activeTab === 'create' ? (
                <form onSubmit={handleCreateRoom} className="space-y-4">
                  {createError && <ErrorNote message={createError} />}
                  {createSuccess && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3.5 text-xs font-medium text-emerald-800">
                      {createSuccess}
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Room Name
                    </label>
                    <input
                      type="text"
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      placeholder="e.g. My-Compute-Room"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                      required
                    />
                    <span className="mt-1 block text-[11px] text-slate-500">
                      The cluster room name displayed across all connected worker laptops.
                    </span>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Network Mode
                    </label>
                    <div className="mt-2 grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setNetworkMode('SINGLE')}
                        className={`rounded-xl border p-3 text-left transition ${
                          networkMode === 'SINGLE'
                            ? 'border-indigo-500 bg-indigo-50/50 ring-2 ring-indigo-200'
                            : 'border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div className="text-xs font-semibold text-slate-900">Single Peer</div>
                        <div className="mt-0.5 text-[11px] text-slate-500">1:1 dedicated host-to-worker connection</div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setNetworkMode('MULTIPLE')}
                        className={`rounded-xl border p-3 text-left transition ${
                          networkMode === 'MULTIPLE'
                            ? 'border-indigo-500 bg-indigo-50/50 ring-2 ring-indigo-200'
                            : 'border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div className="text-xs font-semibold text-slate-900">Multiple Swarm</div>
                        <div className="mt-0.5 text-[11px] text-slate-500">Distributed mesh with multiple devices</div>
                      </button>
                    </div>
                  </div>

                  <div className="pt-2">
                    <button
                      type="submit"
                      disabled={creating}
                      className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 active:scale-98 disabled:opacity-50"
                    >
                      {creating ? 'Creating Room...' : 'Create Room & Start Coordinator'}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleJoinRoom} className="space-y-4">
                  {joinError && <ErrorNote message={joinError} />}
                  {joinSuccess && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3.5 text-xs font-medium text-emerald-800">
                      {joinSuccess}
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Coordinator IP / Address
                    </label>
                    <input
                      type="text"
                      value={coordinatorIp}
                      onChange={(e) => setCoordinatorIp(e.target.value)}
                      placeholder="e.g. 192.168.1.100:8080"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 font-mono text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                      required
                    />
                    <span className="mt-1 block text-[11px] text-slate-500">
                      The IP address and port of the primary laptop hosting the mesh room.
                    </span>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Pairing Code
                    </label>
                    <input
                      type="text"
                      value={joinCode}
                      onChange={(e) => setJoinCode(e.target.value)}
                      placeholder="e.g. A1B2-C3D4"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 font-mono text-sm uppercase tracking-wider focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                      required
                    />
                    <span className="mt-1 block text-[11px] text-slate-500">
                      The active 8-character pairing code shown on the host laptop.
                    </span>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Device Display Name
                    </label>
                    <input
                      type="text"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="e.g. Gaming-Laptop"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                    />
                  </div>

                  <div className="pt-2">
                    <button
                      type="submit"
                      disabled={joining}
                      className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 active:scale-98 disabled:opacity-50"
                    >
                      {joining ? 'Connecting to Mesh...' : 'Join Network Room'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </Card>
        </div>

        {/* Network Status Sidebar Card */}
        <div className="space-y-6 lg:col-span-4">
          <Card>
            <CardHead title="This Device" detail="Local Agent Status" />
            <div className="p-4 space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Agent API:</span>
                <span className="font-mono font-medium text-slate-800">127.0.0.1:9797</span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Node ID:</span>
                <span className="font-mono text-slate-800">
                  {nodeId ? shortId(nodeId) : 'Resolving...'}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Auto-Offload:</span>
                <Badge tone="green">Active</Badge>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Active Room:</span>
                <span className="font-medium text-indigo-600">
                  {session.data?.cluster?.room_name || cluster.data?.room_name || 'None'}
                </span>
              </div>
            </div>
          </Card>

          <Card>
            <CardHead title="How Auto-Offload Works" detail="Zero Manual Effort" />
            <div className="p-4 space-y-2.5 text-xs text-slate-600 leading-relaxed">
              <p>
                1. <strong>Play or render as usual:</strong> Launch your game, simulation, or Blender render locally.
              </p>
              <p>
                2. <strong>Autonomous Detection:</strong> If local RAM or GPU capacity is exceeded, Mesh-Compute intercepts and offloads the task to your connected laptop.
              </p>
              <p>
                3. <strong>Interactive Streaming:</strong> Low-latency video (QuickSync/NVENC) and input are forwarded automatically.
              </p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}
