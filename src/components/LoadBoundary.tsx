import React from "react";

/**
 * Shows `fallback` instead of its children if they fail to render, for example when the code
 * of an on-demand part (a 3D viewer) can't be downloaded on a poor connection or after a
 * deploy replaced the old files. Without it React would remove the whole page.
 */
export default class LoadBoundary extends React.Component<
  { fallback?: React.ReactNode; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}
