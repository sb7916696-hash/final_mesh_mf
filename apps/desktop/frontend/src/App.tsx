import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import NetworkGatewayView from './components/NetworkGatewayView'
import OverviewView from './components/OverviewView'
import TasksView from './components/TasksView'
import NodesView from './components/NodesView'
import SettingsView from './components/SettingsView'
import { Badge, Icon, Logo } from './components/ui'
import {
  AGENT_DOWN_LINE,
  api,
  isUnauthorized,
  isUnreachable,
  shortId,
  type SettingsView as SettingsViewPayload,
} from './services/api'
import { useApi } from './hooks/useApi'

// ---------------------------------------------------------------------------
// Main Navigation (Available once connected/joined to a network room)
// ---------------------------------------------------------------------------

const NAV: Array<{ to: string; label: string; icon: string; end: boolean }> = [
  { to: '/', label: 'Overview', icon: 'dashboard', end: true },
  { to: '/tasks', label: 'Task History', icon: 'tasks', end: false },
  { to: '/nodes', label: 'Nodes', icon: 'agent', end: false },
  { to: '/settings', label: 'Settings', icon: 'settings', end: false },
]

const TITLES: Record<string, string> = {
  '/': 'Overview',
  '/overview': 'Overview',
  '/tasks': 'Task History',
  '/nodes': 'Nodes',
  '/settings': 'Settings',
}

export default function App() {
  const location = useLocation()
  const scroller = useRef<HTMLElement | null>(null)

  const identityFetcher = useCallback(() => api.agentIdentity(), [])
  const statusFetcher = useCallback(() => api.agentStatus(), [])
  const clusterFetcher = useCallback(() => api.coordinatorCluster(), [])
  const settingsFetcher = useCallback(() => api.settings(), [])
  const sessionFetcher = useCallback(() => api.networkSession(), [])

  // 2 s for the agent, 5 s for the coordinator; stops when window hidden
  const identity = useApi(identityFetcher, 10_000)
  const agent = useApi(statusFetcher, 2000)
  const cluster = useApi(clusterFetcher, 5000)
  const settings = useApi(settingsFetcher, 0)
  const session = useApi(sessionFetcher, 4000)

  const [settingsView, setSettingsView] = useState<SettingsViewPayload | null>(null)
  const [booted, setBooted] = useState(false)
  const [splashExiting, setSplashExiting] = useState(false)
  const [splashVisible, setSplashVisible] = useState(true)

  // Gateway / Login State: Controls whether the user has created or joined a room
  const [isNetworkJoined, setIsNetworkJoined] = useState<boolean>(() => {
    return localStorage.getItem('mesh_network_joined') === 'true'
  })

  // Disconnection Alert State
  const [disconnectToast, setDisconnectToast] = useState<string | null>(null)
  const hadSuccessfulClusterRef = useRef(false)
  const consecutiveDownRef = useRef(0)

  useEffect(() => {
    if (cluster.data) {
      hadSuccessfulClusterRef.current = true
    }
  }, [cluster.data])

  // Boot condition: immediate when services ready, or 1.2s guaranteed fallback
  useEffect(() => {
    if (booted) return
    const timer = setTimeout(() => {
      setBooted(true)
    }, 1200)
    return () => clearTimeout(timer)
  }, [booted])

  useEffect(() => {
    if (!booted && agent.data && cluster.data) {
      setBooted(true)
    }
  }, [booted, agent.data, cluster.data])

  // Smooth reveal transition when booted
  useEffect(() => {
    if (booted && splashVisible && !splashExiting) {
      setSplashExiting(true)
      const unmountTimer = setTimeout(() => {
        setSplashVisible(false)
      }, 400)
      return () => clearTimeout(unmountTimer)
    }
  }, [booted, splashVisible, splashExiting])

  useEffect(() => {
    if (settings.data) setSettingsView(settings.data)
  }, [settings.data])

  const agentNodeId = agent.data?.node_id ?? identity.data?.node_id ?? null
  const agentDown = api.isDesktop && isUnreachable(agent.error)
  const agentRejected = api.isDesktop && isUnauthorized(agent.error)
  const coordinatorDown = isUnreachable(cluster.error)
  const coordinatorRejected = isUnauthorized(cluster.error)

  // Reset scroll position on view navigation
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
  }, [location.pathname])

  function afterSettingsSaved(next: SettingsViewPayload) {
    setSettingsView(next)
    settings.refetch()
    identity.refetch()
    agent.refetch()
    cluster.refetch()
  }

  async function handleLeaveRoom() {
    try {
      await api.resetNetwork().catch(() => {})
    } catch {
      // ignore
    }
    if (api.isDesktop) {
      try {
        const currentSettings = await api.settings()
        if (currentSettings.coordinator_url !== 'http://127.0.0.1:8080') {
          await api.saveSettings({
            ...currentSettings,
            coordinator_url: 'http://127.0.0.1:8080',
          })
        }
      } catch {
        // ignore
      }
    }
    localStorage.removeItem('mesh_network_joined')
    localStorage.removeItem('mesh_room_name')
    setIsNetworkJoined(false)
    hadSuccessfulClusterRef.current = false
    consecutiveDownRef.current = 0
    cluster.refetch()
    agent.refetch()
    settings.refetch()
  }

  const triggerRoomClosed = useCallback(() => {
    setDisconnectToast('The network room has been closed by the host. You have been disconnected.')
    handleLeaveRoom()
  }, [])

  // Periodic heartbeat for connected mobile / worker nodes to stay alive in cluster
  useEffect(() => {
    if (!isNetworkJoined || api.isDesktop) return

    const nodeId = localStorage.getItem('mesh_node_id')
    if (!nodeId) return

    const sendPulse = () => {
      api.sendHeartbeat(nodeId).catch(() => {})
    }

    sendPulse()
    const pulseTimer = setInterval(sendPulse, 5000)
    return () => clearInterval(pulseTimer)
  }, [isNetworkJoined])

  // Auto-dismiss toast notice after 10s
  useEffect(() => {
    if (disconnectToast) {
      const timer = setTimeout(() => {
        setDisconnectToast(null)
      }, 10000)
      return () => clearTimeout(timer)
    }
  }, [disconnectToast])

  // Detect "Room No Longer Exists" or coordinator unreachable
  useEffect(() => {
    if (!booted || !isNetworkJoined) {
      consecutiveDownRef.current = 0
      return
    }

    // 1. Explicit status indicating room dissolved or closed
    const roomStatus = cluster.data?.status?.toLowerCase()
    if (roomStatus === 'closed' || roomStatus === 'dissolved' || roomStatus === 'ended' || roomStatus === 'terminated') {
      triggerRoomClosed()
      return
    }

    // 2. Coordinator unreachable after previously connecting to room
    if (hadSuccessfulClusterRef.current) {
      if (coordinatorDown) {
        consecutiveDownRef.current += 1
        // After 2 consecutive failed polls (~10s), detect room closed by host
        if (consecutiveDownRef.current >= 2) {
          triggerRoomClosed()
        }
      } else {
        consecutiveDownRef.current = 0
      }
    }

    // 3. Agent reports no longer registered to any coordinator
    if (agent.data && agent.data.registered === false && hadSuccessfulClusterRef.current && !agent.data.coordinator) {
      triggerRoomClosed()
    }
  }, [booted, isNetworkJoined, coordinatorDown, cluster.data, agent.data, triggerRoomClosed])

  const title = TITLES[location.pathname] ?? 'Overview'
  const roomName = cluster.data?.room_name || localStorage.getItem('mesh_room_name') || 'Mesh room'
  const coordinatorUrl = settingsView?.coordinator_url ?? ''
  const online = cluster.data?.online_nodes ?? null
  const total = cluster.data?.node_count ?? null

  const coordinatorConnected = Boolean(cluster.data)
  const agentConnected = Boolean(agent.data)
  const telemetryCalibrated = Boolean(agent.data?.capabilities)

  let progress = 20
  if (coordinatorConnected) progress += 35
  if (agentConnected) progress += 30
  if (telemetryCalibrated) progress += 15
  if (booted) progress = 100

  // -------------------------------------------------------------------------
  // GATEWAY / LOGIN SCREEN (NO Sidebar, NO Header, ONLY Create / Join Network)
  // -------------------------------------------------------------------------
  if (!isNetworkJoined) {
    return (
      <div className="relative h-full w-full overflow-hidden bg-[#f5f7fb] text-slate-900">
        {/* Startup Loading Screen Overlay */}
        {splashVisible && (
          <div
            className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#f5f7fb] text-slate-900 transition-opacity duration-500 select-none ${
              splashExiting ? 'opacity-0 pointer-events-none' : 'opacity-100'
            }`}
          >
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_80%_60%_at_50%_-10%,rgba(37,99,235,0.08),transparent)] pointer-events-none" />
            <div className="relative z-10 flex w-full max-w-lg flex-col items-center px-6">
              <div className="relative mb-5 flex items-center justify-center">
                <div className="absolute -inset-3 rounded-3xl bg-blue-500/15 blur-xl animate-pulse" />
                <Logo className="h-16 w-16 relative drop-shadow-[0_4px_12px_rgba(37,99,235,0.25)]" />
              </div>

              <h1 className="text-xl font-bold tracking-[0.2em] text-slate-900 uppercase">
                Mesh-Compute
              </h1>
              <p className="mt-1 font-mono text-[11px] tracking-widest text-slate-500 uppercase">
                Decentralized Compute Fabric & Control Plane
              </p>

              <div className="mt-8 w-full">
                <div className="flex items-center justify-between text-xs font-mono text-slate-500 mb-2">
                  <span>{booted ? 'Fabric Ready · Initializing UI' : 'Establishing Secure Mesh Links...'}</span>
                  <span className="text-blue-600 font-semibold">{progress}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 border border-slate-200">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-blue-600 to-indigo-600 transition-all duration-500 ease-out shadow-[0_0_8px_rgba(59,130,246,0.4)]"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        <NetworkGatewayView
          nodeId={agentNodeId}
          notice={disconnectToast}
          onClearNotice={() => setDisconnectToast(null)}
          onJoined={() => {
            setDisconnectToast(null)
            setIsNetworkJoined(true)
            hadSuccessfulClusterRef.current = false
            consecutiveDownRef.current = 0
            cluster.refetch()
          }}
        />
      </div>
    )
  }

  // -------------------------------------------------------------------------
  // MAIN APPLICATION SHELL (Visible ONLY after creating or joining a room)
  // -------------------------------------------------------------------------
  return (
    <div className="relative flex h-full w-full overflow-hidden bg-[#f5f7fb] text-slate-900">
      {/* Sidebar Navigation */}
      <aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-slate-200 bg-white">
        <div className="flex items-center gap-2.5 px-5 pb-4 pt-5">
          <Logo className="h-8 w-8" />
          <div className="min-w-0">
            <p className="text-[14px] font-semibold leading-none tracking-tight text-slate-900">
              Mesh-Compute
            </p>
            <p className="mt-1 text-[11px] text-slate-500">Desktop control plane</p>
          </div>
        </div>

        {/* Room Status & Disconnect Button */}
        <div className="mx-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[13px] font-semibold text-slate-900">{roomName}</p>
            <Badge tone={coordinatorDown ? 'red' : cluster.data ? 'blue' : 'slate'}>
              {coordinatorDown ? 'offline' : cluster.data ? cluster.data.network_mode.toLowerCase() : 'unknown'}
            </Badge>
          </div>
          <div className="mt-2 flex items-center gap-2 text-[11px] text-slate-500">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                coordinatorDown ? 'bg-rose-500' : cluster.data ? 'bg-emerald-500' : 'bg-slate-400'
              }`}
            />
            {coordinatorDown
              ? 'Coordinator unreachable'
              : cluster.data
                ? 'Coordinator online'
                : 'Coordinator not read yet'}
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            {online !== null && total !== null
              ? `${online} of ${total} devices online`
              : 'device count unavailable'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {cluster.data ? `${cluster.data.task_count} tasks scheduled` : 'task count unavailable'}
          </p>

          {session.data?.pairing_code?.code && (
            <div className="mt-2.5 flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/80 px-2.5 py-1.5 text-[11px]">
              <span className="text-slate-600 font-medium">Join Code:</span>
              <span className="font-mono font-bold tracking-widest text-blue-700 select-all">
                {session.data.pairing_code.code}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={handleLeaveRoom}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-600 shadow-2xs hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 transition"
          >
            <svg className="h-3.5 w-3.5 text-slate-400 hover:text-rose-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
            </svg>
            Leave / Disconnect Room
          </button>
        </div>

        {/* Main Navigation Links */}
        <nav className="mt-4 space-y-0.5 px-3">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => `nav-item ${isActive ? 'nav-item-active' : ''}`}
            >
              <Icon name={item.icon} className="h-[17px] w-[17px] shrink-0" />
              {item.label}
            </NavLink>
          ))}
        </nav>

        {/* Footer Identity */}
        <div className="mt-auto px-4 pb-4">
          <div className="rounded-xl border border-slate-200 px-3.5 py-3">
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-slate-400">
              Coordinator
            </p>
            <p className="mt-1 truncate font-mono text-[11px] text-slate-600" title={coordinatorUrl}>
              {coordinatorUrl || 'not configured'}
            </p>
            <p className="mt-2 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-slate-400">
              This device
            </p>
            <p className="mt-1 truncate font-mono text-[11px] text-slate-600">
              {agentNodeId ? shortId(agentNodeId, 18) : 'no identity yet'}
            </p>
            <p className="mt-1 truncate font-mono text-[10.5px] text-slate-500">
              agent 127.0.0.1:{settingsView?.agent_port ?? '—'}
            </p>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex h-full min-w-0 flex-1 flex-col">
        <header className="flex h-[62px] shrink-0 items-center gap-4 border-b border-slate-200 bg-white px-6">
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold tracking-tight text-slate-900">{title}</h1>
            <p className="truncate text-[11.5px] text-slate-500">
              {roomName}
              {cluster.data?.cluster_id ? (
                <>
                  {' '}
                  / cluster <span className="font-mono">{shortId(cluster.data.cluster_id, 12)}</span>
                </>
              ) : null}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2.5">
            <div className="flex items-center gap-2 rounded-full border border-slate-200 px-3 py-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  agentDown ? 'bg-rose-500' : agent.data ? 'bg-emerald-500' : 'bg-slate-400'
                }`}
              />
              <span className="text-[11.5px] font-medium text-slate-600">
                {agentDown ? 'Agent down' : agent.data ? 'Agent running' : 'Agent unknown'}
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-full border border-slate-200 px-3 py-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  coordinatorDown
                    ? 'bg-rose-500'
                    : cluster.data
                      ? 'bg-emerald-500'
                      : coordinatorRejected
                        ? 'bg-amber-500'
                        : 'bg-slate-400'
                }`}
              />
              <span className="text-[11.5px] font-medium text-slate-600">
                {coordinatorDown ? 'Coordinator offline' : cluster.data ? 'Coordinator live' : 'Coordinator unknown'}
              </span>
            </div>
          </div>
        </header>

        {/* Alerts & Warnings */}
        {!api.isDesktop && (
          <div className="shrink-0 border-b border-slate-200 bg-slate-50 px-6 py-2 text-[11.5px] text-slate-600">
            This is the browser preview. The agent control API and the settings file are only
            reachable from the desktop window.
          </div>
        )}
        {agentDown && (
          <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-6 py-2 font-mono text-[11.5px] text-amber-900">
            {AGENT_DOWN_LINE}
          </div>
        )}
        {!agentDown && agentRejected && (
          <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-6 py-2 text-[11.5px] text-amber-900">
            The agent rejected the control token in {identity.data?.identity_path ?? 'identity.json'}.
          </div>
        )}
        {!agentDown && !agentRejected && api.isDesktop && agent.error && (
          <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-6 py-2 text-[11.5px] text-amber-900">
            The agent control API answered with an error: {agent.error.message}
          </div>
        )}
        {coordinatorDown && (
          <div className="shrink-0 border-b border-slate-200 bg-slate-50 px-6 py-2 text-[11.5px] text-slate-600">
            The coordinator is unreachable. Views show the last successful snapshot, if any.
          </div>
        )}
        {!coordinatorDown && coordinatorRejected && (
          <div className="shrink-0 border-b border-slate-200 bg-slate-50 px-6 py-2 text-[11.5px] text-slate-600">
            The coordinator rejected the session token. Set MESH_DASHBOARD_SESSION or write
            session.token in the shell's data directory.
          </div>
        )}

        <main ref={scroller} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-6 py-6">
          <Routes>
            <Route path="/" element={<OverviewView nodeId={agentNodeId} />} />
            <Route path="/overview" element={<OverviewView nodeId={agentNodeId} />} />
            <Route path="/tasks" element={<TasksView />} />
            <Route path="/nodes" element={<NodesView nodeId={agentNodeId} />} />
            <Route
              path="/settings"
              element={
                <SettingsView
                  nodeId={agentNodeId}
                  onSaved={afterSettingsSaved}
                  onResetNetwork={handleLeaveRoom}
                />
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  )
}
