import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

interface Props {
  children: ReactNode;
  onReset?: () => void;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Desktop UI ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 28 }}>
          <div className="alert danger">
            <div className="alert-title">界面渲染遇到异常</div>
            <div className="mono" style={{ fontSize: 12 }}>{this.state.error.message}</div>
            <div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onReset?.();
                }}
              >
                恢复界面
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
