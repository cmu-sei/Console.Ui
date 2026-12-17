/**
 * Copyright 2021 Carnegie Mellon University. All Rights Reserved.
 * Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.
 */

import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { BehaviorSubject, interval, Observable, Subscription } from 'rxjs';
import { filter, map, startWith, take, takeWhile, tap } from 'rxjs/operators';
import {
  BASE_PATH,
  ChangeVsphereVirtualMachineNetwork,
  MountVsphereIso,
  RevertToVsphereVirtualMachineSnapshot,
  SetVsphereVirtualMachineResolution,
  ValidateVsphereVirtualMachineCredentials,
  VmSnapshot,
  VsphereService as ApiVsphereService,
  VsphereVirtualMachine,
} from '../../generated/vm-api';
import { IsoResult } from '../../models/vm/iso-result';
import { UploadConfig, WmksConsoleClient } from '../../models/vm/wmks-client';
import {
  VirtualMachineToolsStatus,
  VmResolution,
} from '../../models/vm/vm-model';
import { VmStore } from './vsphere.store';
import { ComnSettingsService } from '@cmusei/crucible-common';
import { VmService } from '../vm/vm.service';
import { UserPermissionsService } from '../../services/user-permissions/user-permissions.service';
import { patchWmksLockKeys } from '../../shims/vmware-wmks.shim';

declare var WMKS: any; // needed to check values

@Injectable({ providedIn: 'root' })
export class VsphereService {
  private http = inject(HttpClient);
  private vsphereService = inject(ApiVsphereService);
  private vmStore = inject(VmStore);
  settingsService = inject(ComnSettingsService);
  private vmService = inject(VmService);
  private userPermissionsService = inject(UserPermissionsService);

  public wmks: WmksConsoleClient | null = null;
  // A signal, so computed state over the model follows connect(), Mount ISO and
  // Network Cards replacing it.
  private readonly modelState = signal<VsphereVirtualMachine>({});
  get model(): VsphereVirtualMachine {
    return this.modelState();
  }
  set model(model: VsphereVirtualMachine) {
    this.modelState.set(model);
  }
  public showLoading = true;
  public showPower = false;
  public showPoweringOff = false;
  public showError = false;
  public showLock = false;
  /** HTTP status of the last failed connect() Vm request; null once one succeeds. */
  public connectErrorStatus: number | null = null;
  public uploadConfig: UploadConfig = {
    username: '',
    password: '',
    filepath: '',
  };

  public vmClipBoard = new BehaviorSubject<string>('');
  public vmResolution = new BehaviorSubject<VmResolution>({
    width: 1024,
    height: 768,
  });

  private connectedSubject = new BehaviorSubject<boolean>(false);

  public connectionStatus$ = this.connectedSubject.asObservable().pipe(
    map((x) => {
      return { connected: x };
    }),
  );
  public connected$ = this.connectedSubject.asObservable().pipe(
    filter((x) => x),
    map(() => true),
  );
  public disconnected$ = this.connectedSubject.asObservable().pipe(
    filter((x) => !x),
    map(() => true),
  );

  private apiUrl: string;
  // The connect() Vm request still waiting on the API, if any.
  private connectSubscription: Subscription | null = null;
  // Polls VMware Tools status while the console is connected.
  private toolsPollSubscription: Subscription | null = null;
  private readOnlyObserver: MutationObserver | null = null;
  private readOnlyCanvas: HTMLElement | null = null;
  // A read-only choice made while a connect is waiting on the Vm reply.
  private requestedReadOnly: boolean | null = null;
  private pointerEvents;
  private tabIndex;

  constructor() {
    const basePath = inject(BASE_PATH);

    this.apiUrl = basePath;

    // Applied in subscribe() rather than tap(): an error thrown from a next
    // callback is reported without ending the subscription, so one failure
    // can't stop later read-only changes from reaching the canvas.
    this.userPermissionsService.readOnly$.subscribe((readOnly) => {
      this.requestedReadOnly = readOnly;
      this.setReadOnly(readOnly);
    });
  }

  add(vm: VsphereVirtualMachine) {
    this.vmStore.add(vm);
  }

  update(id, vm: Partial<VsphereVirtualMachine>) {
    this.vmStore.update(id, vm);
  }

  remove(id: string) {
    this.vmStore.remove(id);
  }

  setActive(id: string) {
    this.vmStore.setActive(id);
  }

  public getVm(id: string): Observable<VsphereVirtualMachine> {
    return this.vsphereService
      .getVsphereVirtualMachine(id)
      .pipe(tap((vm) => this.vmStore.upsert(id, vm)));
  }

  public sendPowerOn(id: string) {
    return this.vsphereService.powerOnVsphereVirtualMachine(id);
  }

  public sendPowerOff(id: string) {
    return this.vsphereService.powerOffVsphereVirtualMachine(id);
  }

  public sendReboot(id: string) {
    return this.vsphereService.rebootVsphereVirtualMachine(id);
  }

  public sendShutdownOS(id: string) {
    return this.vsphereService.shutdownVsphereVirtualMachine(id);
  }

  public checkForVmTools(id: string) {
    return this.vsphereService
      .getVsphereVirtualMachineToolsStatus(id)
      .pipe(tap((x) => this.vmStore.update(id, { vmToolsStatus: x })));
  }

  public verifyCredentials(id: string) {
    const data: ValidateVsphereVirtualMachineCredentials = {
      username: this.uploadConfig.username,
      password: this.uploadConfig.password,
      filePath: this.uploadConfig.filepath,
    };

    return this.vsphereService.validateVsphereVirtualMachineCredentials(
      id,
      data,
    );
  }

  public sendFileToVm(id: string, files: FileList) {
    const formData: FormData = new FormData();
    formData.append('username', this.uploadConfig.username);
    formData.append('password', this.uploadConfig.password);
    formData.append('filepath', this.uploadConfig.filepath);
    for (let i = 0; i < files.length; i++) {
      formData.append(files[i].name, files[i]);
    }
    console.log('sending ' + files.length.toString() + ' files to the api');
    return this.http.post(
      `${this.apiUrl}/api/vms/vsphere/${id}/actions/upload-file`,
      formData,
    );
  }

  public getVmFileUrl(id: string, filePath: string) {
    return this.vsphereService.getFileUrlVsphereVirtualMachine(id, {
      filePath: filePath,
      username: this.uploadConfig.username,
      password: this.uploadConfig.password,
    });
  }

  public changeNic(id: string, adapter: string, nic: string) {
    const data: ChangeVsphereVirtualMachineNetwork = {
      adapter: adapter,
      network: nic,
    };
    return this.vsphereService.changeVsphereVirtualMachineNetwork(id, data);
  }

  public async connect(id: string, readOnly: boolean) {
    if (this.connectSubscription && !this.connectSubscription.closed) {
      // The console page retries every 5 seconds; a slow API must not get a
      // second request, which would create a second WMKS client.
      console.log('A connection attempt is already in progress');
      return;
    }
    console.log('Attempting to connect to vm');
    // Only a choice made after this point overrides the one passed in.
    this.requestedReadOnly = null;

    this.connectSubscription = this.getVm(id)
      .pipe(take(1))
      .subscribe(
        (model) => {
          this.model = model;
          this.connectErrorStatus = null;
          this.showLock = false;

          // console.log('got vm model');
          if (model.state === 'error') {
            console.log('could not get power state');
            this.showError = true;
            this.showPower = false;
            this.showPoweringOff = false;
            this.showLoading = false;
            return;
          } else if (model.state === 'off') {
            this.showError = false;
            this.showPower = true;
            this.showPoweringOff = false;
            this.showLoading = false;
            // console.log('vm is off');
            return;
          } else if (model.state === '') {
            this.showError = false;
            this.showPower = false;
            this.showPoweringOff = false;
            this.showLoading = true;
            // console.log('vm is off');
            return;
          } else if (model.state === 'on') {
            this.showError = false;
            this.showPower = false;
            this.showPoweringOff = false;
            this.showLoading = true;
            // console.log('vm is on');
          }

          if (this.model.ticket) {
            this.CreateWmks();
            this.setReadOnly(this.requestedReadOnly ?? readOnly);
            const state = this.wmks.getConnectionState();
            if (state === WMKS.CONST.ConnectionState.DISCONNECTED) {
              // console.log('connecting to ' + this.model.ticket);
              this.wmks.connect(this.model.ticket);
            }
            // ticket is one time use so unset it
            this.model.ticket = null;
            this.showLoading = false;
          }
        },
        (error) => {
          this.model.name = 'Virtual Machine';
          this.model.id = id; // make sure that we dont lose the id
          this.model.state = error.message;
          this.connectErrorStatus =
            error instanceof HttpErrorResponse ? error.status : null;
          this.showLock =
            this.connectErrorStatus === 401 || this.connectErrorStatus === 403;
          // The template shows the first flag that is set; an earlier
          // attempt's power or error icon would hide this failure.
          this.showPower = false;
          this.showPoweringOff = false;
          // Status 0 and 401/403 have their own message or icon; any other
          // failure (404, 500, ...) gets the error icon.
          this.showError = this.connectErrorStatus !== 0 && !this.showLock;
        },
      );
  }

  public setReadOnly(value: boolean) {
    const elem = document.getElementById('mainCanvas');

    if (!value) {
      this.releaseReadOnlyCanvas();
      return;
    }

    // No console yet: connect() applies read-only once the canvas exists.
    // Already read-only: re-saving would record the blocked values as the
    // ones to restore.
    if (!elem || elem === this.readOnlyCanvas) {
      return;
    }

    // WMKS renders a new canvas on every connect; let go of the old one.
    this.releaseReadOnlyCanvas();

    this.pointerEvents = elem.style.pointerEvents;
    this.tabIndex = elem.tabIndex;

    elem.style.pointerEvents = 'none';
    elem.tabIndex = -1;

    // WMKS listens for keys on its container, so a canvas (or anything else
    // in the console) that already has focus keeps sending them; drop it.
    const consoleElem = elem.closest('#wmksContainer') ?? elem;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && consoleElem.contains(focused)) {
      focused.blur();
    }

    this.readOnlyCanvas = elem;
    this.readOnlyObserver = new MutationObserver((mutations) => {
      mutations.forEach((m) => {
        if (
          m.attributeName === 'style' &&
          elem.style.pointerEvents !== 'none'
        ) {
          elem.style.pointerEvents = 'none';
        } else if (m.attributeName === 'tabindex' && elem.tabIndex !== -1) {
          elem.tabIndex = -1;
        }
      });
    });

    this.readOnlyObserver.observe(elem, {
      attributes: true,
      attributeFilter: ['style', 'tabindex'],
    });
  }

  private releaseReadOnlyCanvas() {
    this.readOnlyObserver?.disconnect();
    this.readOnlyObserver = null;

    const canvas = this.readOnlyCanvas;
    this.readOnlyCanvas = null;
    if (canvas?.isConnected) {
      canvas.style.pointerEvents = this.pointerEvents;
      canvas.tabIndex = this.tabIndex;
    }
  }

  public CreateWmks() {
    this.wmks = WMKS.createWMKS('wmksContainer', {
      changeResolution: this.model.isOwner,
      rescale: true,
      position: WMKS.CONST.Position.CENTER,
      retryConnectionInterval:
        this.settingsService.settings.WMKS.RetryConnectionInterval,
    });

    this.wmks.register(
      WMKS.CONST.Events.CONNECTION_STATE_CHANGE,
      (event: any, data: any) => {
        console.log('Connection State:  ' + data.state);
        if (data.state === WMKS.CONST.ConnectionState.CONNECTED) {
          // console.log('connection state change : connected');
          this.showLoading = false;
          this.showPower = false;
          this.showPoweringOff = false;
          this.showError = false;
          this.showLock = false;
          this.model.vmToolsStatus = VirtualMachineToolsStatus.toolsNotRunning;
          this.connectedSubject.next(true);

          // SDK 2.2.0 never forwards Caps Lock / Num Lock / Scroll Lock keypresses to the guest. The
          // keyboard manager doesn't exist until the client has connected, so patch it here.
          switch (patchWmksLockKeys(this.wmks)) {
            case 'applied':
              console.log('Applied the WMKS lock-key workaround.');
              break;
            case 'not-needed':
              console.log(
                "This WMKS build doesn't need the lock-key workaround.",
              );
              break;
            case 'failed':
              console.warn(
                "Couldn't apply the WMKS lock-key workaround; the guest won't see Caps/Num/Scroll Lock keypresses.",
              );
              break;
          }

          this.toolsPollSubscription?.unsubscribe();
          this.toolsPollSubscription = interval(10000)
            .pipe(
              startWith(0),
              takeWhile(
                () =>
                  this.model.vmToolsStatus ===
                  VirtualMachineToolsStatus.toolsNotRunning,
              ),
            )
            .subscribe(() => {
              this.checkForVmTools(this.model.id)
                .pipe(take(1))
                .subscribe((val) => {
                  this.model.vmToolsStatus = val as VirtualMachineToolsStatus;
                });
            });
        } else if (data.state === WMKS.CONST.ConnectionState.CONNECTING) {
          // console.log('connection state change : connecting');
          this.showLoading = true;
          this.showPower = false;
          this.showPoweringOff = false;
          this.showError = false;
          this.showLock = false;
        } else if (data.state === WMKS.CONST.ConnectionState.DISCONNECTED) {
          this.disconnect();
          this.showPoweringOff = false;
          this.showError = false;
          this.showLock = false;
          this.connectedSubject.next(false);
          console.log('disconnect complete');
        }
      },
    );

    // Register the COPY event from the VM.
    this.wmks.register(WMKS.CONST.Events.COPY, (event: any, data: string) => {
      if (data) {
        this.vmClipBoard.next(data);
      }
    });
  }

  public powerOn(id: string) {
    this.sendPowerOn(id).subscribe(
      (response) => {
        // console.log(response);
        if (response === 'poweron submitted') {
          console.log('poweron submitted');
        } else if (response === 'already on') {
          console.log('already powered on');
        } else if (response === 'poweron error') {
          console.log('poweron error received');
        }
      },
      () => {
        console.log('error sending poweron console API');
      },
    );
  }

  public powerOff(id: string) {
    this.sendPowerOff(id).subscribe(
      (response) => {
        if (response === 'poweroff submitted') {
          this.showPoweringOff = true;
        } else if (response === 'already off') {
        } else if (response === 'poweroff error') {
          console.log('poweroff error received');
        }
      },
      () => {
        console.log('error sending poweroff to console API');
      },
    );
  }

  public reBoot(id: string) {
    // console.log('reboot requested');
    this.sendReboot(id).subscribe(
      () => {
        // console.log(response);
      },
      () => {
        console.log('error sending reboot to console API');
        this.model.ticket = null;
      },
    );
  }

  public shutdownOS(id: string) {
    this.sendShutdownOS(id).subscribe(
      (response) => {
        console.log(response);
      },
      () => {
        console.log('error sending reboot to console API');
        this.model.ticket = null;
      },
    );
  }

  public revert(id: string) {
    return this.vsphereService.revertVsphereVirtualMachine(id);
  }

  public getSnapshots(id: string): Observable<VmSnapshot[]> {
    return this.vsphereService.getVsphereVirtualMachineSnapshots(
      id,
    ) as Observable<VmSnapshot[]>;
  }

  public revertToSnapshot(id: string, snapshotId: string) {
    const data: RevertToVsphereVirtualMachineSnapshot = { snapshotId };
    return this.vsphereService.revertToVsphereVirtualMachineSnapshot(id, data);
  }

  public getIsos(id: string): Observable<IsoResult[]> {
    return this.vsphereService.getVsphereVirtualMachineIsos(id) as Observable<
      IsoResult[]
    >;
  }

  public mountIso(id: string, iso: string) {
    const data: MountVsphereIso = { iso: iso };
    return this.vsphereService.mountVsphereVirtualMachineIso(id, data);
  }

  public setResolution(id: string, resolution: VmResolution) {
    const data: SetVsphereVirtualMachineResolution = {
      height: resolution.height,
      width: resolution.width,
    };
    return this.vsphereService.setVsphereVirtualMachineResolution(id, data);
  }

  public disconnect() {
    // A reply for the console being torn down must not create a client.
    this.connectSubscription?.unsubscribe();
    this.connectSubscription = null;
    this.toolsPollSubscription?.unsubscribe();
    this.toolsPollSubscription = null;
    // Per-attempt state: the next Vm shouldn't inherit this one's failure.
    this.connectErrorStatus = null;
    this.showLock = false;
    this.showError = false;

    if (this.wmks != null) {
      this.wmks.unregister();
      this.wmks.disconnect();
      this.wmks.destroy();
      this.wmks = null;
    }

    this.connectedSubject.next(false);
  }
}
