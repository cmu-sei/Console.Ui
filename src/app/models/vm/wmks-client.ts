// Copyright 2026 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { WmksClient } from '../../shims/vmware-wmks.shim';

/** The client `WMKS.createWMKS` returns, as far as this app calls it; the vendored SDK ships no types. */
export interface WmksConsoleClient extends WmksClient {
  register<T>(event: string, handler: (event: unknown, data: T) => void): void;
  unregister(): void;
  connect(ticket: string): void;
  disconnect(): void;
  destroy(): void;
  getConnectionState(): string;
  updateScreen(): void;
  sendCAD(): void;
  sendInputString(text: string): void;
  grab(): void;
  isFullScreen(): boolean;
  canFullScreen(): boolean;
  enterFullScreen(): void;
}

/** The VM credentials and guest path sent with file transfers. */
export interface UploadConfig {
  username: string;
  password: string;
  filepath: string;
}
