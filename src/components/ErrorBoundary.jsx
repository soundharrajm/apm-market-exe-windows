import { Component } from 'react'

// Catches errors thrown while rendering its children, so one failing part of
// the screen shows a message instead of React tearing down the whole app
// (which looked like a blank page).
//
//   <ErrorBoundary fallback={({ error, reset }) => …}>…</ErrorBoundary>
//   resetKey: when it changes, the boundary clears its error and retries
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
    this.reset = () => this.setState({ error: null })
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    // eslint-disable-next-line no-console
    console.error(`[API Market] ${this.props.name || 'UI'} error:`, error, info?.componentStack)
    try { window.electronAPI?.logError?.({ where: this.props.name || 'UI', message: String(error?.stack || error), componentStack: info?.componentStack }) } catch { /* ignore */ }
  }

  componentDidUpdate(prev) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.reset()
  }

  render() {
    if (this.state.error) {
      const { fallback } = this.props
      return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: this.reset }) : (fallback ?? null)
    }
    return this.props.children
  }
}
