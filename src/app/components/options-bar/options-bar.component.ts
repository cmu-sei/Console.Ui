// Copyright 2023 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  computed,
  DoCheck,
  OnDestroy,
  OnInit,
  Pipe,
  PipeTransform,
  signal,
  inject,
  input,
} from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ActivatedRoute } from '@angular/router';
import {
  ComnAuthQuery,
  ComnAuthService,
  ComnSettingsService,
  CrucibleDialogService,
  Theme,
} from '@cmusei/crucible-common';
import { Observable, of, Subject } from 'rxjs';
import {
  catchError,
  filter,
  finalize,
  switchMap,
  take,
  takeUntil,
  tap,
} from 'rxjs/operators';
import {
  AppSystemPermission,
  AppViewPermission,
  VsphereVirtualMachine,
  VmSnapshot,
} from '../../generated/vm-api';
import { NotificationData } from '../../models/notification/notification-model';
import { IsoResult } from '../../models/vm/iso-result';
import {
  VirtualMachineToolsStatus,
  VmModel,
  VmResolution,
} from '../../models/vm/vm-model';
import { DialogService } from '../../services/dialog/dialog.service';
import { NotificationService } from '../../services/notification/notification.service';
import { SignalRService } from '../../services/signalr/signalr.service';
import { VsphereService } from '../../state/vsphere/vsphere.service';
import { AsyncPipe } from '@angular/common';
import { MatIcon } from '@angular/material/icon';
import { MatMenuTrigger, MatMenu, MatMenuItem } from '@angular/material/menu';
import { MatButton, MatIconButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import {
  MatSlideToggleChange,
  MatSlideToggleModule,
} from '@angular/material/slide-toggle';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { VmService } from '../../state/vm/vm.service';
import { UserPermissionsService } from '../../services/user-permissions/user-permissions.service';
import { MatLabel } from '@angular/material/form-field';
import { inIframe } from '../../utils/console-helpers';
import {
  COPY_WRITE_BLOCKED_MESSAGE,
  CTRL_ALT_DEL_TOOLTIP,
  TEXT_TOOLTIP,
  VSPHERE_COPY_NO_TOOLS_TOOLTIP,
  VSPHERE_COPY_TOOLS_STOPPED_TOOLTIP,
  VSPHERE_COPY_TOOLTIP,
  VSPHERE_PASTE_DISABLED_TOOLTIP,
  VSPHERE_TOOLBAR_COPY_NO_TOOLS_NOTE,
  VSPHERE_TOOLBAR_COPY_TOOLS_STOPPED_NOTE,
  VSPHERE_TOOLBAR_COPY_TOOLTIP,
  VSPHERE_TOOLBAR_PASTE_TOOLTIP,
} from '../../utils/console-tooltips';

declare var WMKS: any; // needed to check values
const MAX_COPY_RETRIES = 1;

// Why VMware Tools can't answer a copy, keyed by the status that rules it out.
const COPY_DISABLED_BY_TOOLS: Partial<
  Record<VirtualMachineToolsStatus, string>
> = {
  [VirtualMachineToolsStatus.toolsNotInstalled]: VSPHERE_COPY_NO_TOOLS_TOOLTIP,
  [VirtualMachineToolsStatus.toolsNotRunning]:
    VSPHERE_COPY_TOOLS_STOPPED_TOOLTIP,
};
const TOOLBAR_COPY_TOOLS_NOTE: Partial<
  Record<VirtualMachineToolsStatus, string>
> = {
  [VirtualMachineToolsStatus.toolsNotInstalled]:
    VSPHERE_TOOLBAR_COPY_NO_TOOLS_NOTE,
  [VirtualMachineToolsStatus.toolsNotRunning]:
    VSPHERE_TOOLBAR_COPY_TOOLS_STOPPED_NOTE,
};

/** The WMKS client calls this component makes; the WMKS SDK ships no types. */
interface WmksConsole {
  isFullScreen(): boolean;
  canFullScreen(): boolean;
  enterFullScreen(): void;
  sendInputString(text: string): void;
}

/** The VM credentials the console sends with file transfers. */
interface UploadConfig {
  username: string;
  password: string;
  filepath: string;
}

/** The ProblemDetails title of an API error, if its body is one. */
function problemTitle(error: HttpErrorResponse): string | undefined {
  const body = error.error as { title?: unknown } | null | undefined;
  const title = body?.title;
  return typeof title === 'string' ? title : undefined;
}

@Pipe({
  name: 'keys',
  standalone: true,
})
export class KeysPipe implements PipeTransform {
  transform(value, args: string[]): any {
    const keys = [];
    for (const key of Object.keys(value)) {
      keys.push({ key: key, value: value[key] });
    }
    return keys;
  }
}
@Component({
  selector: 'app-options-bar',
  templateUrl: './options-bar.component.html',
  styleUrls: ['./options-bar.component.scss'],
  standalone: true,
  imports: [
    MatIconButton,
    MatButton,
    MatMenuTrigger,
    MatIcon,
    MatMenu,
    MatMenuItem,
    MatSlideToggleModule,
    MatLabel,
    MatTooltip,
    AsyncPipe,
    ReactiveFormsModule,
  ],
})
export class OptionsBarComponent implements OnInit, DoCheck, OnDestroy {
  vsphereService = inject(VsphereService);
  settingsService = inject(ComnSettingsService);
  private dialogService = inject(DialogService);
  private crucibleDialogService = inject(CrucibleDialogService);
  private notificationService = inject(NotificationService);
  private route = inject(ActivatedRoute);
  private snackBar = inject(MatSnackBar);
  private signalrService = inject(SignalRService);
  private vmService = inject(VmService);
  private userPermissionsService = inject(UserPermissionsService);
  private authService = inject(ComnAuthService);
  private authQuery = inject(ComnAuthQuery);

  readonly vm = input<VsphereVirtualMachine>(undefined);
  readonly vmId = input<string>(undefined);
  readonly readOnly = input<boolean>(undefined);
  readonly allowReadOnlyToggle = input<boolean>(undefined);

  opened = false;

  // we could check permissions in api and set this value
  powerOptions = true;
  uploadEnabled = false;
  uploading = false;
  retrievingIsos = false;
  tasksInProgress: NotificationData[] = [];
  inFrame: boolean;
  clipBoardText: string;
  virtualMachineToolsStatus: any;
  currentVmContainerResolution: VmResolution;
  vmResolutionsOptions: VmResolution[];
  showConnectedUsers = false;
  currentVmUsers$: Observable<string[]>;

  private copyTryCount: number;
  // Whether the copy in progress came from the toolbar, whose fallback shows the text for a manual
  // copy when the browser won't take it. The Clipboard menu's Copy reports the failure instead.
  private copyShowsTextIfBlocked = true;

  readonly ctrlAltDelTooltip = CTRL_ALT_DEL_TOOLTIP;
  readonly textTooltip = TEXT_TOOLTIP;
  readonly pasteDisabledTooltip = VSPHERE_PASTE_DISABLED_TOOLTIP;
  readonly toolbarPasteTooltip = VSPHERE_TOOLBAR_PASTE_TOOLTIP;

  // The last credentials the API accepted; restored when the dialog is cancelled.
  private verifiedUploadConfig: UploadConfig | null = null;
  private credentialAttempt = 0;
  private destroy$ = new Subject();

  canDownloadVmFiles$ = this.userPermissionsService.can(
    null,
    AppViewPermission.DownloadVmFiles,
    AppSystemPermission.DownloadVmFiles,
  );
  canUploadVmFiles$ = this.userPermissionsService.can(
    null,
    AppViewPermission.UploadVmFiles,
    AppSystemPermission.UploadVmFiles,
  );
  canRevertSnapshots$ = this.userPermissionsService.can(
    null,
    AppViewPermission.RevertVms,
    AppSystemPermission.RevertVms,
  );

  private readonly refreshNetworks = signal(0); // remove after refactoring to signals everywhere
  // The model the network list was last built from.
  private networksModel: VsphereVirtualMachine;

  readonly availableNetworksSorted = computed(() => {
    this.refreshNetworks();

    const all = this.vsphereService.model.networkCards.availableNetworks;
    const current = this.vsphereService.model.networkCards.currentNetworks;
    const readOnlySet = new Set(
      this.vsphereService.model.networkCards.readOnlyNetworks || [],
    );

    return Object.entries(current).map(([adapterKey, currentRef]) => {
      const entries = Object.entries(all).map(([ref, name]) => ({
        ref,
        name,
        readOnly: readOnlySet.has(ref),
      }));
      const currentEntry = entries.find((e) => e.ref === currentRef);
      const others = entries.filter((e) => e.ref !== currentRef && !e.readOnly);
      const sorted = currentEntry ? [currentEntry, ...others] : others;
      return { key: adapterKey, sorted };
    });
  });

  theme$ = this.authQuery.userTheme$;

  ngOnInit() {
    this.vmResolutionsOptions = [
      { width: 1600, height: 1200 } as VmResolution,
      { width: 1024, height: 768 } as VmResolution,
      { width: 800, height: 600 } as VmResolution,
    ];

    this.currentVmUsers$ = this.signalrService.currentVmUsers$.asObservable();
    this.virtualMachineToolsStatus = VirtualMachineToolsStatus;
    this.clipBoardText = '';
    this.copyTryCount = 0;
    this.showConnectedUsers = true;

    this.notificationService.tasksInProgress
      .pipe(takeUntil(this.destroy$))
      .subscribe((data) => {
        if (!!data && data.length > 0) {
          this.tasksInProgress = <Array<NotificationData>>data;
        }
      });
    this.notificationService.connectToProgressHub(this.vmId());

    this.inFrame = inIframe();

    this.vsphereService.vmClipBoard
      .pipe(takeUntil(this.destroy$))
      .subscribe((data) => {
        if (data !== '') {
          this.clipBoardText = data;
          this.writeToClipboard(this.clipBoardText);
          this.copyTryCount = 0;
        }
      });

    this.vsphereService.vmResolution
      .pipe(takeUntil(this.destroy$))
      .subscribe((res) => (this.currentVmContainerResolution = res));
  }

  ngDoCheck() {
    // VsphereService.model is a plain field that connect(), Mount ISO and
    // Network Cards replace, so check for a new one on every change detection.
    if (this.vsphereService.model !== this.networksModel) {
      this.networksModel = this.vsphereService.model;
      this.refreshNetworks.update((v) => v + 1);
    }
  }

  ngOnDestroy() {
    this.destroy$.next(null);
    this.destroy$.complete();
  }

  openInTab() {
    window.open(window.location.href);
  }

  fullscreen() {
    const wmks = this.vsphereService.wmks as WmksConsole | null | undefined;
    if (!wmks) {
      console.log('no console to show fullscreen');
    } else if (wmks.isFullScreen()) {
      // console.log('browser is fullscreen');
    } else if (wmks.canFullScreen()) {
      // console.log('attempting fullscreen');
      wmks.enterFullScreen();
    } else {
      console.log('cannot do fullscreen');
    }
  }

  private networkFilterControls = new Map<string, FormControl<string>>();

  getNetworkFilterControl(adapterKey: string): FormControl<string> {
    if (!this.networkFilterControls.has(adapterKey)) {
      this.networkFilterControls.set(adapterKey, new FormControl(''));
    }
    return this.networkFilterControls.get(adapterKey)!;
  }

  filteredNetworks(
    adapterKey: string,
    networks: { ref: string; name: string; readOnly: boolean }[],
  ): { ref: string; name: string; readOnly: boolean }[] {
    const filterValue = (
      this.getNetworkFilterControl(adapterKey).value || ''
    ).toLowerCase();
    if (!filterValue) {
      return networks;
    }
    return networks.filter((n) => n.name.toLowerCase().includes(filterValue));
  }

  resetNetworkFilter(adapterKey: string) {
    const ctrl = this.networkFilterControls.get(adapterKey);
    if (ctrl) {
      ctrl.setValue('');
    }
  }

  changeNic(adapter: string, networkRef: string) {
    const currentRef =
      this.vsphereService.model.networkCards.currentNetworks[adapter];
    const readOnlySet = new Set(
      this.vsphereService.model.networkCards.readOnlyNetworks || [],
    );

    const performChange = () => {
      this.vsphereService
        .changeNic(this.vmId(), adapter, networkRef)
        .subscribe((model: VmModel) => {
          this.vsphereService.model = model;
        });
    };

    if (readOnlySet.has(currentRef)) {
      const currentName =
        this.vsphereService.model.networkCards.availableNetworks[currentRef] ??
        currentRef;

      this.crucibleDialogService
        .confirm({
          title: 'Confirm Network Change',
          message: `You are currently on "${currentName}", which is not in your allowed network list. If you switch away, you will not be able to switch back. Do you want to continue?`,
          confirmText: 'Confirm',
          cancelText: 'Cancel',
        })
        .afterClosed()
        .pipe(
          take(1),
          filter((confirmed) => confirmed === true),
        )
        .subscribe(() => performChange());
    } else {
      performChange();
    }
  }

  cad() {
    console.log('sending CAD');
    this.vsphereService.wmks?.sendCAD();
  }

  enableCopyPaste() {
    const data = 'enable copy paste at ' + Date.now().toString();
    const event = (e: ClipboardEvent) => {
      e.clipboardData.setData('text/plain', data);
      e.preventDefault();
      document.removeEventListener('copy', event);
    };
    document.addEventListener('copy', event);
    document.execCommand('copy');
    console.log('enabled copy paste');
  }

  sendInputString() {
    this.dialogService
      .sendText('Enter Text to Send')
      .subscribe((enteredText) => {
        if (enteredText?.textToSend) {
          this.paste(enteredText.textToSend, enteredText.timeout);
        }
      });
  }

  disconnect() {
    console.log('disconnect requested');
    this.vsphereService.disconnect();
  }

  reconnect() {
    console.log('reconnect requested');
    this.disconnect();
    this.connect();
  }

  connect() {
    console.log('connect requested');
    this.vsphereService.connect(this.vmId(), this.readOnly());
  }

  poweron() {
    console.log('poweron requested');
    this.vsphereService.powerOn(this.vmId());
  }

  poweroff() {
    console.log('poweroff requested');
    this.vsphereService.powerOff(this.vmId());
  }

  reboot() {
    console.log('reboot requested');
    this.vsphereService.reBoot(this.vmId());
  }

  shutdownOS() {
    console.log('shutdown OS requested');
    this.vsphereService.shutdownOS(this.vmId());
  }

  selectAndRevertSnapshot() {
    console.log('select snapshot requested');
    this.vsphereService
      .getSnapshots(this.vmId())
      .pipe(
        take(1),
        switchMap((snapshots) => this.dialogService.selectSnapshot(snapshots)),
        filter((selected): selected is VmSnapshot => !!selected),
        switchMap((selected) =>
          this.vsphereService.revertToSnapshot(this.vmId(), selected.id),
        ),
        tap(() => this.showMessage('Revert VM', 'Revert Successful')),
        catchError((error) => {
          this.showMessage('Revert VM', 'Revert Failed');
          return of(error);
        }),
      )
      .subscribe();
  }

  enableFileUpload(title) {
    // Verification results from an earlier dialog are stale from here on.
    const attempt = ++this.credentialAttempt;
    this.vsphereService.uploadConfig.username = '';
    this.vsphereService.uploadConfig.password = '';
    this.vsphereService.uploadConfig.filepath = '';
    if (
      this.vsphereService.model.vmToolsStatus !==
        VirtualMachineToolsStatus.toolsOk &&
      this.vsphereService.model.vmToolsStatus !==
        VirtualMachineToolsStatus.toolsOld
    ) {
      this.showMessage('Alert!', 'Action requires VMware Tools to be running!');
      this.uploadEnabled = false;
      return;
    }
    // get new credentials and upload path
    this.dialogService.getFileUploadInfo(title).subscribe((enteredInfo) => {
      if (!enteredInfo?.username) {
        this.restoreVerifiedCredentials();
        return;
      }
      this.vsphereService.uploadConfig.username = enteredInfo.username;
      this.vsphereService.uploadConfig.password = enteredInfo.password;
      this.vsphereService.uploadConfig.filepath = enteredInfo.filepath;
      if (
        !this.vsphereService.uploadConfig.filepath.endsWith('\\') &&
        !this.vsphereService.uploadConfig.filepath.endsWith('/')
      ) {
        if (this.vsphereService.uploadConfig.filepath.includes('\\')) {
          this.vsphereService.uploadConfig.filepath += '\\';
        } else if (this.vsphereService.uploadConfig.filepath.includes('/')) {
          this.vsphereService.uploadConfig.filepath += '/';
        } else {
          this.enableFileUpload('The file path must be an absolute path.');
          return;
        }
      }
      this.vsphereService.verifyCredentials(this.vmId()).subscribe(
        () => {
          if (attempt !== this.credentialAttempt) {
            return;
          }
          this.uploadEnabled = true;
          this.verifiedUploadConfig = {
            ...(this.vsphereService.uploadConfig as UploadConfig),
          };
          this.showMessage('Credentials Verified', '');
        },
        (error: HttpErrorResponse) => {
          // A ProblemDetails title carries the reason; other bodies have none.
          if (attempt !== this.credentialAttempt) {
            return;
          }
          const title = problemTitle(error) ?? '';
          this.uploadEnabled = false;
          if (title.includes('credentials')) {
            this.enableFileUpload('Bad Credentials.  Please try again.');
          } else if (title.includes('parameter')) {
            this.enableFileUpload('The entered path was not valid.');
          } else {
            this.enableFileUpload('Unhandled error. Please try again.');
          }
        },
      );
    });
  }

  private restoreVerifiedCredentials() {
    if (this.verifiedUploadConfig) {
      Object.assign(
        this.vsphereService.uploadConfig,
        this.verifiedUploadConfig,
      );
      this.uploadEnabled = true;
    } else {
      this.uploadEnabled = false;
    }
  }

  uploadFileToVm(fileSelector) {
    if (fileSelector.value === '') {
      console.log('file selector did not have a value');
      return;
    }
    const progressRef = this.dialogService.uploadProgress();

    this.uploading = true;
    this.vsphereService
      .sendFileToVm(this.vmId(), fileSelector.files)
      .pipe(
        finalize(() => {
          progressRef.close();
          fileSelector.value = '';
          this.uploading = false;
        }),
      )
      .subscribe({
        next: (response) => {
          this.showMessage('File Uploaded Successfully', '');
          console.log(response);
        },
        error: (error: HttpErrorResponse) => {
          this.showMessage(
            'Error Uploading File',
            'Error: ' + (problemTitle(error) ?? error.message),
          );
          console.log(error);
        },
      });
  }

  downloadFileFromVm() {
    this.dialogService
      .getFileUploadInfo('Download File Settings', {
        showCredentials: false,
      })
      .subscribe((enteredInfo) => {
        const filePath = enteredInfo?.filepath;
        if (!filePath) {
          return;
        }
        this.vsphereService
          .getVmFileUrl(this.vmId(), filePath)
          .subscribe((x) => {
            const link = document.createElement('a');
            link.href = x.url;
            link.download = x.fileName;
            link.click();
          });
      });
  }

  startIsoMount() {
    // refresh the iso list
    this.retrievingIsos = true;
    this.vsphereService.getIsos(this.vmId()).subscribe(
      (isoResult) => {
        this.retrievingIsos = false;
        this.mountIso(isoResult);
      },
      (error) => {
        console.log(error);
        this.retrievingIsos = false;
      },
    );
  }

  mountIso(isoResult: IsoResult[]) {
    // select the iso
    this.dialogService.mountIso(isoResult).subscribe((result) => {
      if (!result) {
        return;
      }
      // mount the iso
      this.vsphereService.mountIso(this.vmId(), result.mountValue).subscribe(
        // refresh the vm model
        (model: VmModel) => {
          this.vsphereService.model = model;
        },
      );
    });
  }

  // The Clipboard menu's Copy needs VMware Tools to answer it; null when it can, or why it can't.
  get copyDisabledReason(): string | null {
    const status = this.vsphereService.model?.vmToolsStatus as
      VirtualMachineToolsStatus | undefined;
    return (status && COPY_DISABLED_BY_TOOLS[status]) ?? null;
  }

  get menuCopyTooltip(): string {
    return this.copyDisabledReason ?? VSPHERE_COPY_TOOLTIP;
  }

  // The toolbar Copy stays enabled, as before; its tooltip says when VMware Tools can't answer it.
  get toolbarCopyTooltip(): string {
    const status = this.vsphereService.model?.vmToolsStatus as
      VirtualMachineToolsStatus | undefined;
    return (
      VSPHERE_TOOLBAR_COPY_TOOLTIP +
      ((status && TOOLBAR_COPY_TOOLS_NOTE[status]) ?? '')
    );
  }

  async writeToClipboard(clipText: string) {
    // If the copyTryCount is 0 then the user did not try to copy from the VM, therefore ignore the broadcast
    if (this.copyTryCount > 0) {
      try {
        await navigator.clipboard.writeText(clipText);
        this.snackBar.open('Copied Virtual Machine Clipboard', 'Ok', {
          duration: 2000,
          verticalPosition: 'top',
        });
      } catch (err) {
        if (!this.copyShowsTextIfBlocked) {
          this.snackBar.open(COPY_WRITE_BLOCKED_MESSAGE, 'Close', {
            duration: 10000,
            verticalPosition: 'top',
          });
          return;
        }
        this.showMessage(
          'Select text and press Ctrl+C to copy to your local clipboard:',
          clipText,
        );
        console.log('Problem', err);
      }
    }
  }

  async pasteFromClipboard() {
    try {
      const clip = await navigator.clipboard.readText();
      await this.paste(clip);
    } catch (err) {
      // If an error occur trying to read the local clipboard, simply open the input menu.
      this.sendInputString();
    }
  }

  async paste(text: string, timeoutStr: string = '50') {
    const timeout = parseInt(timeoutStr);
    // WMKS types a '\r' as a key of its own, so CRLF would send two Enters.
    for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
      // Re-read each line: the console can disconnect mid-paste.
      const wmks = this.vsphereService.wmks as WmksConsole | null | undefined;
      if (!wmks) {
        return;
      }
      wmks.sendInputString(line);
      wmks.sendInputString('\n');
      await new Promise((r) => setTimeout(r, timeout));
    }
  }

  // `showTextIfBlocked` is the toolbar Copy's fallback; the Clipboard menu passes false.
  copyVmClipboard(showTextIfBlocked = true) {
    if (!this.vsphereService.wmks) {
      this.copyTryCount = 0;
      return;
    }
    if (this.copyTryCount === 0) {
      this.copyShowsTextIfBlocked = showTextIfBlocked;
    }
    this.copyTryCount++;
    console.log('Trying to copy.  Count:  ', this.copyTryCount);
    this.vsphereService.wmks.grab();
    setTimeout(() => {
      if (this.copyTryCount > MAX_COPY_RETRIES) {
        this.snackBar.open(
          'Copy from VM failed!  Contact an Administrator to verify the Virtual machine is configured properly.',
          'Close',
          {
            duration: 10000,
            verticalPosition: 'top',
          },
        );
        this.copyTryCount = 0;
      } else if (
        this.copyTryCount > 0 &&
        this.copyTryCount <= MAX_COPY_RETRIES
      ) {
        console.log('Retry of copy');
        this.copyVmClipboard();
      }
    }, 2000);
  }

  setResolution(vmResolution: VmResolution) {
    console.log('Setting Resolution:  ', vmResolution);
    this.vsphereService
      .setResolution(this.vmId(), vmResolution)
      .pipe(take(1))
      .subscribe();
  }

  formatConnectedUser(users: string[] = null): string {
    const MAX_USERS = 2;
    if (!users || users.length === 0) {
      return '';
    }
    let output = users.slice(0, MAX_USERS).join(', ');
    const others = users.length - MAX_USERS;
    if (others > 0) {
      output += ` and ${others} ${others === 1 ? 'other' : 'others'}`;
    }
    return 'Connected: ' + output;
  }

  formatConnectedUserToolTip(users: string[] = null): string {
    return users.toString().replace(/,/g, '\n');
  }

  toggleReadOnly(event: MatSlideToggleChange) {
    this.vmService.setReadOnly(event.checked);
  }

  toggleTheme(event: MatSlideToggleChange) {
    const theme = event.checked ? Theme.DARK : Theme.LIGHT;
    this.authService.setUserTheme(theme);
  }

  private showMessage(title: string, message: string): void {
    this.crucibleDialogService.confirm({
      title,
      message,
      confirmText: 'OK',
      cancelText: '',
    });
  }
}
