// Copyright 2021 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { Injectable, inject } from '@angular/core';
import * as signalR from '@microsoft/signalr';
import { BehaviorSubject } from 'rxjs';
import { BASE_PATH } from '../../generated/vm-api';
import { NotificationData } from '../../models/notification/notification-model';
import { ComnAuthService } from '@cmusei/crucible-common';

@Injectable()
export class NotificationService {
  private authService = inject(ComnAuthService);

  private hubConnection: signalR.HubConnection;
  private connectionPromise: Promise<void>;

  private vmId: string;
  // The Vm group this connection is in; a new server connection is in none.
  private joinedVmId: string;
  private apiUrl: string;

  public tasksInProgress = new BehaviorSubject<Array<NotificationData>>(
    new Array<NotificationData>(),
  );

  constructor() {
    const basePath = inject(BASE_PATH);

    this.apiUrl = basePath;

    this.authService.user$.subscribe(() => {
      this.reconnect();
    });
  }

  connectToProgressHub(vmId: string) {
    this.vmId = vmId;

    if (this.connectionPromise) {
      this.moveToVmGroup();
      return this.connectionPromise;
    }

    console.log('Starting connection to ProgressHub');
    this.hubConnection = new signalR.HubConnectionBuilder()
      .withUrl(`${this.apiUrl}/hubs/progress`, {
        accessTokenFactory: () => {
          return this.authService.getAuthorizationToken();
        },
      })
      .withAutomaticReconnect(new RetryPolicy(60, 0, 5))
      .build();

    this.hubConnection.on('Progress', (data: [NotificationData]) => {
      this.tasksInProgress.next(data);
    });

    this.hubConnection.on('Complete', (data: [NotificationData]) => {
      this.tasksInProgress.next(data);
    });

    // An automatic reconnect gets a new server connection with no groups.
    this.hubConnection.onreconnected(() => {
      this.joinGroups();
    });

    this.connectionPromise = this.hubConnection.start();
    this.connectionPromise
      .then(() => {
        this.joinGroups();
      })
      .catch(() => {
        console.log(
          'Error while establishing Progress connection with the VM Console API.',
        );
        throw new Error(
          'Error while establishing Progress connection with the VM Console API.',
        );
      });

    return this.connectionPromise;
  }

  /** Switches a started connection to the current Vm's group; a pending start joins it itself. */
  private moveToVmGroup() {
    if (
      this.hubConnection?.state !== signalR.HubConnectionState.Connected ||
      this.joinedVmId === this.vmId
    ) {
      return;
    }
    if (this.joinedVmId) {
      this.hubConnection
        .invoke('Leave', this.joinedVmId)
        .catch(() =>
          console.log('Could not leave the previous VM progress group'),
        );
    }
    this.joinGroups();
  }

  private joinGroups() {
    const vmId = this.vmId;
    this.joinedVmId = vmId;
    if (vmId) {
      this.hubConnection
        .invoke('Join', vmId)
        .then(() => console.log('Progress connection started'))
        .catch(() => {
          // Forget the failed join so the next call for this Vm retries it.
          if (this.joinedVmId === vmId) {
            this.joinedVmId = undefined;
          }
          console.log('Could not join the Vm progress group');
        });
    }
  }

  private reconnect() {
    if (this.hubConnection != null) {
      this.hubConnection.stop().then(() => {
        this.connectionPromise = this.hubConnection.start();
        this.connectionPromise.then(() => this.joinGroups());
      });
    }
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
