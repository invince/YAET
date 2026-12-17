import {CommonModule} from '@angular/common';
import {Component, EventEmitter, Input, OnDestroy, OnInit, Output, ViewChild, ChangeDetectionStrategy} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {MatButtonModule} from '@angular/material/button';
import {MatDialog, MatDialogModule} from '@angular/material/dialog';
import {MatDividerModule} from '@angular/material/divider';
import {MatFormFieldModule} from '@angular/material/form-field';
import {MatInputModule} from '@angular/material/input';
import {MatMenuModule} from '@angular/material/menu';
import {MatIconModule} from '@angular/material/icon';
import {MatProgressBarModule} from '@angular/material/progress-bar';
import {MatProgressSpinnerModule} from '@angular/material/progress-spinner';
import {MatSort, MatSortModule} from '@angular/material/sort';
import {MatTableDataSource, MatTableModule} from '@angular/material/table';
import {MatAutocompleteModule} from '@angular/material/autocomplete';
import {Subject, Subscription, takeUntil} from 'rxjs';
import {Profile, ProfileCategory} from '../../../domain/profile/Profile';
import {Session} from '../../../domain/session/Session';
import {TabInstance} from '../../../domain/TabInstance';
import {DragDropTransferService} from '../../../services/drag-drop-transfer.service';
import {SessionService} from '../../../services/session.service';
import {LocalFileWatcherService} from '../../../services/electron/local-file.watcher.service';
import {FileItem} from '../../../services/file-system/file-system-api.service';
import {FileEditorDialogComponent} from './file-editor-dialog.component';
import {CastReplayDialogComponent} from './cast-replay-dialog.component';
import {FolderNameDialogComponent} from './folder-name-dialog.component';
import {RenameDialogComponent} from './rename-dialog.component';
import {ProfileService} from '../../../services/profile.service';
import {TabService} from '../../../services/tab.service';
import {NotificationService} from '../../../services/notification.service';
import {FileSelectionStore} from './file-selection.store';
import {FileOpsService} from './file-ops.service';

@Component({
    selector: 'app-file-list',
    imports: [
        CommonModule,
        MatTableModule,
        MatIconModule,
        MatButtonModule,
        MatMenuModule,
        MatProgressBarModule,
        MatProgressSpinnerModule,
        MatSortModule,
        MatDialogModule,
        MatDividerModule,
        FormsModule,
        MatInputModule,
        MatFormFieldModule,
        MatAutocompleteModule
    ],
    templateUrl: './file-list.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./file-list.component.scss']
})
export class FileListComponent implements OnInit, OnDestroy {
    @Input() ajaxSettings: any;
    @Input() path: string = '/';
    @Input() session: Session | null = null;
    @Output() pathChange = new EventEmitter<string>();

    dataSource = new MatTableDataSource<FileItem>([]);
    displayedColumns: string[] = ['icon', 'name', 'size', 'dateModified', 'actions'];
    isLoading = false;
    loadError: string | null = null;
    isEditingPath = false;
    editPath = '';
    isSaving = false;
    isDraggingOver = false;
    isDraggingFromAnotherTab = false;
    draggedItem: FileItem | null = null;
    dragOverFolder: FileItem | null = null;
    
    // Selection + clipboard state lives in a plain store (E3 split). These
    // getters keep the template bindings (selection.size, ...) unchanged.
    private sel = new FileSelectionStore();
    get selection(): Set<string> { return this.sel.selection; }
    // Compatibility accessors: the state lives in the store, but the component
    // keeps the old public shape (template + existing component spec).
    get clipboard(): FileItem[] { return this.sel.clipboard; }
    set clipboard(value: FileItem[]) { this.sel.clipboard = value; }
    get clipboardMode(): 'copy' | 'cut' | null { return this.sel.clipboardMode; }
    set clipboardMode(value: 'copy' | 'cut' | null) { this.sel.clipboardMode = value; }
    get clipboardSourcePath(): string { return this.sel.clipboardSourcePath; }
    set clipboardSourcePath(value: string) { this.sel.clipboardSourcePath = value; }
    get lastSelected(): FileItem | null { return this.sel.lastSelected; }
    set lastSelected(value: FileItem | null) { this.sel.lastSelected = value; }

    // Favorites
    filteredFavorites: string[] = [];

    // Watcher management
    private watchedFiles = new Set<string>();
    private activeWatchers = new Map<string, { uploadUrl: string, remotePath: string, item: FileItem, isNew?: boolean }>();
    private fileChangeSub: Subscription | null = null;

    // Lifecycle & cleanup
    private destroy$ = new Subject<void>();
    private destroyed = false;
    private readSub?: Subscription;

    // Column resizing
    isResizing = false;
    resizingColumn: string | null = null;
    startX = 0;
    startWidth = 0;
    columnWidths: { [key: string]: number } = {
        icon: 60,
        name: 400,
        size: 120,
        dateModified: 180,
        actions: 60
    };

    @ViewChild(MatSort) sort!: MatSort;

    constructor(
        private fileOps: FileOpsService,
        private dragDropService: DragDropTransferService,
        private localFileService: LocalFileWatcherService,
        private tabService: TabService,
        private sessionService: SessionService,
        private profileService: ProfileService,
        private dialog: MatDialog,
        private notification: NotificationService
    ) { }

    ngOnInit(): void {
        this.refresh();
        this.fileChangeSub = this.localFileService.fileChanges$.pipe(takeUntil(this.destroy$)).subscribe(path => {
            this.handleLocalFileChange(path);
        });
    }

    ngOnDestroy() {
        this.destroyed = true;
        this.destroy$.next();
        this.destroy$.complete();

        if (this.fileChangeSub) {
            this.fileChangeSub.unsubscribe();
        }
        if (this.readSub) {
            this.readSub.unsubscribe();
        }
        // Cleanup global resize listeners if component destroyed mid-resize
        if (this.isResizing) {
            document.removeEventListener('mousemove', this.onResizeMove);
            document.removeEventListener('mouseup', this.onResizeEnd);
            this.isResizing = false;
        }
        this.watchedFiles.forEach(path => this.localFileService.unwatchFile(path));
        this.watchedFiles.clear();
        this.activeWatchers.clear();
    }

    ngAfterViewInit() {
        this.dataSource.sort = this.sort;
    }

    refresh() {
        if (!this.ajaxSettings?.url) return;
        this.isLoading = true;
        this.loadError = null;
        this.readSub?.unsubscribe();
        this.readSub = this.fileOps.read(this.ajaxSettings.url, this.path).pipe(takeUntil(this.destroy$)).subscribe({
            next: (res) => {
                if (res.error) {
                    this.isLoading = false;
                    this.dataSource.data = [];
                    this.loadError = this.describeError({error: res.error});
                    this.notification.error(this.loadError, 'OK', () => {}, 8000);
                    return;
                }
                this.dataSource.data = res.files;
                this.isLoading = false;
                // Update path if changed by server (e.g. normalization)
                if (res.cwd && res.cwd.name !== this.path) {
                    this.path = res.cwd.name;
                    this.pathChange.emit(this.path);
                }
            },
            error: (err) => {
                console.error('Error loading files', err);
                this.isLoading = false;
                // Never leave stale entries on screen: a failed list is not an empty list.
                this.dataSource.data = [];
                this.loadError = this.describeError(err);
                this.notification.error(this.loadError, 'OK', () => {}, 8000);
            }
        });
    }

    /** Short protocol label for user-facing messages (e.g. SFTP, WebDAV). */
    private protocolLabel(): string {
        const type = this.session?.profileType || this.session?.profile?.profileType || '';
        const base = type.replace(/_FILE_EXPLORER$/i, '');
        return base ? base.toUpperCase() : 'Files';
    }

    /**
     * Turn an HTTP/IPC failure into one readable line. Credentials are never
     * echoed: anything that looks like a secret value is redacted.
     */
    private describeError(err: any): string {
        let detail = '';
        const body = err?.error;
        if (typeof body === 'string') {
            detail = body;
        } else if (body?.error?.message) {
            detail = body.error.message;
        } else if (body?.message) {
            detail = body.message;
        } else if (err?.message) {
            detail = err.message;
        }

        const status = err?.status;
        if (status) {
            detail = `${status}${err?.statusText ? ' ' + err.statusText : ''}${detail ? ': ' + detail : ''}`;
        }

        detail = this.redact(detail).replace(/\s+/g, ' ').trim();
        if (detail.length > 300) detail = detail.slice(0, 300) + '…';

        return `${this.protocolLabel()} failed to load: ${detail || 'unknown error'}`;
    }

    private redact(text: string): string {
        return text
            // credentials embedded in a URL: scheme://user:pass@host
            .replace(/(\/\/)[^/\s@]+@/g, '$1[redacted]@')
            // password=..., "secretKey": "...", access_key: ...
            .replace(/(["']?(?:password|passwd|passphrase|secret|token|access[_-]?key|secret[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(["']?)[^"'\s,}]+\2/gi,
                '$1[redacted]')
            // Authorization: Basic/Bearer <value>
            .replace(/(authorization\s*[:=]\s*)(?:basic|bearer)?\s*\S+/gi, '$1[redacted]');
    }

    navigate(item: FileItem) {
        if (item.type === 'folder') {
            // Ensure path ends with / before appending if not root
            const separator = this.path.endsWith('/') ? '' : '/';
            this.path = `${this.path}${separator}${item.name}`;
            this.sel.clear();
            this.isEditingPath = false;
            this.pathChange.emit(this.path);
            this.refresh();
        } else if (item.type === 'file') {
            this.handleFileDoubleClick(item);
        }
    }

    private isTextBasedFile(filename: string): boolean {
        const lowerName = filename.toLowerCase();

        // Common text file extensions
        const textExtensions = [
            '.txt', '.md', '.json', '.xml', '.yaml', '.yml',
            '.js', '.ts', '.jsx', '.tsx', '.css', '.scss', '.sass', '.less',
            '.html', '.htm', '.svg',
            '.sh', '.bash', '.zsh', '.fish',
            '.py', '.rb', '.php', '.java', '.c', '.cpp', '.h', '.hpp',
            '.go', '.rs', '.swift', '.kt',
            '.sql', '.csv', '.tsv',
            '.log', '.conf', '.config', '.ini', '.env',
            '.gitignore', '.dockerignore', '.editorconfig'
        ];

        // Check if file has a text extension
        if (textExtensions.some(ext => lowerName.endsWith(ext))) {
            return true;
        }

        // Check for files without extensions that are typically text files
        const textFilesWithoutExt = [
            'dockerfile', 'makefile', 'rakefile', 'gemfile',
            '.bashrc', '.bash_profile', '.zshrc', '.profile',
            '.vimrc', '.gitconfig', '.npmrc', '.yarnrc',
            'readme', 'license', 'changelog', 'contributing'
        ];

        return textFilesWithoutExt.some(name => lowerName === name || lowerName.endsWith('/' + name));
    }

    /**
     * Put the path the panel is showing on the clipboard (#322). Copies `path`,
     * never `editPath`: while the breadcrumb is being edited the user is typing a
     * path they have not committed yet.
     */
    async copyCurrentPath(): Promise<void> {
        const path = this.path;
        try {
            await navigator.clipboard.writeText(path);
        } catch {
            // Older/denied clipboard: fall back to the textarea trick so the button
            // still does something useful instead of failing silently.
            const area = document.createElement('textarea');
            area.value = path;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            document.execCommand('copy');
            document.body.removeChild(area);
        }
        this.notification.success('Path copied');
    }

    navigateUp() {
        if (this.path === '/') return;
        const parts = this.path.split('/').filter(p => p);
        parts.pop();
        this.path = parts.length > 0 ? '/' + parts.join('/') : '/';
        this.sel.clear();
        this.isEditingPath = false;
        this.pathChange.emit(this.path);
        this.refresh();
    }

    formatSize(bytes: number): string {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    /** Replay an asciinema recording (.cast) in a dialog instead of the text editor. */
    replayCast(item: FileItem) {
        if (!this.ajaxSettings?.downloadUrl) return;
        this.fileOps.download(this.ajaxSettings.downloadUrl, this.path, [item.name]).pipe(takeUntil(this.destroy$)).subscribe({
            next: (blob) => {
                blob.text().then((content) => {
                    if (this.destroyed) return;
                    this.dialog.open(CastReplayDialogComponent, {width: '900px', data: {fileName: item.name, content}});
                });
            },
            error: (err) => {
                console.error('Error loading recording', err);
                alert('Failed to load recording: ' + (err.error?.error?.message || err.message));
            }
        });
    }

    download(item: FileItem) {
        if (!this.ajaxSettings?.downloadUrl) return;

        this.fileOps.download(this.ajaxSettings.downloadUrl, this.path, [item.name]).pipe(takeUntil(this.destroy$)).subscribe({
            next: (blob) => this.fileOps.saveBlob(blob, item.name),
            error: (err) => {
                console.error('Error downloading file', err);
                alert('Failed to download file: ' + (err.error?.error?.message || err.message));
            }
        });
    }

    deleteItem(item: FileItem) {
        if (!confirm(`Are you sure you want to delete ${item.name}?`)) return;

        this.fileOps.delete(this.ajaxSettings.url, this.path, [item]).pipe(takeUntil(this.destroy$)).subscribe({
            next: () => {
                this.refresh();
            },
            error: (err) => {
                console.error('Error deleting item', err);
                alert('Failed to delete item: ' + (err.error?.error?.message || err.message));
            }
        });
    }

    renameItem(item: FileItem) {
        const dialogRef = this.dialog.open(RenameDialogComponent, {
            width: '400px',
            data: { currentName: item.name, type: item.type }
        });

        dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(newName => {
            if (newName) {
                this.isSaving = true;
                this.fileOps.rename(this.ajaxSettings.url, this.path, item.name, newName).pipe(takeUntil(this.destroy$)).subscribe({
                    next: () => {
                        this.isSaving = false;
                        this.refresh();
                    },
                    error: (err: any) => {
                        this.isSaving = false;
                        console.error('Error renaming item', err);
                        alert('Failed to rename item: ' + (err.error?.error?.message || err.message));
                    }
                });
            }
        });
    }

    createFolder() {
        const dialogRef = this.dialog.open(FolderNameDialogComponent, {
            width: '400px',
            data: { title: 'Create New Folder', label: 'Folder Name' }
        });

        dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(folderName => {
            if (folderName) {
                this.fileOps.create(this.ajaxSettings.url, this.path, folderName, 'folder').pipe(takeUntil(this.destroy$)).subscribe({
                    next: () => {
                        this.refresh();
                    },
                    error: (err: any) => {
                        console.error('Error creating folder', err);
                        alert('Failed to create folder');
                    }
                });
            }
        });
    }

    createFile() {
        const dialogRef = this.dialog.open(FolderNameDialogComponent, {
            width: '400px',
            data: { title: 'Create New File', label: 'File Name' }
        });

        dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(async (fileName) => {
            if (fileName) {
                const separator = this.path.endsWith('/') ? '' : '/';
                const fullPath = `${this.path}${separator}`;

                // Create empty file locally
                const safePath = 'downloads_' + btoa(this.path).replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);
                // Create empty buffer
                const buffer = new ArrayBuffer(0);

                try {
                    const saveResult = await this.localFileService.saveToTemp(fileName, buffer, safePath);
                    if (this.destroyed) return;

                    if (saveResult.success && saveResult.path) {
                        const localPath = saveResult.path;

                        // Fake a FileItem for the watcher
                        const fakeItem: FileItem = {
                            name: fileName,
                            type: 'file',
                            isFile: true,
                            size: 0,
                            dateModified: new Date().toISOString()
                        };

                        // Register watcher with "isNew" flag if I add that property,
                        // OR just handle upload.
                        // Currently activeWatchers uses { uploadUrl, remotePath, item }
                        // I will assume standard upload logic handles new files fine if it doesn't try to delete first.
                        // Wait, I am about to change handleLocalFileChange to delete first.
                        // So I need a flag to know if it's new. Use a special interface or extended type?
                        // Or I can check if 'fakeItem' exists in dataSource.

                        this.activeWatchers.set(localPath, {
                            uploadUrl: this.ajaxSettings.uploadUrl,
                            remotePath: fullPath,
                            item: fakeItem,
                            isNew: true // Assuming I add this property to the type
                        } as any); // cast as any to avoid type error until I update the definition

                        if (!this.watchedFiles.has(localPath)) {
                            const watched = await this.localFileService.watchFile(localPath);
                            if (this.destroyed) return;
                            if (watched.success) this.watchedFiles.add(localPath);
                            else console.error('Failed to watch file:', watched.error);
                        }

                        // Open it without blocking: a slow launcher must not
                        // stop the watcher/upload path.
                        this.openLocalFile(localPath);

                        // We don't upload immediately. We wait for user to save content.
                    } else {
                        alert('Failed to create local file: ' + saveResult.error);
                    }
                } catch (e) {
                     console.error('Error creating file:', e);
                }
            }
        });
    }

    editFile(item: FileItem) {
        if (!this.ajaxSettings?.downloadUrl) return;

        // Download file content first
        this.fileOps.download(this.ajaxSettings.downloadUrl, this.path, [item.name]).pipe(takeUntil(this.destroy$)).subscribe(blob => {
            const reader = new FileReader();
            reader.onload = () => {
                if (this.destroyed) return;
                const content = reader.result as string;
                const dialogRef = this.dialog.open(FileEditorDialogComponent, {
                    width: '800px',
                    data: { fileName: item.name, content: content }
                });

                dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(result => {
                    if (result !== null && result !== undefined) {
                        this.isSaving = true;
                        // Overwrite in place. Deleting first left a window where
                        // the remote file was gone if the upload failed, and the
                        // delete/upload pair could disagree about the path.
                        const file = new File([result], item.name, { type: 'text/plain' });
                        this.fileOps.upload(this.ajaxSettings.uploadUrl, this.path, file, true).pipe(takeUntil(this.destroy$)).subscribe({
                            next: () => {
                                this.isSaving = false;
                                this.refresh();
                            },
                            error: (err: any) => {
                                this.isSaving = false;
                                console.error('Error saving file', err);
                                alert('Failed to save file: ' + (err.error?.error?.message || err.message));
                            }
                        });
                    }
                });
            };
            reader.readAsText(blob);
        });
    }

    enablePathEdit() {
        this.editPath = this.path;
        this.isEditingPath = true;
        this.filterFavorites();
    }

    navigateToPath() {
        if (this.editPath && this.editPath.trim()) {
            this.path = this.editPath.trim();
            this.sel.clear();
            this.pathChange.emit(this.path);
            this.isEditingPath = false;
            this.refresh();
        }
    }

    cancelPathEdit() {
        // use setTimeout so click on dropdown doesn't get canceled by blur
        setTimeout(() => {
            if (this.isEditingPath) {
                this.isEditingPath = false;
                this.editPath = '';
            }
        }, 150);
    }

    isFavorite(): boolean {
        return !!this.session?.profile?.favoritePaths?.includes(this.path);
    }

    async toggleFavorite() {
        if (!this.session?.profile) return;
        
        if (!this.session.profile.favoritePaths) {
            this.session.profile.favoritePaths = [];
        }

        const index = this.session.profile.favoritePaths.indexOf(this.path);
        if (index >= 0) {
            this.session.profile.favoritePaths.splice(index, 1);
        } else {
            this.session.profile.favoritePaths.push(this.path);
        }

        const originalProfile = this.profileService.profiles.profiles.find(p => p.id === this.session!.profile.id);
        if (originalProfile) {
            originalProfile.favoritePaths = [...this.session.profile.favoritePaths];
        }

        await this.profileService.save();
        this.filterFavorites();
    }

    filterFavorites() {
        if (!this.session?.profile?.favoritePaths) {
            this.filteredFavorites = [];
            return;
        }
        
        const search = (this.editPath || '').toLowerCase();
        this.filteredFavorites = this.session.profile.favoritePaths.filter(p => p.toLowerCase().includes(search));
    }

    onFavoriteSelected(event: any) {
        if (event.option.value) {
            this.editPath = event.option.value;
            this.navigateToPath();
        }
    }

    async removeFavorite(pathToRemove: string, event: Event) {
        event.stopPropagation();
        if (!this.session?.profile?.favoritePaths) return;
        
        const index = this.session.profile.favoritePaths.indexOf(pathToRemove);
        if (index >= 0) {
            this.session.profile.favoritePaths.splice(index, 1);
            
            const originalProfile = this.profileService.profiles.profiles.find(p => p.id === this.session!.profile.id);
            if (originalProfile) {
                originalProfile.favoritePaths = [...this.session.profile.favoritePaths];
            }

            await this.profileService.save();
            this.filterFavorites();
        }
    }

    copyItems(items: FileItem[]) {
        this.sel.copy(items, this.path);
    }

    cutItems(items: FileItem[]) {
        this.sel.cut(items, this.path);
    }

    pasteItems() {
        if (!this.sel.canPaste()) return;

        const targetPath = this.path;
        const sourcePath = this.sel.clipboardSourcePath;
        const names = this.sel.clipboard.map(item => item.name);

        if (this.sel.clipboardMode === 'copy') {
            this.isSaving = true;
            this.fileOps.copy(this.ajaxSettings.url, sourcePath, targetPath, names).pipe(takeUntil(this.destroy$)).subscribe({
                next: () => {
                    this.isSaving = false;
                    this.refresh();
                },
                error: (err: any) => {
                    this.isSaving = false;
                    console.error('Error copying items', err);
                    alert('Failed to copy items');
                }
            });
        } else if (this.sel.clipboardMode === 'cut') {
            this.isSaving = true;
            this.fileOps.move(this.ajaxSettings.url, sourcePath, targetPath, names).pipe(takeUntil(this.destroy$)).subscribe({
                next: () => {
                    this.isSaving = false;
                    this.sel.clearClipboard();
                    this.refresh();
                },
                error: (err: any) => {
                    this.isSaving = false;
                    console.error('Error moving items', err);
                    alert('Failed to move items');
                }
            });
        }
    }

    canPaste(): boolean {
        return this.sel.canPaste();
    }

    onDragOver(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDraggingOver = true;

        // Check if dragging from another tab
        const dragData = this.dragDropService.getDragData();
        this.isDraggingFromAnotherTab = dragData !== null &&
            this.dragDropService.canTransfer(this.ajaxSettings);
    }

    onDragLeave(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDraggingOver = false;
        this.isDraggingFromAnotherTab = false;
    }

    onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDraggingOver = false;
        this.isDraggingFromAnotherTab = false;

        // Check if this is a cross-tab drop
        const dragData = this.dragDropService.getDragData();
        if (dragData && this.dragDropService.canTransfer(this.ajaxSettings)) {
            // Cross-tab transfer
            this.onCrossTabDrop(dragData);
            return;
        }

        // Regular local file drop
        const files = event.dataTransfer?.files;
        if (files && files.length > 0) {
            this.uploadFiles(files);
        }
    }

    uploadFiles(files: FileList) {
        if (!this.ajaxSettings?.uploadUrl) return;

        this.isSaving = true;
        let uploadCount = 0;
        const totalFiles = files.length;

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            this.fileOps.upload(this.ajaxSettings.uploadUrl, this.path, file).pipe(takeUntil(this.destroy$)).subscribe({
                next: () => {
                    uploadCount++;
                    if (uploadCount === totalFiles) {
                        this.isSaving = false;
                        this.refresh();
                    }
                },
                error: (err: any) => {
                    uploadCount++;
                    console.error('Error uploading file', file.name, err);
                    if (uploadCount === totalFiles) {
                        this.isSaving = false;
                        this.refresh();
                    }
                    alert(`Failed to upload ${file.name}`);
                }
            });
        }
    }

    // Internal drag and drop for moving files/folders
    onRowDragStart(event: DragEvent, item: FileItem) {
        this.draggedItem = item;

        // Store drag data in service for cross-tab transfers
        this.dragDropService.startDrag(this.ajaxSettings, this.path, [item]);

        if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', item.name);
            // Set a custom data type to identify cross-tab drags
            event.dataTransfer.setData('application/x-yaet-file', JSON.stringify({
                fileName: item.name,
                fileType: item.type
            }));
        }
    }

    onRowDragEnd() {
        this.draggedItem = null;
        this.dragOverFolder = null;

        // Clear drag data from service
        this.dragDropService.endDrag();

        // Extra safeguard: ensure cleanup happens even if events fire in unexpected order
        setTimeout(() => {
            if (!this.draggedItem) {
                this.dragOverFolder = null;
            }
        }, 100);
    }

    onFolderDragOver(event: DragEvent, folder: FileItem) {
        // Only allow dropping on folders, not files
        if (folder.type !== 'folder') {
            return;
        }

        if (this.draggedItem && this.draggedItem.name !== folder.name) {
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = 'move';
            }
            this.dragOverFolder = folder;
        }
    }

    onFolderDragLeave(folder: FileItem) {
        // Only handle folders
        if (folder.type !== 'folder') {
            return;
        }

        // Clear highlight only if we're leaving the folder that's currently highlighted
        if (this.dragOverFolder === folder) {
            this.dragOverFolder = null;
        }
    }

    onFolderDrop(event: DragEvent, targetFolder: FileItem) {
        // Only allow dropping on folders
        if (targetFolder.type !== 'folder') {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        this.dragOverFolder = null;

        if (this.draggedItem && this.draggedItem.name !== targetFolder.name) {
            const targetPath = `${this.fileOps.dirPath(this.path)}${targetFolder.name}/`;

            this.isSaving = true;
            this.fileOps.move(this.ajaxSettings.url, this.path, targetPath, [this.draggedItem.name]).pipe(takeUntil(this.destroy$)).subscribe({
                next: () => {
                    this.isSaving = false;
                    this.refresh();
                },
                error: (err: any) => {
                    this.isSaving = false;
                    console.error('Error moving item', err);
                    alert('Failed to move item: ' + (err.error?.error?.message || err.message));
                }
            });
        }

        this.draggedItem = null;
    }

    // Cross-tab file transfer
    private onCrossTabDrop(dragData: any) {
        if (!dragData || !dragData.files || dragData.files.length === 0) return;
        if (!this.ajaxSettings?.uploadUrl || !dragData.ajaxSettings?.downloadUrl) return;

        const targetPath = this.path;
        const sourcePath = dragData.path;

        this.isSaving = true;
        let transferCount = 0;
        const totalFiles = dragData.files.filter((f: FileItem) => f.type === 'file').length;

        if (totalFiles === 0) {
            alert('Folder drag-and-drop is not supported yet. Please drag files only.');
            this.isSaving = false;
            return;
        }

        // Transfer each file
        dragData.files.forEach((file: FileItem) => {
            if (file.type !== 'file') {
                transferCount++;
                return; // Skip folders for now
            }

            // Download from source
            this.fileOps.download(dragData.ajaxSettings.downloadUrl, sourcePath, [file.name]).pipe(takeUntil(this.destroy$)).subscribe({
                next: (blob) => {
                    // Convert blob to File object
                    const fileObj = new File([blob], file.name, { type: blob.type || 'application/octet-stream' });

                    // Upload to target
                    this.fileOps.upload(this.ajaxSettings.uploadUrl, targetPath, fileObj).pipe(takeUntil(this.destroy$)).subscribe({
                        next: () => {
                            transferCount++;
                            if (transferCount === totalFiles) {
                                this.isSaving = false;
                                this.refresh();
                            }
                        },
                        error: (err: any) => {
                            transferCount++;
                            console.error(`Error uploading file ${file.name}`, err);
                            if (transferCount === totalFiles) {
                                this.isSaving = false;
                                this.refresh();
                            }
                            alert(`Failed to upload ${file.name}: ` + (err.error?.error?.message || err.message));
                        }
                    });
                },
                error: (err: any) => {
                    transferCount++;
                    console.error(`Error downloading file ${file.name}`, err);
                    if (transferCount === totalFiles) {
                        this.isSaving = false;
                    }
                    alert(`Failed to download ${file.name}: ` + (err.error?.error?.message || err.message));
                }
            });
        });
    }


    // Selection methods (state + rules live in FileSelectionStore)
    isSelected(item: FileItem): boolean {
        return this.sel.isSelected(item);
    }

    onRowClick(event: MouseEvent, item: FileItem) {
        this.sel.onClick(event, item, this.dataSource.data);
    }

    clearSelection() {
        this.sel.clear();
    }

    downloadSelected() {
        if (!this.ajaxSettings?.downloadUrl || this.selection.size === 0) return;

        const names = Array.from(this.sel.selection);

        this.fileOps.download(this.ajaxSettings.downloadUrl, this.path, names).pipe(takeUntil(this.destroy$)).subscribe({
            next: (blob) => this.fileOps.saveBlob(blob, names.length === 1 ? names[0] : 'download.zip'),
            error: (err) => {
                console.error('Error downloading selected files', err);
                alert('Failed to download selected files: ' + (err.error?.error?.message || err.message));
            }
        });
    }

    deleteSelected() {
        if (this.selection.size === 0) return;

        const count = this.selection.size;
        const msg = count === 1
            ? `Are you sure you want to delete ${Array.from(this.selection)[0]}?`
            : `Are you sure you want to delete ${count} items?`;

        if (!confirm(msg)) return;

        const items = this.getSelectedItems();

        this.fileOps.delete(this.ajaxSettings.url, this.path, items).pipe(takeUntil(this.destroy$)).subscribe({
            next: () => {
                this.clearSelection();
                this.refresh();
            },
            error: (err) => {
                console.error('Error deleting selected items', err);
                alert('Failed to delete selected items: ' + (err.error?.error?.message || err.message));
            }
        });
    }

    private getSelectedItems(): FileItem[] {
        return this.sel.selectedItemsOf(this.dataSource.data);
    }

    copySelected() {
        const items = this.getSelectedItems();
        if (items.length > 0) {
            this.sel.copy(items, this.path);
            this.clearSelection();
        }
    }

    cutSelected() {
        const items = this.getSelectedItems();
        if (items.length > 0) {
            this.sel.cut(items, this.path);
            this.clearSelection();
        }
    }

    openSshTerminal(event?: MouseEvent) {
        if (event) {
            event.stopPropagation();
        }
        if (!this.session?.profile) return;

        // Clone the profile
        const sshProfile = Profile.clone(this.session.profile);
        sshProfile.category = ProfileCategory.TERMINAL;
        sshProfile.profileType = 'SSH_TERMINAL';

        // 1. Init path
        const sshProfileData = sshProfile.getProfile('SSH_TERMINAL');
        if (sshProfileData) {
            sshProfileData.initPath = this.path;
            sshProfile.setProfile('SSH_TERMINAL', sshProfileData);
        }

        // 2. Split window
        if (this.tabService.splitMode) {
            const currentTab = this.tabService.tabs.find(t => t.id === this.session?.id);
            if (currentTab) {
                this.tabService.activePane = currentTab.paneId === 0 ? 1 : 0;
            } else {
                this.tabService.activePane = this.tabService.activePane === 0 ? 1 : 0;
            }
        }

        // Create new session via plugin
        const session = this.sessionService.create(sshProfile, 'SSH_TERMINAL');

        // Create new tab instance
        const tabInstance = new TabInstance(ProfileCategory.TERMINAL, session);

        // Add tab
        this.tabService.addTab(tabInstance);
    }


    renameSelected() {
         const items = this.getSelectedItems();
         if (items.length === 1) {
             this.renameItem(items[0]);
             this.clearSelection();
         }
    }

    handleFileDoubleClick(item: FileItem) {
        if (!this.ajaxSettings?.downloadUrl) return;

        this.isLoading = true; // Show spinner during download

        const fullPath = this.fileOps.dirPath(this.path);

        this.fileOps.download(this.ajaxSettings.downloadUrl, this.path, [item.name]).pipe(takeUntil(this.destroy$)).subscribe({
            next: async (blob) => {
                try {
                    const buffer = await blob.arrayBuffer();
                    if (this.destroyed) return;
                    // Create a safe subfolder name based on current path to minimize collisions
                    const safePath = 'downloads_' + btoa(this.path).replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);

                    const saveResult = await this.localFileService.saveToTemp(item.name, buffer, safePath);
                    if (this.destroyed) return;

                    if (saveResult.success && saveResult.path) {
                        const localPath = saveResult.path;

                        // Watch BEFORE opening. shell.openPath can take a long
                        // time (or never settle on some desktop launchers) and
                        // the old order awaited it first — so on this machine the
                        // watcher was never registered and edits made in the
                        // external editor were never uploaded. Creating a file
                        // worked because createFile() watches first.
                        if (this.isTextBasedFile(item.name)) {
                            this.activeWatchers.set(localPath, {
                                uploadUrl: this.ajaxSettings.uploadUrl,
                                remotePath: fullPath,
                                item: item
                            });

                            if (!this.watchedFiles.has(localPath)) {
                                const watched = await this.localFileService.watchFile(localPath);
                                if (this.destroyed) return;
                                if (watched.success) this.watchedFiles.add(localPath);
                                else console.error('Failed to watch file:', watched.error);
                            }
                        }

                        // The download is on disk and watched: stop the progress
                        // bar now, then launch the editor without blocking on it.
                        this.isLoading = false;
                        this.openLocalFile(localPath);
                    } else {
                        console.error('Failed to save file locally:', saveResult.error);
                        alert('Failed to save file locally.');
                    }
                } catch (e) {
                    console.error('Error handling file open:', e);
                } finally {
                    this.isLoading = false;
                }
            },
            error: (err) => {
                console.error('Download failed', err);
                this.isLoading = false;
                alert('Failed to download file.');
            }
        });
    }

    /**
     * Launch the OS handler for a temp file without letting it gate the caller.
     * shell.openPath resolves only when the launcher reports back, which on
     * some desktops is after the app exits (or never) — awaiting it kept
     * isLoading true and skipped watcher registration.
     */
    private openLocalFile(localPath: string): void {
        this.localFileService.openFile(localPath).then(res => {
            if (!res.success) console.error('Failed to open file:', res.error);
        }).catch(err => console.error('Failed to open file:', err));
    }

    handleLocalFileChange(localPath: string) {
        const meta = this.activeWatchers.get(localPath);
        if (!meta) return;

        // Debounce could be good, but for now direct upload
        this.localFileService.readFile(localPath).then(res => {
            if (this.destroyed) return;
            if (res.success && typeof res.content === 'string') {
                const file = new File([res.content], meta.item.name, { type: 'text/plain' });

                this.isSaving = true;

                this.fileOps.upload(meta.uploadUrl, meta.remotePath, file, true).pipe(takeUntil(this.destroy$)).subscribe({
                    next: () => {
                        this.isSaving = false;
                        console.log('Auto-uploaded file change for', meta.item.name);
                        if (meta.isNew) {
                            meta.isNew = false; // It exists now
                            this.refresh(); // Refresh to show the new file in list
                        }
                    },
                    error: (err) => {
                        this.isSaving = false;
                        console.error('Auto-upload failed', err);
                    }
                });
            }
        });
    }

    // Column resizing methods
    onResizeStart(event: MouseEvent, column: string): void {
        event.preventDefault();
        event.stopPropagation();

        this.isResizing = true;
        this.resizingColumn = column;
        this.startX = event.pageX;
        this.startWidth = this.columnWidths[column];

        // Add global mouse event listeners
        document.addEventListener('mousemove', this.onResizeMove);
        document.addEventListener('mouseup', this.onResizeEnd);
    }

    onResizeMove = (event: MouseEvent): void => {
        if (!this.isResizing || !this.resizingColumn) return;

        const diff = event.pageX - this.startX;
        const newWidth = Math.max(50, this.startWidth + diff); // Minimum 50px
        this.columnWidths[this.resizingColumn] = newWidth;
    }

    onResizeEnd = (): void => {
        this.isResizing = false;
        this.resizingColumn = null;

        // Remove global mouse event listeners
        document.removeEventListener('mousemove', this.onResizeMove);
        document.removeEventListener('mouseup', this.onResizeEnd);
    }

    getColumnWidth(column: string): string {
        return `${this.columnWidths[column]}px`;
    }
}

