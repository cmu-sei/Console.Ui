// Copyright 2026 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { ChangeDetectionStrategy, Component } from '@angular/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { screen } from '@testing-library/angular';
import { of, Subject, throwError } from 'rxjs';
import {
  VsphereService as ApiVsphereService,
  VsphereVirtualMachine,
} from '../../generated/vm-api';
import {
  VirtualMachineToolsStatus,
  VmResolution,
} from '../../models/vm/vm-model';
import { VmService } from '../../state/vm/vm.service';
import { VsphereService } from '../../state/vsphere/vsphere.service';
import { WmksComponent } from './wmks.component';
import { renderComponent } from '../../test-utils/render-component';
import { flush } from '../../test-utils/unhandled-rx-errors';
import { ApiStub } from '../../test-utils/api-stub';
import { unstubbed } from '../../test-utils/unstubbed';
import {
  FakeWmksLib,
  installFakeWmks,
  WMKS_CONST,
} from '../../test-utils/fake-wmks';

function vsphereVm(
  overrides: Partial<VsphereVirtualMachine> = {},
): VsphereVirtualMachine {
  return {
    id: 'vm-1',
    name: 'Alpha',
    state: 'on',
    isOwner: true,
    ...overrides,
  };
}

// The fake WMKS SDK; installed in beforeEach.
let wmksLib: FakeWmksLib;

/** The console page above WmksComponent is OnPush; this stands in for it. */
@Component({
  selector: 'app-on-push-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [WmksComponent],
  template: '<app-wmks vmId="vm-1" [readOnly]="false" />',
})
class OnPushHostComponent {}

async function renderWmks(
  options: { readOnly?: boolean; vm?: VsphereVirtualMachine } = {},
) {
  // The real VsphereService runs: it fetches the Vm, creates the WMKS client
  // and derives connected$/disconnected$. Only the vm-api endpoints it calls
  // are stubbed.
  const api = {
    getVsphereVirtualMachine: vi.fn((_id: string) =>
      of(options.vm ?? vsphereVm()),
    ),
    getVsphereVirtualMachineToolsStatus: vi.fn(() =>
      of(VirtualMachineToolsStatus.toolsOk),
    ),
    powerOffVsphereVirtualMachine: vi.fn(() => of('poweroff submitted')),
  } satisfies ApiStub<ApiVsphereService>;
  const connect = vi.spyOn(VsphereService.prototype, 'connect');
  const disconnect = vi.spyOn(VsphereService.prototype, 'disconnect');

  const rendered = await renderComponent(WmksComponent, {
    inputs: {
      vmId: 'vm-1',
      ...('readOnly' in options ? { readOnly: options.readOnly } : {}),
    },
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: ApiVsphereService, useValue: api },
      // VsphereService injects VmService but never calls it.
      unstubbed(VmService),
    ],
  });
  const vsphere = rendered.fixture.debugElement.injector.get(VsphereService);
  return { ...rendered, api, vsphere, connect, disconnect };
}

describe('WmksComponent', () => {
  beforeEach(() => {
    // The component and the service log every connection step.
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    wmksLib = installFakeWmks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Verifies: with no client yet, the component connects immediately once it has a read-only state.
   * Interacts with: real VsphereService.connect (spied, calls through); the generated getVsphereVirtualMachine stub.
   * Data: vmId 'vm-1'; readOnly true.
   */
  it('connects straight away with the read-only state', async () => {
    const { connect, api } = await renderWmks({ readOnly: true });
    expect(connect).toHaveBeenCalledWith('vm-1');
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledWith('vm-1');
  });

  describe('read-only', () => {
    /** Stands in for the canvas WMKS renders into its container on connect. */
    function addConsoleCanvas(container: Element): HTMLCanvasElement {
      const canvas = document.createElement('canvas');
      canvas.id = 'mainCanvas';
      canvas.style.pointerEvents = 'auto';
      canvas.tabIndex = 1;
      container.querySelector('#wmksContainer').appendChild(canvas);
      return canvas;
    }

    /**
     * Verifies: a read-only console blocks pointer and keyboard input on the canvas WMKS renders, and lifting read-only gives the canvas its own settings back.
     * Interacts with: the readOnly input; ConsoleInputLock watching #wmksContainer; a canvas added as WMKS would add it.
     * Data: readOnly true, then false; canvas pointer-events 'auto', tabIndex 1.
     * Why: flush() lets the MutationObserver see the new canvas.
     */
    it('blocks the console canvas while read-only and restores it when lifted', async () => {
      const { fixture, container } = await renderWmks({ readOnly: true });
      const canvas = addConsoleCanvas(container);
      await flush();
      expect(canvas.style.pointerEvents).toBe('none');
      expect(canvas.tabIndex).toBe(-1);

      fixture.componentRef.setInput('readOnly', false);
      fixture.detectChanges();

      expect(canvas.style.pointerEvents).toBe('auto');
      expect(canvas.tabIndex).toBe(1);
    });

    /**
     * Verifies: the canvas a reconnect renders is blocked too, and WMKS re-enabling it is undone.
     * Interacts with: ConsoleInputLock's MutationObserver on #wmksContainer (child list, style, tabindex).
     * Data: readOnly true; canvas 1 replaced by canvas 2; canvas 2's style and tabindex reset.
     */
    it('blocks a replacement canvas and undoes resets while read-only', async () => {
      const { container } = await renderWmks({ readOnly: true });
      addConsoleCanvas(container).remove();
      const second = addConsoleCanvas(container);
      await flush();

      second.style.pointerEvents = 'auto';
      second.tabIndex = 3;
      await flush();

      expect(second.style.pointerEvents).toBe('none');
      expect(second.tabIndex).toBe(-1);
    });

    /**
     * Verifies: focus can't land in a read-only console, whether it was there before read-only turned on or arrives later.
     * Interacts with: the readOnly input; ConsoleInputLock's focusin listener; document.activeElement.
     * Data: canvas focused while interactive; readOnly turned on; canvas focused again.
     * Why: WMKS reads keys from whatever has focus in its container, and tabIndex -1 doesn't stop focus() calls.
     */
    it('keeps focus out of a read-only console', async () => {
      const { fixture, container } = await renderWmks({ readOnly: false });
      const canvas = addConsoleCanvas(container);
      canvas.focus();
      expect(document.activeElement).toBe(canvas);

      fixture.componentRef.setInput('readOnly', true);
      fixture.detectChanges();
      expect(document.activeElement).not.toBe(canvas);

      canvas.focus();
      expect(document.activeElement).not.toBe(canvas);
    });

    /**
     * Verifies: before the read-only state arrives, a canvas in the container is treated as read-only.
     * Interacts with: the readOnly input left unset; ConsoleInputLock.
     * Data: no readOnly input; canvas added.
     */
    it('treats the console as read-only until the state is known', async () => {
      const { container } = await renderWmks();
      const canvas = addConsoleCanvas(container);
      await flush();

      expect(canvas.style.pointerEvents).toBe('none');
    });
  });

  /**
   * Verifies: until the read-only state is known, the component does not connect.
   * Interacts with: real VsphereService.connect; the generated getVsphereVirtualMachine stub.
   * Data: readOnly input never set.
   */
  it('waits for the read-only state before connecting', async () => {
    const { connect, api } = await renderWmks();
    expect(connect).not.toHaveBeenCalled();
    expect(api.getVsphereVirtualMachine).not.toHaveBeenCalled();
  });

  /**
   * Verifies: connection attempts repeat every 5 seconds until the WMKS client reports CONNECTED, and resume after it disconnects.
   * Interacts with: the component's interval/takeUntil/repeat timer; real VsphereService connected$/disconnected$; the fake WMKS client's state events; getVsphereVirtualMachine stub.
   * Data: readOnly false; no ticket for two attempts, then a ticket; CONNECTED, then DISCONNECTED.
   * Why: real timer logic, so fake timers drive the 5 second interval.
   */
  it('retries every 5 seconds until connected and again after a disconnect', async () => {
    vi.useFakeTimers();
    const { api } = await renderWmks({ readOnly: false, vm: vsphereVm() });
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(2);

    api.getVsphereVirtualMachine.mockReturnValue(
      of(vsphereVm({ ticket: 'ticket-1' })),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(3);
    const [client] = wmksLib.clients;
    expect(client.connect).toHaveBeenCalledWith('ticket-1');

    client.changeState(WMKS_CONST.ConnectionState.CONNECTED);
    await vi.advanceTimersByTimeAsync(10000);
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(3);

    client.changeState(WMKS_CONST.ConnectionState.DISCONNECTED);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(4);
  });

  /**
   * Verifies: while a Vm request is still outstanding the retry timer does not start another, so a slow API yields one console client, not one per retry.
   * Interacts with: the component's 5 second retry timer; real VsphereService.connect; getVsphereVirtualMachine stub returning a pending Subject; the fake WMKS SDK.
   * Data: the first attempt answers at once without a ticket; the next stays outstanding for two more ticks, then answers with ticket 'ticket-1'.
   * Why: fake timers run the 5 second retries.
   */
  it('does not start another connect while one is in flight', async () => {
    vi.useFakeTimers();
    const { api } = await renderWmks({ readOnly: false });
    const pending: Subject<VsphereVirtualMachine>[] = [];
    api.getVsphereVirtualMachine.mockImplementation(() => {
      const reply = new Subject<VsphereVirtualMachine>();
      pending.push(reply);
      return reply;
    });

    await vi.advanceTimersByTimeAsync(15000);
    pending.forEach((reply) => reply.next(vsphereVm({ ticket: 'ticket-1' })));

    expect(pending).toHaveLength(1);
    expect(wmksLib.createWMKS).toHaveBeenCalledOnce();
  });

  /**
   * Verifies: an existing but disconnected client is reconnected; a connected one is resized to the container instead.
   * Interacts with: the fake WMKS client's getConnectionState/updateScreen; real VsphereService.connect and vmResolution.
   * Data: first fetch returns a ticket (client created, still DISCONNECTED); the client reports CONNECTED before the third check.
   */
  it('reconnects a dropped client and resizes a connected one', async () => {
    vi.useFakeTimers();
    const { fixture, api, vsphere } = await renderWmks({
      readOnly: false,
      vm: vsphereVm({ ticket: 'ticket-1' }),
    });
    const [client] = wmksLib.clients;
    api.getVsphereVirtualMachine.mockReturnValue(of(vsphereVm()));

    await vi.advanceTimersByTimeAsync(5000);
    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(2);

    client.connectionState = WMKS_CONST.ConnectionState.CONNECTED;
    const resolutions: VmResolution[] = [];
    vsphere.vmResolution.subscribe((r) => resolutions.push(r));
    await vi.advanceTimersByTimeAsync(5000);
    fixture.detectChanges();

    expect(api.getVsphereVirtualMachine).toHaveBeenCalledTimes(2);
    expect(client.updateScreen).toHaveBeenCalled();
    // jsdom has no layout, so the container measures 0x0.
    expect(resolutions.at(-1)).toEqual({ width: 0, height: 0 });
  });

  /**
   * Verifies: an unreachable API (HTTP status 0) says so, and the page goes back to connecting once the API answers.
   * Interacts with: getVsphereVirtualMachine stub failing, then answering; real VsphereService.connect error callback; the rendered progress heading.
   * Data: HttpErrorResponse status 0 'Unknown Error' for one attempt, then a running Vm without a ticket.
   * Why: fake timers run the 5 second retry that reads the last attempt's result.
   */
  it('explains an unreachable API until it answers again', async () => {
    vi.useFakeTimers();
    const { fixture, api } = await renderWmks({ readOnly: false });
    api.getVsphereVirtualMachine.mockReturnValue(
      throwError(
        () => new HttpErrorResponse({ status: 0, statusText: 'Unknown Error' }),
      ),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    fixture.detectChanges();

    expect(
      screen.getByRole('heading', {
        name: 'The VM Console API is currently not reachable.',
      }),
    ).toBeInTheDocument();

    api.getVsphereVirtualMachine.mockReturnValue(of(vsphereVm()));
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    fixture.detectChanges();

    expect(
      screen.getByRole('heading', { name: /^Connecting/ }),
    ).toBeInTheDocument();
  });

  /**
   * Verifies: under an OnPush parent, as on the console page, the "not reachable" message reaches the screen, not only the component's field.
   * Interacts with: getVsphereVirtualMachine stub failing; real VsphereService.connect; the 5 second retry timer; an OnPush host that is never marked dirty by anything else.
   * Data: HttpErrorResponse status 0 'Unknown Error', two retry ticks.
   * Why: the timer sets progressMessage outside any input or event, so the template must read it as a signal to repaint under OnPush.
   */
  it('shows the unreachable message under an OnPush parent', async () => {
    vi.useFakeTimers();
    const api = {
      getVsphereVirtualMachine: vi.fn(() =>
        throwError(
          () =>
            new HttpErrorResponse({ status: 0, statusText: 'Unknown Error' }),
        ),
      ),
      getVsphereVirtualMachineToolsStatus: vi.fn(() =>
        of(VirtualMachineToolsStatus.toolsOk),
      ),
      powerOffVsphereVirtualMachine: vi.fn(() => of('poweroff submitted')),
    } satisfies ApiStub<ApiVsphereService>;
    const { fixture } = await renderComponent(OnPushHostComponent, {
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ApiVsphereService, useValue: api },
        unstubbed(VmService),
      ],
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    fixture.detectChanges();

    expect(
      screen.getByRole('heading', {
        name: 'The VM Console API is currently not reachable.',
      }),
    ).toBeInTheDocument();
  });

  /**
   * Verifies: a user the API refuses the Vm to (401 or 403) sees the lock placeholder instead of an endless "Connecting".
   * Interacts with: getVsphereVirtualMachine stub failing; real VsphereService.connect error callback (showLock); the rendered mat-icon (read from the DOM, as below).
   * Data: HttpErrorResponse with the status under test.
   */
  it.each([401, 403])(
    'shows the lock icon when the API answers %i',
    async (status) => {
      const { fixture, container, api, vsphere } = await renderWmks();
      api.getVsphereVirtualMachine.mockReturnValue(
        throwError(
          () => new HttpErrorResponse({ status, statusText: 'Denied' }),
        ),
      );

      void vsphere.connect('vm-1');
      fixture.detectChanges();

      expect(container.querySelector('mat-icon')).toHaveAttribute(
        'data-mat-icon-name',
        'ic_lock_outline_black_48px',
      );
    },
  );

  /**
   * Verifies: the "Connecting" message animates within a fixed length instead of growing by '...' every attempt.
   * Interacts with: the component's 5 second retry timer; the rendered progress heading.
   * Data: a running Vm that never gets a ticket; ten retries.
   * Why: fake timers run the 5 second retries.
   */
  it('keeps the connecting message a fixed length', async () => {
    vi.useFakeTimers();
    const { fixture } = await renderWmks({ readOnly: false });

    await vi.advanceTimersByTimeAsync(50000);
    fixture.detectChanges();

    expect(
      screen.getByRole('heading', { name: /^Connecting \.{3,9}$/ }),
    ).toBeInTheDocument();
  });

  /**
   * Verifies: the Vm state VsphereService reports picks the placeholder icon over the console.
   * Interacts with: getVsphereVirtualMachine stub; real VsphereService show* flags; the rendered mat-icon.
   * Data: Vm state under test.
   * Why: MatIconHarness waits for the fixture to stabilise, which the component's 5 second connect interval never lets happen, and the icon is aria-hidden (mat-icon's default; its alt attribute does not apply), so no role query reaches it: it is read from the DOM.
   */
  it.each([
    ['off', 'ic_power_settings_new_black_48px'],
    ['error', 'ic_error_outline_black_48px'],
  ])(
    "shows the placeholder icon for a Vm in state '%s'",
    async (state, icon) => {
      const { fixture, container } = await renderWmks({
        readOnly: false,
        vm: vsphereVm({ state }),
      });
      fixture.detectChanges();
      expect(container.querySelector('mat-icon')).toHaveAttribute(
        'data-mat-icon-name',
        icon,
      );
    },
  );

  /**
   * Verifies: the lock placeholder renders when showLock is set.
   * Interacts with: real VsphereService.showLock; the rendered mat-icon (read from the DOM, as above).
   * Data: showLock set by the test.
   */
  it('shows the lock icon when showLock is set', async () => {
    const { fixture, container, vsphere } = await renderWmks();
    vsphere.showLock = true;
    fixture.detectChanges();
    expect(container.querySelector('mat-icon')).toHaveAttribute(
      'data-mat-icon-name',
      'ic_lock_outline_black_48px',
    );
  });

  /**
   * Verifies: a submitted power-off shows the shutting-down message ahead of the powered-off icon.
   * Interacts with: real VsphereService.powerOff over the powerOffVsphereVirtualMachine stub; showPoweringOff and showPower.
   * Data: Vm state 'off' (showPower); power off answered 'poweroff submitted'.
   */
  it('shows the shutting-down message while powering off', async () => {
    const { fixture, vsphere } = await renderWmks({
      readOnly: false,
      vm: vsphereVm({ state: 'off' }),
    });
    vsphere.powerOff('vm-1');
    fixture.detectChanges();

    expect(vsphere.showPower).toBe(true);
    expect(
      screen.getByRole('heading', { name: 'Shutting Down... Please wait...' }),
    ).toBeInTheDocument();
  });

  /**
   * Verifies: switching Vms and leaving the page both tear the current console down.
   * Interacts with: the vmId input via rerender; ComponentFixture.destroy; real VsphereService.disconnect (spied).
   * Data: vmId 'vm-1' → 'vm-2', then destroy.
   */
  it('disconnects when the Vm changes and on destroy', async () => {
    const { fixture, disconnect, rerender } = await renderWmks({
      readOnly: false,
    });
    disconnect.mockClear();

    await rerender({ inputs: { vmId: 'vm-2' }, partialUpdate: true });
    expect(disconnect).toHaveBeenCalledTimes(1);

    fixture.destroy();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });
});
