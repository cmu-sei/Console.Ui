// Copyright 2021 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  Input,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
} from '@angular/core';
import { interval, Subscription } from 'rxjs';
import { repeat, startWith, takeUntil, takeWhile } from 'rxjs/operators';
import { VmResolution } from '../../models/vm/vm-model';
import { VsphereService } from '../../state/vsphere/vsphere.service';
import { MatIcon } from '@angular/material/icon';
import { AsyncPipe } from '@angular/common';

declare var WMKS: any; // needed to check values

@Component({
  selector: 'app-wmks',
  templateUrl: './wmks.component.html',
  styleUrls: ['./wmks.component.scss'],
  imports: [MatIcon, AsyncPipe],
  changeDetection: ChangeDetectionStrategy.Default,
})
export class WmksComponent implements OnInit, OnDestroy {
  vmService = inject(VsphereService);
  private readonly changeDetector = inject(ChangeDetectorRef);

  @Input() readOnly: boolean;

  @Input() set vmId(value: string) {
    this.setVmId(value);
  }

  get vmId(): string {
    return this._vmId;
  }

  _vmId: string;
  connectTimerSubscription: Subscription;

  @ViewChild('wmksContainer') wmksContainer: ElementRef;

  public progressMessage = 'Connecting ...';
  private connectingTicks = 0;
  public showWmks = true;

  ngOnInit(): void {
    // This interval will fire every 5 seconds
    const connectTimer$ = interval(5000).pipe(
      startWith(0),
      takeUntil(this.vmService.connected$),
      repeat({ delay: () => this.vmService.disconnected$ }),
    );

    this.connectTimerSubscription = connectTimer$.subscribe(() => {
      if (this.readOnly != null) {
        this.checkConnected();
      }
    });
  }

  ngOnDestroy(): void {
    if (this.connectTimerSubscription != null) {
      this.connectTimerSubscription.unsubscribe();
    }

    this.vmService.disconnect();
  }

  private setVmId(value: string) {
    if (this.connectTimerSubscription != null) {
      this.connectTimerSubscription.unsubscribe();
    }

    this._vmId = value;
    this.vmService.disconnect();
  }

  private checkConnected() {
    if (!this.vmService.wmks) {
      // The message reflects the previous attempt; connect() is asynchronous.
      if (this.vmService.connectErrorStatus === 0) {
        this.progressMessage = 'The VM Console API is currently not reachable.';
      } else {
        this.connectingTicks = (this.connectingTicks % 3) + 1;
        this.progressMessage =
          'Connecting ' + '...'.repeat(this.connectingTicks);
      }
      // The console page above is OnPush, and this timer is the only thing that
      // changes the message, so mark the view or the screen keeps the old one.
      this.changeDetector.markForCheck();
      this.vmService.connect(this.vmId, this.readOnly);
      console.log('The vm state is ' + this.vmService.model.state);
    } else {
      console.log('Connected');
      this.progressMessage = 'Connecting ...';
      this.changeDetector.markForCheck();
      let state = this.vmService.wmks.getConnectionState();
      console.log('state=' + state);

      if (state === WMKS.CONST.ConnectionState.DISCONNECTED) {
        this.vmService.connect(this.vmId, this.readOnly);
        state = this.vmService.wmks.getConnectionState();
      }

      if (state === WMKS.CONST.ConnectionState.CONNECTED) {
        this.onResize();
      }
    }
  }

  @HostListener('window:resize')
  onResize() {
    if (this.wmksContainer != null) {
      const vmContainerRes = {
        width: this.wmksContainer.nativeElement.offsetWidth,
        height: this.wmksContainer.nativeElement.offsetHeight,
      } as VmResolution;

      this.vmService.vmResolution.next(vmContainerRes);

      if (this.vmService.wmks) {
        this.vmService.wmks.updateScreen();
      }
    }
  }
}
