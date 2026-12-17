// Copyright 2026 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

/**
 * Keeps pointer and keyboard input away from the WMKS canvas in a console container while read-only.
 * WMKS renders a new canvas on every connect and can reset the canvas's style and tabindex, so the lock
 * watches the container and blocks whichever canvas is there.
 */
export class ConsoleInputLock {
  private readonly observer: MutationObserver;
  private readonly blurFocus = (event: FocusEvent) => {
    if (this.readOnly && event.target instanceof HTMLElement) {
      event.target.blur();
    }
  };
  private readOnly = false;
  private canvas: HTMLElement | null = null;
  private savedPointerEvents = '';
  private savedTabIndex = 0;

  constructor(private readonly container: HTMLElement) {
    this.observer = new MutationObserver(() => this.sync());
    this.observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'tabindex'],
    });
    // WMKS reads keys from whatever has focus inside its container.
    container.addEventListener('focusin', this.blurFocus);
  }

  setReadOnly(readOnly: boolean) {
    this.readOnly = readOnly;
    if (readOnly) {
      const focused = this.container.ownerDocument.activeElement;
      if (focused instanceof HTMLElement && this.container.contains(focused)) {
        focused.blur();
      }
    }
    this.sync();
  }

  destroy() {
    this.observer.disconnect();
    this.container.removeEventListener('focusin', this.blurFocus);
    this.release();
  }

  private sync() {
    const canvas = this.readOnly
      ? this.container.querySelector<HTMLElement>('#mainCanvas')
      : null;
    if (canvas !== this.canvas) {
      this.release();
      if (canvas) {
        this.savedPointerEvents = canvas.style.pointerEvents;
        this.savedTabIndex = canvas.tabIndex;
        this.canvas = canvas;
      }
    }
    // Only write when needed: each write is a mutation that calls sync() again.
    if (canvas && canvas.style.pointerEvents !== 'none') {
      canvas.style.pointerEvents = 'none';
    }
    if (canvas && canvas.tabIndex !== -1) {
      canvas.tabIndex = -1;
    }
  }

  private release() {
    const canvas = this.canvas;
    this.canvas = null;
    if (canvas?.isConnected) {
      canvas.style.pointerEvents = this.savedPointerEvents;
      canvas.tabIndex = this.savedTabIndex;
    }
  }
}
