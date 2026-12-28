/** In place of a blank screen when a page loaded on its own cannot be loaded or drawn. */
import { Component, type ReactNode } from "react";

export class PageLoadBoundary extends Component<
  { message: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="space-y-2">
        <p className="text-sm text-red-700">{this.props.message}</p>
        {/* React keeps a failed import() failed, so only a reload tries again. */}
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-3 py-1.5 text-sm bg-white text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
        >
          Try again
        </button>
      </div>
    );
  }
}
