/**
 * Copyright 2023 Carnegie Mellon University. All Rights Reserved.
 * Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.
 */

import { Injectable, inject } from '@angular/core';
import { ComnAuthService } from '@cmusei/crucible-common';
import * as signalR from '@microsoft/signalr';
import { BehaviorSubject, Observable } from 'rxjs';
import { BASE_PATH, VmUser } from '../../generated/vm-api';
import { UserService } from '../../state/user/user.service';
import { VsphereService } from '../../state/vsphere/vsphere.service';

@Injectable({
  providedIn: 'root',
})
export class SignalRService {
  private authService = inject(ComnAuthService);
  private vmService = inject(VsphereService);
  private userService = inject(UserService);

  public currentVmUsers$: BehaviorSubject<string[]>;
  private hubConnection: signalR.HubConnection;
  private connectionPromise: Promise<void>;
  private currentVmUsersByGroup = new Map<string, string[]>();

  private userId: string;
  private viewId: string;
  private teamId: string;
  private vmId: string;
  private activeVmId: string;

  private apiUrl: string;

  constructor() {
    const basePath = inject(BASE_PATH);

    this.apiUrl = basePath;
    this.currentVmUsers$ = new BehaviorSubject<string[]>([]);

    this.authService.user$.subscribe(() => {
      this.reconnect();
    });
  }

  public startConnection(): Promise<void> {
    if (this.connectionPromise) {
      return this.connectionPromise;
    }
    this.hubConnection = new signalR.HubConnectionBuilder()
      .withUrl(`${this.apiUrl}/hubs/vm`, {
        accessTokenFactory: () => {
          return this.authService.getAuthorizationToken();
        },
      })
      .withAutomaticReconnect(new RetryPolicy(60, 0, 5))
      .build();

    this.hubConnection.onreconnected(() => {
      this.joinGroups();
    });
    this.hubConnection.onreconnecting(() => {
      this.clearCurrentVmUsers();
    });

    this.addHandlers();
    this.connectionPromise = this.hubConnection.start();
    this.connectionPromise.then(() => this.joinGroups());

    return this.connectionPromise;
  }

  private reconnect() {
    if (this.hubConnection != null) {
      this.clearCurrentVmUsers();
      this.hubConnection.stop().then(() => {
        this.connectionPromise = this.hubConnection.start();
        this.connectionPromise.then(() => this.joinGroups());
      });
    }
  }

  private joinGroups() {
    if (this.userId && this.viewId && this.teamId) {
      this.joinUser(this.userId, this.viewId, this.teamId);
    }

    if (this.vmId) {
      this.joinVm(this.vmId);
    }

    if (this.activeVmId) {
      this.setActiveVirtualMachine(this.activeVmId);
    }
  }

  public joinUser(
    userId: string,
    viewId: string,
    teamId: string,
  ): Promise<VmUser> {
    this.userId = userId;
    this.viewId = viewId;
    this.teamId = teamId;

    return this.startConnection().then(() => {
      return this.hubConnection
        .invoke('JoinUser', userId, viewId, teamId)
        .then((vmUser: VmUser) => {
          const user = { id: vmUser.userId, name: vmUser.username };
          this.userService.add(user);
          this.userService.setActive(user.id);
          this.vmService.setActive(vmUser.activeVmId);
          return vmUser;
        });
    });
  }

  public leaveUser(userId: string, viewId: string) {
    this.userId = null;
    this.viewId = null;

    this.startConnection().then(() => {
      this.hubConnection.invoke('LeaveUser', userId, viewId);
    });
  }

  public joinVm(vmId: string) {
    this.vmId = vmId;
    this.clearCurrentVmUsers();

    this.startConnection().then(() => {
      this.hubConnection.invoke('JoinVm', vmId);
    });
  }

  public leaveVm(vmId: string) {
    this.vmId = null;
    this.clearCurrentVmUsers();

    this.startConnection().then(() => {
      this.hubConnection.invoke('LeaveVm', vmId);
    });
  }

  // Window focus and blur call these whenever they like, including while the hub is reconnecting
  // (say after a VM API restart), when invoke() rejects. The choice is recorded either way, and
  // joinGroups() re-sends the active Vm once the hub is back, so a call made while it is down is
  // skipped rather than surfacing as an unhandled error.
  public setActiveVirtualMachine(vmId: string) {
    this.activeVmId = vmId;
    this.startConnection().then(() =>
      this.invokeWhenConnected('SetActiveVirtualMachine', vmId),
    );
  }

  public unsetActiveVirtualMachine() {
    this.activeVmId = null;
    this.startConnection().then(() =>
      this.invokeWhenConnected('UnsetActiveVirtualMachine'),
    );
  }

  private invokeWhenConnected(
    method: string,
    ...args: unknown[]
  ): Promise<void> {
    if (this.hubConnection.state !== signalR.HubConnectionState.Connected) {
      return Promise.resolve();
    }
    return this.hubConnection.invoke(method, ...args).catch((err) => {
      console.log(`${method} failed`, err);
    });
  }

  private addHandlers() {
    this.addUserHandlers();
    this.addCurrentUsersHandlers();
  }

  private addUserHandlers() {
    this.hubConnection.on('ActiveVirtualMachine', (vmId: string) => {
      this.vmService.setActive(vmId);
    });
  }

  private addCurrentUsersHandlers() {
    this.hubConnection.on(
      'CurrentVirtualMachineUsers',
      (vmId: string, users: string[], groupId?: string) => {
        if (vmId !== this.vmId) {
          return;
        }

        if (!groupId) {
          this.currentVmUsersByGroup.clear();
          this.currentVmUsers$.next(users ?? []);
          return;
        }

        this.currentVmUsersByGroup.set(groupId, users ?? []);
        this.currentVmUsers$.next(
          Array.from(
            new Set(Array.from(this.currentVmUsersByGroup.values()).flat()),
          ),
        );
      },
    );
  }

  private clearCurrentVmUsers() {
    this.currentVmUsersByGroup.clear();
    this.currentVmUsers$.next([]);
  }
}

class RetryPolicy {
  constructor(
    private maxSeconds: number,
    private minJitterSeconds: number,
    private maxJitterSeconds: number,
  ) {}

  nextRetryDelayInMilliseconds(
    retryContext: signalR.RetryContext,
  ): number | null {
    let nextRetrySeconds = Math.pow(2, retryContext.previousRetryCount + 1);

    if (nextRetrySeconds > this.maxSeconds) {
      nextRetrySeconds = this.maxSeconds;
    }

    nextRetrySeconds +=
      Math.floor(
        Math.random() * (this.maxJitterSeconds - this.minJitterSeconds + 1),
      ) + this.minJitterSeconds; // Add Jitter

    return nextRetrySeconds * 1000;
  }
}
