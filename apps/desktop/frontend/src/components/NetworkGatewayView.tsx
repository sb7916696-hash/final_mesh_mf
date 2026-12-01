import { useCallback, useState } from 'react'
import { api, getMobileAgentStatus, isUnreachable } from '../services/api'
import { useApi } from '../hooks/useApi'
import { ErrorNote, Logo } from './ui'

interface NetworkGatewayProps {
  onJoined: () => void
  nodeId: string | null
  notice?: string | null
  onClearNotice?: () => void
}

export default function NetworkGatewayView({
  onJoined,
  notice,
  onClearNotice,
}: NetworkGatewayProps) {
  const statusFetcher = useCallback(() => api.agentStatus(), [])
  const clusterFetcher = useCallback(() => api.coordinatorCluster(), [])

  const agent = useApi(statusFetcher, 3000)
  const cluster = useApi(clusterFetcher, 4000)

  const isMobileOrWeb = !api.isDesktop || /Android|iPhone|iPad/i.test(navigator.userAgent)

  // Tab: 'create' | 'join'
  const [activeTab, setActiveTab] = useState<'create' | 'join'>(() => (isMobileOrWeb ? 'join' : 'create'))

  // Create Room state
  const [roomName, setRoomName] = useState('Mesh-Cluster')
  const [networkMode, setNetworkMode] = useState<'SINGLE' | 'MULTIPLE'>('MULTIPLE')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  // Join Room state
  const [coordinatorIp, setCoordinatorIp] = useState(() => {
    const saved = localStorage.getItem('mesh_coordinator_url')?.replace(/^https?:\/\//, '')
    if (saved && (!isMobileOrWeb || (!saved.includes('127.0.0.1') && !saved.toLowerCase().includes('localhost')))) {
      return saved
    }
    return isMobileOrWeb ? '' : '127.0.0.1:8080'
  })
  const [joinCode, setJoinCode] = useState('')
  const [displayName, setDisplayName] = useState(() => {
    if (typeof window !== 'undefined' && window.MeshAndroid?.getDeviceModel) {
      try {
        const m = window.MeshAndroid.getDeviceModel()
        if (m && m.trim()) return m.trim()
      } catch {}
    }
    return isMobileOrWeb ? 'Android-Phone' : 'My-Laptop'
  })
  const [joining, setJoining] = useState(false)
  const [joinError, setJoinError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanNotice, setScanNotice] = useState<string | null>(null)

  const coordinatorDown = isUnreachable(cluster.error)
  const agentDown = isUnreachable(agent.error)

  const isLocalhostOnMobile =
    isMobileOrWeb && (coordinatorIp.includes('127.0.0.1') || coordinatorIp.toLowerCase().includes('localhost'))

  async function handleAutoDetect() {
    setScanning(true)
    setScanNotice('Scanning local network for Mesh Coordinator...')
    setJoinError(null)

    const candidates: string[] = []

    // 1. Android gateway if reported by bridge
    if (typeof window !== 'undefined' && window.MeshAndroid?.getGatewayIp) {
      try {
        const gw = window.MeshAndroid.getGatewayIp()
        if (gw && gw.trim()) candidates.push(`${gw.trim()}:8080`)
      } catch {}
    }

    // 2. High-probability host IPs on Android hotspot & USB tethering
    candidates.push('192.168.43.34:8080')
    candidates.push('192.168.1.101:8080')
    candidates.push('10.48.88.34:8080')

    for (let i = 1; i <= 35; i++) {
      candidates.push(`192.168.43.${i}:8080`)
      candidates.push(`192.168.42.${i}:8080`)
    }
    for (let i = 1; i <= 20; i++) {
      candidates.push(`192.168.1.${i}:8080`)
      candidates.push(`192.168.0.${i}:8080`)
    }

    let foundHost: string | null = null

    const batchSize = 8
    for (let i = 0; i < candidates.length && !foundHost; i += batchSize) {
      const slice = candidates.slice(i, i + batchSize)
      const promises = slice.map(async (host) => {
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 650)
          const res = await fetch(`http://${host}/health`, { signal: controller.signal })
          clearTimeout(timer)
          if (res.ok) {
            return host
          }
        } catch {
          // unreachable
        }
        return null
      })

      const results = await Promise.all(promises)
      foundHost = results.find((r) => r !== null) || null
    }

    if (foundHost) {
      setCoordinatorIp(foundHost)
      setScanNotice(`Found active Mesh Coordinator at ${foundHost}!`)
    } else {
      setScanNotice('Auto-detect finished. Please check your PC Overview screen and type the Host IP shown.')
    }
    setScanning(false)
  }

  async function handlePastePayload() {
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return
      try {
        const parsed = JSON.parse(text)
        if (parsed.host) {
          setCoordinatorIp(parsed.host.replace(/^https?:\/\//, ''))
        }
        if (parsed.code) {
          setJoinCode(parsed.code)
        }
        setScanNotice('Imported IP & Code from clipboard!')
        return
      } catch {}

      if (text.includes(':8080')) {
        const match = text.match(/(?:https?:\/\/)?([0-9a-zA-Z.:-]+:8080)/)
        if (match && match[1]) {
          setCoordinatorIp(match[1])
          setScanNotice(`Pasted Host IP: ${match[1]}`)
        }
        const codeMatch = text.match(/(?:code=|#)([0-9]{6})/i)
        if (codeMatch && codeMatch[1]) {
          setJoinCode(codeMatch[1])
        }
      }
    } catch {
      // ignore
    }
  }

  async function handleCreateRoom(e: React.FormEvent) {
    e.preventDefault()
    if (!roomName.trim()) return
    setCreating(true)
    setCreateError(null)

    try {
      await api.createNetwork(roomName.trim(), networkMode)
      localStorage.setItem('mesh_network_joined', 'true')
      localStorage.setItem('mesh_room_name', roomName.trim())
      onJoined()
    } catch (err: any) {
      setCreateError(err.message || 'Failed to create network room')
    } finally {
      setCreating(false)
    }
  }

  async function handleJoinRoom(e: React.FormEvent) {
    e.preventDefault()
    if (!joinCode.trim()) {
      setJoinError('Please enter a valid 6-digit pairing code')
      return
    }
    if (!coordinatorIp.trim()) {
      setJoinError('Please enter the Host Coordinator IP address')
      return
    }
    setJoining(true)
    setJoinError(null)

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

      const mobileStatus = getMobileAgentStatus()
      await api.joinNetwork(
        joinCode.trim().toUpperCase(),
        displayName.trim() || mobileStatus.display_name,
        mobileStatus.capabilities,
        mobileStatus.node_id,
      )

      localStorage.setItem('mesh_coordinator_url', normalizedHost)
      localStorage.setItem('mesh_network_joined', 'true')
      localStorage.setItem('mesh_room_name', displayName.trim())
      localStorage.setItem('mesh_display_name', displayName.trim())

      onJoined()
    } catch (err: any) {
      setJoinError(err.message || 'Failed to join network. Check IP and pairing code.')
    } finally {
      setJoining(false)
    }
  }

  return (
    <div className="relative h-full w-full flex flex-col items-center justify-center overflow-y-auto overscroll-none bg-[#f5f7fb] px-4 py-3 text-slate-900 select-none">
      {/* Subtle ambient light glow background */}
      <div className="fixed inset-0 bg-[#f5f7fb] pointer-events-none" />
      <div className="fixed inset-0 bg-[radial-gradient(ellipse_80%_60%_at_50%_-10%,rgba(37,99,235,0.07),transparent)] pointer-events-none" />
      <div className="fixed inset-0 bg-[radial-gradient(circle_at_bottom_left,rgba(56,189,248,0.05),transparent_50%)] pointer-events-none" />
      <div className="fixed -bottom-24 right-0 h-96 w-96 rounded-full bg-blue-100/50 blur-[100px] pointer-events-none" />

      <div className="relative z-10 flex w-full max-w-lg flex-col items-center my-auto py-1">
        {/* App Logo & Header */}
        <div className="flex flex-col items-center text-center mb-3">
          <div className="relative mb-2 flex items-center justify-center">
            <div className="absolute -inset-2 rounded-2xl bg-blue-500/15 blur-lg" />
            <Logo className="h-10 w-10 relative drop-shadow-[0_2px_8px_rgba(37,99,235,0.2)]" />
          </div>

          <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
            Mesh-Compute
          </h1>
          <p className="mt-0.5 text-[10px] font-mono uppercase tracking-widest text-slate-500">
            Decentralized Compute Fabric & Control Plane
          </p>
          <p className="mt-1 max-w-md text-xs text-slate-500 leading-normal">
            Create or join a private mesh network to link your devices. Heavy AAA games, 3D rendering, and local LLMs automatically offload to the device with the best GPU and RAM.
          </p>
        </div>

        {/* Central Gateway Box */}
        <div className="w-full rounded-2xl border border-slate-200/80 bg-white p-6 sm:p-7 shadow-xl text-slate-900">
          {/* Disconnection or room status notice */}
          {notice && (
            <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 shadow-xs">
              <div className="flex items-center gap-2">
                <svg className="h-4 w-4 shrink-0 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                <span>{notice}</span>
              </div>
              {onClearNotice && (
                <button
                  type="button"
                  onClick={onClearNotice}
                  className="text-amber-500 hover:text-amber-800 transition"
                  title="Dismiss"
                >
                  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              )}
            </div>
          )}

          {/* Tab Selector */}
          <div className="flex rounded-xl bg-slate-100 p-1 border border-slate-200">
            <button
              type="button"
              onClick={() => setActiveTab('create')}
              className={`flex-1 rounded-lg py-2 text-xs transition duration-150 ${
                activeTab === 'create'
                  ? 'bg-white text-blue-600 shadow-sm font-semibold'
                  : 'text-slate-500 hover:text-slate-800 font-medium'
              }`}
            >
              Create Network Room
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('join')}
              className={`flex-1 rounded-lg py-2 text-xs transition duration-150 ${
                activeTab === 'join'
                  ? 'bg-white text-blue-600 shadow-sm font-semibold'
                  : 'text-slate-500 hover:text-slate-800 font-medium'
              }`}
            >
              Join Existing Room
            </button>
          </div>

          {/* Form Content */}
          <div className="mt-4">
            {activeTab === 'create' ? (
              <form onSubmit={handleCreateRoom} className="space-y-4">
                {createError && <ErrorNote message={createError} />}

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Network Room Name
                  </label>
                  <input
                    type="text"
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    placeholder="e.g. Mesh-Cluster"
                    className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:bg-white focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    required
                  />
                  <span className="mt-1 block text-[10px] text-slate-500">
                    Name of the compute room visible to all connecting devices.
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Network Topology Mode
                  </label>
                  <div className="mt-1.5 grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setNetworkMode('SINGLE')}
                      className={`rounded-xl border p-3 text-left transition ${
                        networkMode === 'SINGLE'
                          ? 'border-blue-500 bg-blue-50/60 ring-1 ring-blue-500 text-blue-950'
                          : 'border border-slate-200 bg-slate-50/70 hover:border-slate-300 text-slate-900'
                      }`}
                    >
                      <div className="text-xs font-semibold">Single Peer</div>
                      <div className="mt-0.5 text-[10px] text-slate-500">1:1 dedicated host-to-worker connection</div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setNetworkMode('MULTIPLE')}
                      className={`rounded-xl border p-3 text-left transition ${
                        networkMode === 'MULTIPLE'
                          ? 'border-blue-500 bg-blue-50/60 ring-1 ring-blue-500 text-blue-950'
                          : 'border border-slate-200 bg-slate-50/70 hover:border-slate-300 text-slate-900'
                      }`}
                    >
                      <div className="text-xs font-semibold">Multiple Swarm</div>
                      <div className="mt-0.5 text-[10px] text-slate-500">Distributed mesh with multiple devices</div>
                    </button>
                  </div>
                </div>

                <div className="pt-1">
                  <button
                    type="submit"
                    disabled={creating}
                    className="w-full rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 text-sm shadow-md shadow-blue-500/20 transition hover:brightness-105 active:scale-98 disabled:opacity-50"
                  >
                    {creating ? 'Creating & Initializing Room...' : 'Create Network Room & Enter'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleJoinRoom} className="space-y-4">
                {joinError && <ErrorNote message={joinError} />}

                {/* Auto-detect / Paste helper notices */}
                {scanNotice && (
                  <div className="rounded-xl border border-blue-200 bg-blue-50/90 px-3.5 py-2.5 text-xs text-blue-900 shadow-xs flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-blue-600">⚡</span>
                      <span>{scanNotice}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setScanNotice(null)}
                      className="text-blue-500 hover:text-blue-800 text-xs font-bold"
                    >
                      ✕
                    </button>
                  </div>
                )}

                {/* Fast Host Linking Tools */}
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={scanning}
                    onClick={handleAutoDetect}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50/70 hover:bg-blue-100/90 text-blue-700 py-2 px-3 text-xs font-semibold shadow-2xs transition active:scale-98 disabled:opacity-50"
                  >
                    <span>{scanning ? '⏳' : '🔍'}</span>
                    <span>{scanning ? 'Scanning Network...' : 'Auto-Detect PC Host'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handlePastePayload}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 py-2 px-3 text-xs font-semibold shadow-2xs transition active:scale-98"
                    title="Paste IP and Join Code from clipboard"
                  >
                    <span>📋</span>
                    <span>Paste IP/Code</span>
                  </button>
                </div>

                {isLocalhostOnMobile && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/90 p-3 text-xs text-amber-900 shadow-xs">
                    <p className="font-semibold flex items-center gap-1.5">
                      <span>💡</span>
                      <span>Notice for Mobile Devices:</span>
                    </p>
                    <p className="mt-1 leading-relaxed text-amber-800">
                      <strong>127.0.0.1</strong> refers to this phone itself. To connect to your computer, enter your Host PC's IP address (for example: <code className="bg-amber-100 px-1 py-0.5 rounded font-mono">192.168.43.34:8080</code> or your PC's IP shown on its Overview screen).
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Host Coordinator IP / Address
                  </label>
                  <input
                    type="text"
                    value={coordinatorIp}
                    onChange={(e) => setCoordinatorIp(e.target.value)}
                    placeholder={isMobileOrWeb ? 'e.g. 192.168.43.34:8080 (from PC Overview)' : '127.0.0.1:8080'}
                    className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-sm text-slate-900 placeholder-slate-400 focus:bg-white focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    required
                  />
                  <span className="mt-1 block text-[10px] text-slate-500">
                    The IP address and port (8080) of the primary host computer on your local network.
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Pairing Code
                  </label>
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value)}
                    placeholder="e.g. 826797"
                    className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-sm uppercase tracking-wider text-slate-900 placeholder-slate-400 focus:bg-white focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    required
                  />
                  <span className="mt-1 block text-[10px] text-slate-500">
                    The active 6-digit code displayed on your host machine's Overview screen.
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    This Device's Display Name
                  </label>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="e.g. Mobile-Phone"
                    className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:bg-white focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>

                <div className="pt-1">
                  <button
                    type="submit"
                    disabled={joining}
                    className="w-full rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2.5 text-sm shadow-md shadow-blue-500/20 transition hover:brightness-105 active:scale-98 disabled:opacity-50"
                  >
                    {joining ? 'Connecting & Authenticating...' : 'Join Network Room & Enter'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>

        {/* Daemon & Agent Health indicator at bottom */}
        {api.isDesktop ? (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-4 text-xs font-mono text-slate-500">
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${
                  agentDown ? 'bg-amber-500' : agent.data ? 'bg-emerald-500' : 'bg-slate-300'
                }`}
              />
              <span>Agent: 127.0.0.1:9797 ({agent.data ? 'Ready' : 'Checking'})</span>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${
                  coordinatorDown ? 'bg-rose-500' : cluster.data ? 'bg-emerald-500' : 'bg-slate-300'
                }`}
              />
              <span>Coordinator: 127.0.0.1:8080 ({cluster.data ? 'Ready' : 'Checking'})</span>
            </div>
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-4 text-xs font-mono text-slate-500">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              <span>Mobile Client: Ready</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-blue-500" />
              <span>Mesh Network: Ready to Link</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
