import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Logo } from './ui'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

// A render error must never leave the WebView on a blank white surface. The
// boundary shows the real error and offers a reload that keeps the route.
export default class CrashScreen extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('mesh ui crashed', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children

    return (
      <div className="flex h-full w-full items-center justify-center bg-[#f5f7fb] p-8">
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-7 shadow-card">
          <div className="flex items-center gap-3">
            <Logo className="h-9 w-9" />
            <div>
              <p className="text-sm font-semibold text-slate-900">Mesh-Compute hit a UI error</p>
              <p className="text-xs text-slate-500">The control plane keeps running in the background.</p>
            </div>
          </div>
          <pre className="mt-5 max-h-40 overflow-auto rounded-lg bg-slate-50 p-3 font-mono text-[11px] leading-relaxed text-rose-700">
            {this.state.error.message}
          </pre>
          <div className="mt-5 flex gap-2">
            <button className="btn-primary" onClick={() => window.location.reload()}>
              Reload window
            </button>
            <button className="btn-secondary" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </div>
        </div>
      </div>
    )
  }
}
