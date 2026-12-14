import { Component, type ReactNode } from "react";

/**
 * Keeps a crash inside a side panel from blanking the whole app: the panel
 * shows what went wrong and can still be closed.
 */
export class PanelBoundary extends Component<
  { children: ReactNode; onClose(): void },
  { error?: Error }
> {
  override state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="panel-error" role="alert">
        <p>This session couldn't be shown.</p>
        <pre>{this.state.error.message}</pre>
        <button type="button" onClick={this.props.onClose}>
          Close
        </button>
      </div>
    );
  }
}
