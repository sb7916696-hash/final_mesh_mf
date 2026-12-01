import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  api,
  formatBytes,
  isUnauthorized,
  type HarnessModel,
  type HarnessStatus,
  type LlmConfigView,
} from '../services/api'
import { useApi } from '../hooks/useApi'
import {
  Badge,
  Card,
  CardHead,
  Empty,
  ErrorNote,
  Icon,
  KeyValue,
  Loading,
  Unavailable,
} from './ui'

// ---------------------------------------------------------------------------
// Harness is the local LLM panel: what the coordinator reports about the
// harness installation, which models it can see, and the endpoint/model the
// agent uses. It never queues work - a task is written to mesh-agent, which
// decides where it runs. This screen only reads and configures the endpoint.
// ---------------------------------------------------------------------------

function reachBadge(view: LlmConfigView | null) {
  if (view?.reachable === true) return <Badge tone="green">endpoint reachable</Badge>
  if (view?.reachable === false) return <Badge tone="amber">endpoint unreachable</Badge>
  return <Badge tone="slate">reachability not reported</Badge>
}

function readyBadge(harness: HarnessStatus | null) {
  if (!harness) return <Badge tone="slate">harness unknown</Badge>
  return harness.ready ? <Badge tone="green">harness ready</Badge> : <Badge tone="amber">harness not ready</Badge>
}

export default function HarnessView() {
  const harnessFetcher = useCallback(() => api.harness(), [])
  const modelsFetcher = useCallback(() => api.models(), [])
  const llmFetcher = useCallback(() => api.llmConfig(), [])

  const harness = useApi(harnessFetcher, 10_000)
  const models = useApi(modelsFetcher, 10_000)
  const llm = useApi(llmFetcher, 10_000)

  const detected = models.data ?? []
  const unauthorized = isUnauthorized(harness.error)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-slate-900">Harness</h2>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            The local LLM harness and the models offered to mesh-agent on this device.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {readyBadge(harness.data)}
          {reachBadge(llm.data)}
          <Badge tone={detected.length > 0 ? 'blue' : 'slate'}>
            {detected.length} {detected.length === 1 ? 'model' : 'models'}
          </Badge>
        </div>
      </div>

      {harness.error && (
        <ErrorNote
          message={
            unauthorized
              ? `${harness.error.message}. The coordinator needs a session token; the shell reads it from MESH_DASHBOARD_SESSION or session.token in its own data directory.`
              : harness.error.message
          }
        />
      )}

      {harness.data && !harness.data.ready && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[11.5px] leading-relaxed text-amber-800">
          {harness.data.detail || 'The coordinator reports the harness as not ready.'}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[1fr_1.05fr]">
        <Card>
          <CardHead
            title="Harness installation"
            detail="Reported by the coordinator at GET /api/v1/harness"
            action={
              <button type="button" onClick={() => harness.refetch()} className="btn-secondary text-[11px]">
                Refresh
              </button>
            }
          />
          {harness.loading && !harness.data ? (
            <Loading label="Reading the harness..." />
          ) : !harness.data ? (
            <Empty
              title="Harness state unavailable"
              hint="The coordinator did not return /api/v1/harness; nothing is assumed about the installation."
            />
          ) : (
            <div className="px-5 py-3">
              <KeyValue label="Built" value={harness.data.built ? 'yes' : 'no'} />
              <KeyValue
                label="Node runtime"
                value={
                  harness.data.node_available
                    ? harness.data.node_version || 'available'
                    : 'not available'
                }
              />
              <KeyValue label="Root" value={harness.data.root || <Unavailable reason="no root reported" />} mono />
              <KeyValue label="CLI" value={harness.data.cli || <Unavailable reason="the harness CLI has not been built" />} mono />
              <KeyValue label="Server URL" value={harness.data.server_url || <Unavailable reason="no server URL reported" />} mono />
              <KeyValue
                label="Server"
                value={
                  harness.data.server_online
                    ? harness.data.server_version || 'online'
                    : 'offline'
                }
              />
              <KeyValue
                label="Detail"
                value={harness.data.detail || <Unavailable reason="the coordinator reported no detail" />}
              />
            </div>
          )}
        </Card>

        <Card>
          <CardHead
            title="LLM configuration"
            detail="Endpoint, key and model mesh-agent uses for harness tasks"
            action={reachBadge(llm.data)}
          />
          <div className="px-5 py-4">
            <LlmConfigPanel llm={llm.data} error={llm.error} loading={llm.loading && !llm.data} detected={detected} onSaved={() => llm.refetch()} />
          </div>
        </Card>
      </div>

      <Card>
        <CardHead
          title="Models offered to the harness"
          detail="Read from GET /api/v1/harness/models"
          action={
            <button type="button" onClick={() => models.refetch()} className="btn-secondary text-[11px]">
              <Icon name="refresh" className="h-3 w-3" />
              Rescan
            </button>
          }
        />
        {models.loading && !models.data ? (
          <Loading label="Probing local LLM services..." />
        ) : models.error ? (
          <div className="px-5 py-4">
            <ErrorNote message={models.error.message} />
          </div>
        ) : detected.length === 0 ? (
          <Empty
            title="No local model found"
            hint="No local LLM service answered the probe. Nothing is listed unless a service reports it."
          />
        ) : (
          <ul className="max-h-[360px] divide-y divide-slate-100 overflow-y-auto">
            {detected.map((model) => {
              const configured = llm.data?.model === model.id
              return (
                <li key={`${model.service}:${model.id}`} className="flex items-start gap-3 px-5 py-3">
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-3">
                      <span className="truncate text-[12.5px] font-medium text-slate-900">
                        {model.name || model.id}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {configured && <Badge tone="green">configured</Badge>}
                        <Badge tone="blue">{model.service}</Badge>
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-[10.5px] text-slate-500">
                      {model.endpoint || 'endpoint not reported'}
                    </span>
                    <span className="mt-1 block text-[11px] text-slate-500">
                      {[
                        model.quantization,
                        model.context_limit ? `${model.context_limit} ctx` : null,
                        model.size_bytes ? formatBytes(model.size_bytes) : null,
                      ]
                        .filter(Boolean)
                        .join(' / ') || 'no metadata reported'}
                    </span>
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </Card>
    </div>
  )
}

function LlmConfigPanel({
  llm,
  error,
  loading,
  detected,
  onSaved,
}: {
  llm: LlmConfigView | null
  error: Error | null
  loading: boolean
  detected: HarnessModel[]
  onSaved: () => void
}) {
  const [endpoint, setEndpoint] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!llm) return
    setEndpoint(llm.endpoint ?? '')
    setModel(llm.model ?? '')
  }, [llm])

  const options = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of llm?.models ?? []) {
      if (item.id) map.set(item.id, item.name || item.id)
    }
    for (const item of detected) {
      if (item.id && !map.has(item.id)) map.set(item.id, item.name || item.id)
    }
    if (llm?.model && !map.has(llm.model)) map.set(llm.model, llm.model)
    return Array.from(map.entries())
  }, [llm, detected])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setSaveError(null)
    setNotice(null)
    try {
      await api.saveLlmConfig({
        endpoint: endpoint.trim(),
        apiKey: apiKey.trim() ? apiKey.trim() : undefined,
        model: model || undefined,
      })
      setApiKey('')
      setNotice('Saved. The coordinator returned the configuration shown here.')
      onSaved()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <Loading label="Reading the agent configuration..." />

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-slate-400">
            Provider
          </p>
          <p className="mt-0.5 truncate text-[12px] font-medium text-slate-800">
            {llm?.provider || 'not reported'}
          </p>
        </div>
        <div className="rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-slate-400">
            API key
          </p>
          <p className="mt-0.5 truncate text-[12px] font-medium text-slate-800">
            {llm?.api_key_set ? 'stored by the coordinator' : 'none stored'}
          </p>
        </div>
      </div>

      {llm?.detail && (
        <div
          className={`rounded-xl border px-4 py-3 text-[11.5px] leading-relaxed ${
            llm.reachable === false
              ? 'border-amber-200 bg-amber-50 text-amber-800'
              : 'border-slate-200 bg-slate-50 text-slate-600'
          }`}
        >
          {llm.detail}
        </div>
      )}

      {error && <ErrorNote message={error.message} />}
      {saveError && <ErrorNote message={saveError} />}
      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-[11.5px] text-emerald-700">
          {notice}
        </div>
      )}

      <form onSubmit={submit} className="space-y-3">
        <label className="block">
          <span className="label">Model</span>
          <select
            value={model}
            onChange={(event) => {
              const id = event.target.value
              setModel(id)
              const fromCoordinator = (llm?.models ?? []).find((item) => item.id === id)
              const fromDetection = detected.find((item) => item.id === id)
              const next = fromCoordinator?.endpoint || fromDetection?.endpoint
              if (next) setEndpoint(next)
            }}
            className="input mt-1.5"
          >
            <option value="">Not selected</option>
            {options.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-[10.5px] text-slate-500">
            {options.length > 0
              ? `${options.length} model${options.length === 1 ? '' : 's'} reported by the coordinator and local detection`
              : 'No model has been reported'}
          </span>
        </label>

        <label className="block">
          <span className="label">Endpoint</span>
          <input
            value={endpoint}
            onChange={(event) => setEndpoint(event.target.value)}
            placeholder="http://127.0.0.1:11434"
            spellCheck={false}
            className="input mt-1.5 font-mono text-[12px]"
          />
        </label>

        <label className="block">
          <span className="label">API key</span>
          <input
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            type="password"
            autoComplete="off"
            placeholder={llm?.api_key_set ? 'a key is stored - leave blank to keep it' : 'no key stored'}
            className="input mt-1.5"
          />
          <span className="mt-1 block text-[10.5px] text-slate-500">
            The coordinator never sends a stored key back to this window.
          </span>
        </label>

        <button type="submit" disabled={busy} className="btn-primary w-full text-xs">
          <Icon name="check" className="h-3.5 w-3.5" />
          {busy ? 'Saving...' : 'Save configuration'}
        </button>
      </form>
    </div>
  )
}
